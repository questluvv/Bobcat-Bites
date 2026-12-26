begin;
alter table public.orders add column refund_status text not null default 'none'
  check (refund_status in ('none','pending','succeeded','failed','needs_review'));
-- The student's money and the truck's share move separately. This says whether the
-- truck's transfer and our fee were also returned, so a loss is not hidden by a
-- successful refund.
alter table public.orders add column refund_reversal_status text not null default 'unchecked'
  check (refund_reversal_status in ('unchecked','complete','needs_review'));
-- When the scheduled check may next try this order. It moves on every try, so orders
-- that keep failing cannot hold up the rest.
alter table public.orders add column recovery_tries integer not null default 0,
  add column recovery_next_at timestamptz not null default now();

-- Refund events that match no order, or several. Identifiers and cents only.
create table public.payment_exceptions (
  event_id text primary key,
  refund_id text not null,
  payment_intent_id text,
  amount_cents integer not null,
  reason text not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
alter table public.payment_exceptions enable row level security;
revoke all on public.payment_exceptions from public, anon, authenticated;
grant all on public.payment_exceptions to service_role;
-- Do not invent a successful refund for historical cancellations.
update public.orders set refund_status = 'needs_review'
where status = 'cancelled' and payment_intent_id is not null;

create or replace function public.claim_order_cancellation(p_order_id uuid, p_vendor_id uuid, p_student_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.orders;
begin
  if (p_vendor_id is null) = (p_student_id is null) then raise exception 'Exactly one actor required'; end if;
  select * into o from public.orders where id = p_order_id
    and (vendor_id = p_vendor_id or student_id = p_student_id) for update;
  if not found then raise exception 'Order unavailable'; end if;
  if o.status = 'cancelled' then return to_jsonb(o); end if;
  if o.status not in ('placed','confirmed','ready') or (p_student_id is not null and o.status <> 'placed') then
    raise exception 'Order cannot be cancelled';
  end if;
  -- In the kitchen with no payment saved: it was probably paid and the save failed.
  -- Unknown until Stripe says otherwise, so it can never pass quietly as unpaid.
  update public.orders set status = 'cancelled',
    refund_status = case when o.payment_intent_id is null then 'needs_review' else 'pending' end,
    -- Gives this request ten minutes to finish before the scheduled check steps in.
    recovery_tries = 0, recovery_next_at = now() + interval '10 minutes', cancelled_at = now(), updated_at = now()
  where id = o.id returning * into o;
  -- Explicit JSON scalar gives PostgREST one object, not a table-shaped array.
  return to_jsonb(o);
end;
$$;
revoke all on function public.claim_order_cancellation(uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.claim_order_cancellation(uuid,uuid,uuid) to service_role;

-- Saves what Stripe says about a cancelled order whose payment was never recorded.
create or replace function public.resolve_order_payment(
  p_order_id uuid, p_session_id text, p_payment_intent text, p_amount integer, p_currency text
) returns jsonb language plpgsql security definer set search_path = '' as $$
-- Returns the order as it now stands. Only the payment in that answer may be acted on:
-- someone else may have settled the order first.
-- p_payment_intent null means Stripe confirms nothing was paid and nothing can be.
declare o public.orders;
begin
  select * into o from public.orders where id = p_order_id for update;
  if not found then raise exception 'Order unavailable'; end if;
  if o.status <> 'cancelled' or o.payment_intent_id is not null or o.refund_status <> 'needs_review' then return to_jsonb(o); end if;
  if p_payment_intent is not null and (p_amount is distinct from o.total_cents or p_currency is distinct from 'usd') then
    raise exception 'Payment does not match order';
  end if;
  update public.orders set checkout_session_id = p_session_id, payment_intent_id = p_payment_intent,
    refund_status = case when p_payment_intent is null then 'none' else 'pending' end, updated_at = now()
  where id = o.id returning * into o;
  return to_jsonb(o);
end;
$$;
revoke all on function public.resolve_order_payment(uuid,text,text,integer,text) from public, anon, authenticated;
grant execute on function public.resolve_order_payment(uuid,text,text,integer,text) to service_role;

create or replace function public.record_order_refund(
  p_order_id uuid, p_refund_id text, p_payment_intent text, p_amount integer,
  p_currency text, p_status text, p_event_id text default null
) returns text language plpgsql security definer set search_path = '' as $$
-- Returns the new refund status when this call changed it, otherwise null.
-- p_status is Stripe's status for the one full refund, or 'needs_review' when the
-- refunds on the payment do not add up to that.
declare o public.orders; next_status text;
begin
  select * into o from public.orders where id = p_order_id for update;
  if not found then raise exception 'Order unavailable'; end if;
  if p_event_id is not null then
    insert into public.payment_webhook_events(event_id,order_id,event_type) values(p_event_id,o.id,'refund.updated')
      on conflict (event_id) do nothing;
    if not found then return null; end if;
  end if;
  if o.payment_intent_id is null or o.payment_intent_id is distinct from p_payment_intent then
    raise exception 'Refund needs reconciliation';
  end if;
  next_status := case p_status when 'succeeded' then 'succeeded' when 'failed' then 'failed'
    when 'canceled' then 'failed' when 'pending' then 'pending'
    when 'requires_action' then 'needs_review' when 'needs_review' then 'needs_review' else null end;
  if next_status is null then raise exception 'Unknown refund status'; end if;

  if o.status <> 'cancelled' then
    -- Refunded in Stripe while the truck still has the order. A person decides.
    next_status := 'needs_review';
  elsif p_status <> 'needs_review' then
    if o.total_cents is distinct from p_amount or p_currency is distinct from 'usd' or nullif(p_refund_id,'') is null then
      raise exception 'Refund needs reconciliation';
    end if;
    if o.refund_id is null or o.refund_id = p_refund_id then
      -- A failure is final for a refund. A success can still fail later, because the
      -- bank may send the money back. Anything else arriving now is an older read.
      if o.refund_id is not null and (o.refund_status = 'failed' or (o.refund_status = 'succeeded' and next_status <> 'failed')) then
        return null;
      end if;
    elsif o.refund_status <> 'failed' then
      -- Only a failed refund may be replaced by another one.
      next_status := 'needs_review'; p_refund_id := o.refund_id;
    end if;
  else
    p_refund_id := o.refund_id;
  end if;

  update public.orders set refund_status = next_status, updated_at = now(),
    refund_id = case when o.status = 'cancelled' then p_refund_id else o.refund_id end
  where id = o.id and (refund_status, refund_id) is distinct from
    (next_status, case when o.status = 'cancelled' then p_refund_id else o.refund_id end);
  if o.refund_status = next_status then return null; end if;
  insert into public.order_status_events(order_id,status,note) values(o.id,o.status,'refund ' || next_status);
  return next_status;
end;
$$;
revoke all on function public.record_order_refund(uuid,text,text,integer,text,text,text) from public, anon, authenticated;
grant execute on function public.record_order_refund(uuid,text,text,integer,text,text,text) to service_role;

-- The one address the scheduled check may call, and when it last finished.
-- Empty until set by hand for each project, so a test copy can never call live:
--   update public.refund_check_config set functions_url = 'https://<project>.supabase.co/functions/v1';
create table public.refund_check_config (
  only_row boolean primary key default true check (only_row),
  functions_url text,
  last_ok_at timestamptz not null default now()
);
insert into public.refund_check_config default values;
create table public.refund_alerts (problem_key text primary key, alerted_at timestamptz not null default now());
alter table public.refund_check_config enable row level security;
alter table public.refund_alerts enable row level security;
revoke all on public.refund_check_config, public.refund_alerts from public, anon, authenticated;
grant all on public.refund_check_config, public.refund_alerts to service_role;

-- Everything about refunds that a person should look at. No student details.
-- The admin app shows this, so a problem is visible even if no alert ever arrives.
-- urgency, for sorting before any limit: 0 the check itself has stopped, 1 an alert is due
-- (once a day per problem, for 30 days), 2 the rest.
create view public.refund_problems as
  select p.*, case when problem_key = 'check' then 0
      when since > now() - interval '30 days' and (a.alerted_at is null or a.alerted_at < now() - interval '1 day') then 1
      else 2 end as urgency
  from (
    select id::text || ':pending' as problem_key, id as order_id, 'refund pending too long' as problem,
        total_cents as amount_cents, updated_at as since
      from public.orders where status = 'cancelled' and refund_status = 'pending'
       and updated_at < now() - case when refund_id is null then interval '30 minutes' else interval '3 days' end
    union all
    select id::text || ':' || refund_status, id, 'refund ' || refund_status, total_cents, updated_at
      from public.orders where refund_status in ('failed','needs_review')
    union all
    select id::text || ':share', id, 'truck share or fee not ' ||
        case refund_reversal_status when 'unchecked' then 'checked' else 'returned' end, total_cents, updated_at
      from public.orders where refund_status = 'succeeded' and (refund_reversal_status = 'needs_review'
       or (refund_reversal_status = 'unchecked' and updated_at < now() - interval '1 hour'))
    union all
    select event_id, null, 'refund matches ' || reason, amount_cents, created_at
      from public.payment_exceptions where resolved_at is null
    union all
    select 'check', null, case when nullif(functions_url,'') is null then 'scheduled refund check is not set up'
        else 'scheduled refund check is not completing' end, 0, last_ok_at
      from public.refund_check_config where nullif(functions_url,'') is null or last_ok_at < now() - interval '1 hour'
  ) p left join public.refund_alerts a using (problem_key);
revoke all on public.refund_problems from public, anon, authenticated;
grant select on public.refund_problems to service_role;

-- Hands out the orders whose refund still needs work, oldest due first. Each try is
-- booked before it happens: 15 minutes, 30, an hour, up to once a day.
create or replace function public.claim_refund_recovery(p_limit integer default 20)
returns jsonb language sql security definer set search_path = '' as $$
  with due as (
    select id from public.orders where status = 'cancelled' and recovery_next_at <= now()
      and (refund_status = 'pending' or (refund_status = 'needs_review' and payment_intent_id is null)
        or (refund_status = 'succeeded' and refund_reversal_status = 'unchecked'))
    order by recovery_next_at limit p_limit for update skip locked
  ), booked as (
    update public.orders o set recovery_tries = o.recovery_tries + 1,
      recovery_next_at = now() + least(interval '15 minutes' * power(2, least(o.recovery_tries, 10)), interval '1 day')
    from due where o.id = due.id returning o.*
  )
  select coalesce(jsonb_agg(to_jsonb(booked)), '[]'::jsonb) from booked;
$$;
revoke all on function public.claim_refund_recovery(integer) from public, anon, authenticated;
grant execute on function public.claim_refund_recovery(integer) to service_role;

-- Run on a schedule. Only wakes the stripe function, which does the work, sends the
-- alert and records that it finished; if any of that fails, refund_problems says so.
-- Values in __DOUBLE_UNDERSCORES__ are set by hand when this is applied, the same ones
-- alert_stuck_payments uses. Never commit the real ones.
create or replace function public.check_old_refunds()
returns void language plpgsql security definer set search_path = '' as $$
declare base text;
begin
  select nullif(functions_url,'') into base from public.refund_check_config;
  if base is null then return; end if;
  perform net.http_post(url := base || '/stripe',
    headers := jsonb_build_object('Content-Type','application/json','x-notify-secret','__NOTIFY_SECRET__'),
    body := jsonb_build_object('action','recover_refunds','customer_phone','__ADMIN_PHONE__',
      'admin_device_keys', to_jsonb(array['__ADMIN_DEVICE_KEYS__'])));
end;
$$;
revoke all on function public.check_old_refunds() from public, anon, authenticated;
grant execute on function public.check_old_refunds() to service_role;
do $$ begin
  -- pg_cron exists on Supabase but not in the test database.
  if exists(select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('check-old-refunds', '*/15 * * * *', 'select public.check_old_refunds()');
  end if;
end $$;
commit;

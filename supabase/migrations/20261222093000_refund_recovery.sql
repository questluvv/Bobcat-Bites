begin;
alter table public.orders add column refund_status text not null default 'none'
  check (refund_status in ('none','pending','succeeded','failed','needs_review'));
-- The student's money and the truck's share move separately. This says whether the
-- truck's transfer and our fee were also returned, so a loss is not hidden by a
-- successful refund.
alter table public.orders add column refund_reversal_status text not null default 'unchecked'
  check (refund_reversal_status in ('unchecked','complete','needs_review'));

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
    refund_status = case when o.payment_intent_id is null then 'needs_review' else 'pending' end, cancelled_at = now(), updated_at = now()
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
) returns text language plpgsql security definer set search_path = '' as $$
-- p_payment_intent null means Stripe confirms nothing was paid and nothing can be.
declare o public.orders;
begin
  select * into o from public.orders where id = p_order_id for update;
  if not found then raise exception 'Order unavailable'; end if;
  if o.status <> 'cancelled' or o.payment_intent_id is not null or o.refund_status <> 'needs_review' then return o.refund_status; end if;
  if p_payment_intent is not null and (p_amount is distinct from o.total_cents or p_currency is distinct from 'usd') then
    raise exception 'Payment does not match order';
  end if;
  update public.orders set checkout_session_id = p_session_id, payment_intent_id = p_payment_intent,
    refund_status = case when p_payment_intent is null then 'none' else 'pending' end, updated_at = now()
  where id = o.id returning * into o;
  return o.refund_status;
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

-- Everything about refunds that a person should look at. No student details.
-- The 30 days covers Stripe's window for a late bank failure, and keeps cancellations
-- from before this migration (marked needs_review above) from alerting forever.
create view public.refund_problems as
  select id as order_id, 'refund pending too long' as problem, total_cents as amount_cents, updated_at as since
    from public.orders where status = 'cancelled' and refund_status = 'pending'
     and updated_at < now() - case when refund_id is null then interval '30 minutes' else interval '3 days' end
  union all
  select id, 'refund ' || refund_status, total_cents, updated_at
    from public.orders where refund_status in ('failed','needs_review') and updated_at > now() - interval '30 days'
  union all
  select id, 'truck share or fee not returned', total_cents, updated_at
    from public.orders where refund_status = 'succeeded' and refund_reversal_status = 'needs_review'
     and updated_at > now() - interval '30 days'
  union all
  select null, 'refund matches ' || reason, amount_cents, created_at
    from public.payment_exceptions where resolved_at is null;
revoke all on public.refund_problems from public, anon, authenticated;
grant select on public.refund_problems to service_role;

-- Run on a schedule. Asks the stripe function to finish refunds that stalled, then tells
-- the operator what is left. Values in __DOUBLE_UNDERSCORES__ are set by hand when this is
-- applied, the same ones alert_stuck_payments uses. Never commit the real ones.
create or replace function public.check_old_refunds()
returns void language plpgsql security definer set search_path = '' as $$
declare
  problem_count int; problem_total bigint;
  secret_headers jsonb := jsonb_build_object('Content-Type','application/json','x-notify-secret','__NOTIFY_SECRET__');
begin
  if exists(select 1 from public.orders where status = 'cancelled'
      and (refund_status = 'pending' or (refund_status = 'needs_review' and payment_intent_id is null) or (refund_status = 'succeeded' and refund_reversal_status = 'unchecked'))) then
    perform net.http_post(url := 'https://gqwihtfjmxqxkzssnsrk.supabase.co/functions/v1/stripe',
      headers := secret_headers, body := jsonb_build_object('action','recover_refunds'));
  end if;
  select count(*), coalesce(sum(amount_cents),0) into problem_count, problem_total from public.refund_problems;
  if problem_count = 0 then return; end if;
  perform net.http_post(url := 'https://gqwihtfjmxqxkzssnsrk.supabase.co/functions/v1/notify',
    headers := secret_headers,
    body := jsonb_build_object('event','admin_alert','customer_phone','__ADMIN_PHONE__',
      'admin_device_keys', to_jsonb(array['__ADMIN_DEVICE_KEYS__']),
      'message', format('%s refund(s) need a look ($%s total). Compare refund_problems with Stripe.',
        problem_count, to_char(problem_total/100.0,'FM999990.00'))));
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

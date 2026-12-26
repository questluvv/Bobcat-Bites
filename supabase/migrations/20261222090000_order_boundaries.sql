-- Apply in staging first. Does not replace the historical baseline.
begin;

-- Owner-rights operational view contains student contact information.
revoke all on public.stuck_payments from public, anon, authenticated;
grant select on public.stuck_payments to service_role;
revoke execute on function public.alert_stuck_payments() from public, anon, authenticated;
revoke execute on function public.notify_new_order() from public, anon, authenticated;
revoke execute on function public.notify_status_change() from public, anon, authenticated;
grant execute on function public.alert_stuck_payments() to service_role;

-- No browser can mutate money, ownership, timestamps or audit history.
drop policy if exists "Vendor updates own orders" on public.orders;
drop policy if exists "Student creates own orders" on public.orders;
drop policy if exists "Student creates own order items" on public.order_items;
drop policy if exists "Vendor logs status events on own orders" on public.order_status_events;
revoke insert, update, delete on public.orders, public.order_items, public.order_status_events from public, anon, authenticated;

-- Audit rows are written in the same transaction as the transition.
create or replace function public.audit_order_transition()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    insert into public.order_status_events(order_id, status, note)
    values (new.id, new.status, case when new.status = 'confirmed' and new.eta_minutes is not null
      then 'ETA ' || new.eta_minutes || ' min' else 'server transition' end);
  end if;
  return new;
end;
$$;
revoke all on function public.audit_order_transition() from public, anon, authenticated;
create trigger trg_audit_order_transition after insert or update of status on public.orders
for each row execute function public.audit_order_transition();

-- Vendor identity comes from the verified JWT, never a vendor_id from a browser.
-- Pickup is one tap: the vendor compares the code shown on both screens by eye.
-- A row lock serializes pickup against another pickup or cancellation.
create or replace function public.vendor_transition_order(
  p_order_id uuid, p_status text, p_eta_minutes integer default null
) returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders; expected text;
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  select ord.* into o from public.orders ord
  join public.vendors v on v.id = ord.vendor_id
  where ord.id = p_order_id and v.owner_user_id = auth.uid() and v.status = 'approved'
  for update of ord;
  if not found then raise exception 'Order unavailable'; end if;
  expected := case p_status when 'confirmed' then 'placed' when 'ready' then 'confirmed' when 'picked_up' then 'ready' else null end;
  if expected is null or o.status <> expected then raise exception 'Order already moved or transition unavailable'; end if;
  if o.payment_intent_id is null then raise exception 'Payment needs reconciliation'; end if;
  if p_status = 'confirmed' and (p_eta_minutes is null or p_eta_minutes < 1 or p_eta_minutes > 180) then
    raise exception 'ETA must be 1 to 180 minutes';
  end if;
  update public.orders set status = p_status, updated_at = now(),
    eta_minutes = case when p_status = 'confirmed' then p_eta_minutes else eta_minutes end,
    confirmed_at = case when p_status = 'confirmed' then now() else confirmed_at end,
    ready_at = case when p_status = 'ready' then now() else ready_at end,
    picked_up_at = case when p_status = 'picked_up' then now() else picked_up_at end
  where id = o.id;
end;
$$;
revoke all on function public.vendor_transition_order(uuid,text,integer) from public, anon;
grant execute on function public.vendor_transition_order(uuid,text,integer) to authenticated;

-- Durable inbox: store event identifiers only, never raw customer/payment payloads.
create table public.payment_webhook_events (
  event_id text primary key,
  order_id uuid not null references public.orders(id),
  event_type text not null,
  processed_at timestamptz not null default now()
);
alter table public.payment_webhook_events enable row level security;
revoke all on public.payment_webhook_events from public, anon, authenticated;
grant all on public.payment_webhook_events to service_role;
alter table public.orders add column checkout_session_id text unique;

create or replace function public.apply_checkout_event(
  p_event_id text, p_event_type text, p_order_id uuid, p_session_id text,
  p_payment_intent text, p_amount integer, p_currency text, p_payment_status text
) returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders;
begin
  select * into o from public.orders where id = p_order_id for update;
  if not found then raise exception 'Unknown order'; end if;
  if exists(select 1 from public.payment_webhook_events where event_id = p_event_id) then return; end if;
  if o.status = 'cancelled' and o.checkout_session_id is null and o.payment_intent_id is null then
    -- An old order that never saved its session. If this says paid, someone is owed
    -- money: needs_review makes the refund check look the payment up in Stripe.
    -- refund_status is added by the next migration.
    if p_payment_status = 'paid' then
      update public.orders set refund_status = 'needs_review', recovery_next_at = now(), updated_at = now() where id = o.id;
    end if;
    insert into public.payment_webhook_events(event_id,order_id,event_type) values(p_event_id,o.id,p_event_type);
    return;
  end if;
  if o.checkout_session_id is null or o.checkout_session_id <> p_session_id then
    raise exception 'Checkout session needs reconciliation';
  end if;
  if p_event_type in ('checkout.session.completed','checkout.session.async_payment_succeeded') then
    if p_payment_status is distinct from 'paid' or p_currency is distinct from 'usd'
       or p_amount is distinct from o.total_cents or nullif(p_payment_intent,'') is null then
      raise exception 'Payment does not match order';
    end if;
    if o.status = 'pending_payment' then
      update public.orders set status = 'placed', payment_intent_id = p_payment_intent, updated_at = now() where id = o.id;
    elsif o.status = 'cancelled' and o.payment_intent_id is null then
      -- Paid after it was cancelled. Keep the payment and owe the money back; the
      -- scheduled check sends it. refund_status is added by the next migration.
      update public.orders set payment_intent_id = p_payment_intent, refund_status = 'pending', recovery_next_at = now(), updated_at = now() where id = o.id;
    elsif o.payment_intent_id is distinct from p_payment_intent then
      raise exception 'Paid order needs reconciliation';
    end if;
  elsif p_event_type = 'checkout.session.expired' then
    if o.status = 'pending_payment' then
      update public.orders set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = o.id;
    end if;
  else raise exception 'Unsupported checkout event';
  end if;
  insert into public.payment_webhook_events(event_id,order_id,event_type) values(p_event_id,o.id,p_event_type);
end;
$$;
revoke all on function public.apply_checkout_event(text,text,uuid,text,text,integer,text,text) from public, anon, authenticated;
grant execute on function public.apply_checkout_event(text,text,uuid,text,text,integer,text,text) to service_role;
commit;

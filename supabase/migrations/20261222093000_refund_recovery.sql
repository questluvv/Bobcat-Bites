begin;
alter table public.orders add column refund_status text not null default 'none'
  check (refund_status in ('none','pending','succeeded','failed','needs_review'));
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
  if o.payment_intent_id is null then raise exception 'Payment needs reconciliation'; end if;
  update public.orders set status = 'cancelled', refund_status = 'pending', cancelled_at = now(), updated_at = now()
  where id = o.id returning * into o;
  -- Explicit JSON scalar gives PostgREST one object, not a table-shaped array.
  return to_jsonb(o);
end;
$$;
revoke all on function public.claim_order_cancellation(uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.claim_order_cancellation(uuid,uuid,uuid) to service_role;

create or replace function public.record_order_refund(
  p_order_id uuid, p_refund_id text, p_payment_intent text, p_amount integer,
  p_currency text, p_status text, p_event_id text default null
) returns text language plpgsql security definer set search_path = '' as $$
-- Returns the new refund status when this call changed it, otherwise null.
declare o public.orders; next_status text; changed text;
begin
  select * into o from public.orders where id = p_order_id for update;
  if not found then raise exception 'Order unavailable'; end if;
  if p_event_id is not null and exists(select 1 from public.payment_webhook_events where event_id = p_event_id) then return null; end if;
  if o.status <> 'cancelled' or o.payment_intent_id is distinct from p_payment_intent
     or o.total_cents is distinct from p_amount or p_currency is distinct from 'usd'
     or nullif(p_refund_id,'') is null
     or (o.refund_id is not null and o.refund_id <> p_refund_id) then
    raise exception 'Refund needs reconciliation';
  end if;
  next_status := case p_status when 'succeeded' then 'succeeded' when 'failed' then 'failed'
    when 'canceled' then 'failed' when 'pending' then 'pending' when 'requires_action' then 'needs_review' else null end;
  if next_status is null then raise exception 'Unknown refund status'; end if;
  -- Canonical Stripe retrieval precedes this RPC for webhook deliveries.
  -- A stale request response must not rewind a terminal refund.
  if o.refund_status <> 'succeeded' and not (o.refund_status = 'failed' and next_status = 'pending') then
    update public.orders set refund_id = p_refund_id, refund_status = next_status, updated_at = now() where id = o.id;
    if o.refund_status is distinct from next_status then
      changed := next_status;
      insert into public.order_status_events(order_id,status,note) values(o.id,'cancelled','refund ' || next_status);
    end if;
  end if;
  if p_event_id is not null then
    insert into public.payment_webhook_events(event_id,order_id,event_type) values(p_event_id,o.id,'refund.updated');
  end if;
  return changed;
end;
$$;
revoke all on function public.record_order_refund(uuid,text,text,integer,text,text,text) from public, anon, authenticated;
grant execute on function public.record_order_refund(uuid,text,text,integer,text,text,text) to service_role;
commit;

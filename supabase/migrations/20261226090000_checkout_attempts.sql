-- One checkout attempt = one order = one Stripe Checkout Session.
-- Additive. Apply before deploying the stripe function that calls claim_checkout.
begin;

alter table public.orders
  -- Random key the app keeps for one cart. Scoped to the student, never trusted alone.
  add column checkout_key text,
  -- Hash of exactly what Stripe is asked to charge, so a changed cart or price is seen.
  add column checkout_fingerprint text,
  -- True while this order holds the student's one payable checkout at this truck.
  add column checkout_open boolean not null default false;

create unique index orders_one_open_checkout on public.orders(student_id, vendor_id)
  where checkout_open and status = 'pending_payment';
create unique index orders_checkout_key on public.orders(student_id, vendor_id, checkout_key)
  where checkout_key is not null and status <> 'cancelled';

-- Outcomes:
--   new       order and items created together; open a Stripe session for it
--   existing  same cart is already open; reuse its session
--   replace   a different cart is open; close that session first, then call again
--   paid      this checkout key already belongs to a paid order
create or replace function public.claim_checkout(
  p_student_id uuid, p_vendor_id uuid, p_checkout_key text, p_fingerprint text,
  p_total_cents integer, p_pickup_code text, p_lines jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.orders; lines_total bigint;
begin
  -- Serializes every checkout by this student, across tabs and retries.
  perform 1 from public.students where id = p_student_id for update;
  if not found then raise exception 'Unknown student'; end if;

  if p_checkout_key is not null then
    select * into o from public.orders
    where student_id = p_student_id and vendor_id = p_vendor_id and checkout_key = p_checkout_key
      and status <> 'cancelled' and not (status = 'pending_payment' and checkout_open);
    if found then return jsonb_build_object('outcome', 'paid', 'order', to_jsonb(o)); end if;
  end if;

  select * into o from public.orders
  where student_id = p_student_id and vendor_id = p_vendor_id and checkout_open and status = 'pending_payment';
  if found then
    return jsonb_build_object('order', to_jsonb(o), 'outcome',
      case when o.checkout_fingerprint = p_fingerprint then 'existing' else 'replace' end);
  end if;

  select sum(l.unit_price_cents::bigint * l.quantity) into lines_total
  from jsonb_to_recordset(p_lines) as l(unit_price_cents integer, quantity integer);
  if lines_total is distinct from p_total_cents then raise exception 'Order total does not match its items'; end if;

  insert into public.orders(student_id, vendor_id, status, pickup_code, total_cents, subtotal_cents,
    checkout_key, checkout_fingerprint, checkout_open)
  values (p_student_id, p_vendor_id, 'pending_payment', p_pickup_code, p_total_cents, p_total_cents,
    p_checkout_key, p_fingerprint, true) returning * into o;
  insert into public.order_items(order_id, menu_item_id, item_name_snapshot, unit_price_cents, quantity)
  select o.id, l.menu_item_id, l.item_name_snapshot, l.unit_price_cents, l.quantity
  from jsonb_to_recordset(p_lines)
    as l(menu_item_id uuid, item_name_snapshot text, unit_price_cents integer, quantity integer);
  return jsonb_build_object('outcome', 'new', 'order', to_jsonb(o));
end;
$$;
revoke all on function public.claim_checkout(uuid,uuid,text,text,integer,text,jsonb) from public, anon, authenticated;
grant execute on function public.claim_checkout(uuid,uuid,text,text,integer,text,jsonb) to service_role;
commit;

-- One checkout attempt = one order = one Stripe Checkout Session.
-- Additive. Apply before deploying the stripe function that calls claim_checkout.
begin;

alter table public.orders
  -- Exactly what Stripe is asked to charge. A changed cart or price is seen as a change
  -- here, and a lost request can be repeated word for word to find its session.
  add column checkout_params text,
  -- True while this order holds the student's one payable checkout at this truck.
  add column checkout_open boolean not null default false;

create unique index orders_one_open_checkout on public.orders(student_id, vendor_id)
  where checkout_open and status = 'pending_payment';

-- Random keys the app keeps for a cart. Every key that was ever given an order's checkout
-- stays tied to that order, because two tabs with different keys can share one checkout.
create table public.checkout_keys (
  student_id uuid not null references public.students(id),
  vendor_id uuid not null references public.vendors(id),
  checkout_key text not null,
  order_id uuid not null references public.orders(id),
  primary key (student_id, vendor_id, checkout_key)
);
alter table public.checkout_keys enable row level security;
revoke all on public.checkout_keys from public, anon, authenticated;
grant all on public.checkout_keys to service_role;

-- Outcomes:
--   new       order and items created together; open a Stripe session for it
--   existing  same cart is already open; reuse its session, and tie this key to it in
--             checkout_keys before handing the session out
--   replace   a different cart is open; close that session first, then call again
--   paid      this checkout key already belongs to a paid order
create or replace function public.claim_checkout(
  p_student_id uuid, p_vendor_id uuid, p_checkout_key text, p_params text,
  p_total_cents integer, p_pickup_code text, p_lines jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.orders; lines_total bigint;
begin
  -- Serializes every checkout by this student, across tabs and retries.
  perform 1 from public.students where id = p_student_id for update;
  if not found then raise exception 'Unknown student'; end if;

  if p_checkout_key is not null then
    select o2.* into o from public.checkout_keys k join public.orders o2 on o2.id = k.order_id
    where k.student_id = p_student_id and k.vendor_id = p_vendor_id and k.checkout_key = p_checkout_key
      and o2.status <> 'cancelled' and not (o2.status = 'pending_payment' and o2.checkout_open);
    if found then return jsonb_build_object('outcome', 'paid', 'order', to_jsonb(o)); end if;
  end if;

  select * into o from public.orders
  where student_id = p_student_id and vendor_id = p_vendor_id and checkout_open and status = 'pending_payment';
  if found then
    return jsonb_build_object('order', to_jsonb(o), 'outcome',
      case when o.checkout_params = p_params then 'existing' else 'replace' end);
  end if;

  select sum(l.unit_price_cents::bigint * l.quantity) into lines_total
  from jsonb_to_recordset(p_lines) as l(unit_price_cents integer, quantity integer);
  if lines_total is distinct from p_total_cents then raise exception 'Order total does not match its items'; end if;

  insert into public.orders(student_id, vendor_id, status, pickup_code, total_cents, subtotal_cents,
    checkout_params, checkout_open)
  values (p_student_id, p_vendor_id, 'pending_payment', p_pickup_code, p_total_cents, p_total_cents,
    p_params, true) returning * into o;
  -- A key reused after its order was cancelled moves to the new order.
  insert into public.checkout_keys select p_student_id, p_vendor_id, p_checkout_key, o.id where p_checkout_key is not null
  on conflict (student_id, vendor_id, checkout_key) do update set order_id = excluded.order_id;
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

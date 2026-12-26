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
-- Written only by the two functions below, which hold the locks that make it safe.
revoke all on public.checkout_keys from public, anon, authenticated, service_role;
grant select on public.checkout_keys to service_role;

-- Outcomes:
--   new       order and items created together; open a Stripe session for it
--   existing  same cart is already open; reuse its session, and call tie_checkout_key
--             before handing the session out
--   replace   a different cart is open; close that session first, then call again
--   paid      this checkout key already belongs to an order that was or may be paid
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
    -- Read and locked in one step: a payment, expiry or cancellation already under way
    -- finishes first, and a later one waits until this claim is done.
    select ord.* into o from public.checkout_keys k join public.orders ord on ord.id = k.order_id
    where k.student_id = p_student_id and k.vendor_id = p_vendor_id and k.checkout_key = p_checkout_key
    for update of ord;
    -- The key is free again only if its order was cancelled and never paid.
    if found and not (o.status = 'pending_payment' and o.checkout_open)
       and not (o.status = 'cancelled' and o.payment_intent_id is null and o.refund_status = 'none') then
      return jsonb_build_object('outcome', 'paid', 'order', to_jsonb(o));
    end if;
  end if;

  -- If the key's order is still open, this is that same order, already locked.
  select * into o from public.orders
  where student_id = p_student_id and vendor_id = p_vendor_id and checkout_open and status = 'pending_payment'
  for update;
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
  -- Checked above: this key is new, or its order was cancelled unpaid.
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

-- Ties a key to the open checkout it is about to be shown. False means things changed
-- since claim_checkout answered: do not show the page, claim again.
create or replace function public.tie_checkout_key(p_order_id uuid, p_checkout_key text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare o public.orders; tied public.orders;
begin
  perform 1 from public.students where id = (select student_id from public.orders where id = p_order_id) for update;
  select * into o from public.orders where id = p_order_id for update;
  if not found or o.status = 'cancelled' then return false; end if;
  select ord.* into tied from public.checkout_keys k join public.orders ord on ord.id = k.order_id
  where k.student_id = o.student_id and k.vendor_id = o.vendor_id and k.checkout_key = p_checkout_key
  for update of ord;
  -- Never move a key off an order that was or may be paid.
  if found and tied.id <> o.id
     and not (tied.status = 'cancelled' and tied.payment_intent_id is null and tied.refund_status = 'none') then
    return false;
  end if;
  insert into public.checkout_keys values (o.student_id, o.vendor_id, p_checkout_key, o.id)
  on conflict (student_id, vendor_id, checkout_key) do update set order_id = excluded.order_id;
  return o.status = 'pending_payment' and o.checkout_open;
end;
$$;
revoke all on function public.tie_checkout_key(uuid,text) from public, anon, authenticated;
grant execute on function public.tie_checkout_key(uuid,text) to service_role;
commit;

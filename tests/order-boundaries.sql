-- Disposable database regression tests; use psql -v ON_ERROR_STOP=1.
\set ON_ERROR_STOP on
begin;
create function public.expect_error(stmt text, pattern text) returns void language plpgsql as $$
begin
  begin execute stmt;
  exception when others then
    if sqlerrm not like pattern then raise exception 'Unexpected failure: %', sqlerrm; end if;
    return;
  end;
  raise exception 'Expected statement to fail: %', stmt;
end;
$$;
insert into auth.users(id) values ('10000000-0000-0000-0000-000000000001'),('10000000-0000-0000-0000-000000000002');
insert into public.vendors(id,owner_user_id,name,status) values
 ('20000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001','Fixture A','approved'),
 ('20000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000002','Fixture B','approved');
insert into public.students(id,device_key) values('30000000-0000-0000-0000-000000000001','fixture-device-key');
insert into public.orders(id,student_id,vendor_id,status,pickup_code,total_cents,payment_intent_id,checkout_session_id) values
 ('40000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001','placed','1234',1500,'pi_fixture',null),
 ('40000000-0000-0000-0000-000000000002','30000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000002','pending_payment','2345',1500,null,'cs_fixture');

set local role anon;
select public.expect_error('select * from public.stuck_payments','permission denied%');
select public.expect_error('select public.alert_stuck_payments()','permission denied%');
select public.expect_error($q$select public.vendor_transition_order('40000000-0000-0000-0000-000000000001','confirmed',10)$q$,'permission denied%');
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub','10000000-0000-0000-0000-000000000001',true);
do $$ begin
  if exists(select 1 from public.orders where vendor_id='20000000-0000-0000-0000-000000000002') then raise exception 'Cross-vendor read'; end if;
end $$;
select public.expect_error('select * from public.stuck_payments','permission denied%');
select public.expect_error($q$insert into public.order_status_events(order_id,status) values('40000000-0000-0000-0000-000000000001','picked_up')$q$,'permission denied%');
select public.expect_error($q$update public.orders set total_cents=1 where id='40000000-0000-0000-0000-000000000001'$q$,'permission denied%');
select public.expect_error($q$select public.vendor_transition_order('40000000-0000-0000-0000-000000000002','confirmed',10)$q$,'Order unavailable%');
select public.expect_error($q$select public.vendor_transition_order('40000000-0000-0000-0000-000000000001','picked_up')$q$,'Order already moved%');
select public.expect_error($q$select public.vendor_transition_order('40000000-0000-0000-0000-000000000001','confirmed',0)$q$,'ETA must%');
select public.vendor_transition_order('40000000-0000-0000-0000-000000000001','confirmed',10);
select public.vendor_transition_order('40000000-0000-0000-0000-000000000001','ready');
select public.vendor_transition_order('40000000-0000-0000-0000-000000000001','picked_up');
select public.expect_error($q$select public.vendor_transition_order('40000000-0000-0000-0000-000000000001','picked_up')$q$,'Order already moved%');
reset role;

set local role service_role;
select public.expect_error($q$select public.apply_checkout_event('evt_bad','checkout.session.completed','40000000-0000-0000-0000-000000000002','cs_fixture','pi_second',1,'usd','paid')$q$,'Payment does not match%');
select public.expect_error($q$select public.apply_checkout_event('evt_bad','checkout.session.completed','40000000-0000-0000-0000-000000000002','cs_wrong','pi_second',1500,'usd','paid')$q$,'Checkout session needs%');
select public.apply_checkout_event('evt_paid','checkout.session.completed','40000000-0000-0000-0000-000000000002','cs_fixture','pi_second',1500,'usd','paid');
select public.apply_checkout_event('evt_paid','checkout.session.completed','40000000-0000-0000-0000-000000000002','cs_fixture','pi_second',1500,'usd','paid');
select public.claim_order_cancellation('40000000-0000-0000-0000-000000000002',null,'30000000-0000-0000-0000-000000000001');
do $$ declare claimed jsonb; begin
  claimed := public.claim_order_cancellation('40000000-0000-0000-0000-000000000002',null,'30000000-0000-0000-0000-000000000001');
  if jsonb_typeof(claimed) <> 'object' or claimed->>'refund_status' <> 'pending' then raise exception 'Cancellation response shape/state'; end if;
end $$;
do $$ declare oid uuid := '40000000-0000-0000-0000-000000000002'; begin
  -- Only the call that changes the status reports it, so the student hears once.
  if public.record_order_refund(oid,'re_fixture','pi_second',1500,'usd','pending') is not null then raise exception 'Unchanged pending reported'; end if;
  if public.record_order_refund(oid,'re_fixture','pi_second',1500,'usd','succeeded','evt_refund') is distinct from 'succeeded' then raise exception 'Success not reported'; end if;
  if public.record_order_refund(oid,'re_fixture','pi_second',1500,'usd','succeeded','evt_refund') is not null then raise exception 'Repeat event reported'; end if;
  if public.record_order_refund(oid,'re_fixture','pi_second',1500,'usd','succeeded') is not null then raise exception 'Repeat success reported'; end if;
  if public.record_order_refund(oid,'re_fixture','pi_second',1500,'usd','pending') is not null then raise exception 'Rewind reported'; end if;
  -- A bank can send a successful refund back. That failure must stick.
  if public.record_order_refund(oid,'re_fixture','pi_second',1500,'usd','failed','evt_refund_failed') is distinct from 'failed' then raise exception 'Late failure not reported'; end if;
  if public.record_order_refund(oid,'re_fixture','pi_second',1500,'usd','succeeded') is not null then raise exception 'Stale success reported'; end if;
  if (select refund_status from public.orders where id=oid) <> 'failed' then raise exception 'Stale success undid a failure'; end if;
  if public.record_order_refund(oid,'re_replacement','pi_second',1500,'usd','succeeded') is distinct from 'succeeded' then raise exception 'Replacement refund not recorded'; end if;
end $$;
select public.expect_error($q$select public.record_order_refund('40000000-0000-0000-0000-000000000002','re_replacement','pi_second',750,'usd','succeeded')$q$,'Refund needs reconciliation%');
reset role;
do $$ begin
  if not exists(select 1 from public.order_status_events where order_id='40000000-0000-0000-0000-000000000001' and note='ETA 10 min') then raise exception 'ETA missing from timeline'; end if;
  if (select count(*) from public.order_status_events where order_id='40000000-0000-0000-0000-000000000001' and status='picked_up') <> 1 then raise exception 'Duplicate pickup audit'; end if;
  if (select count(*) from public.payment_webhook_events where event_id='evt_paid') <> 1 then raise exception 'Duplicate payment inbox'; end if;
  if (select count(*) from public.payment_webhook_events where event_id='evt_bad') <> 0 then raise exception 'Failed event persisted'; end if;
  if (select refund_status from public.orders where id='40000000-0000-0000-0000-000000000002') <> 'succeeded' then raise exception 'Refund state rewound'; end if;
end $$;
rollback;

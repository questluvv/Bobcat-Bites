// Refund recovery against real PostgreSQL and a simulated Stripe ledger. See db-harness.mjs.
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addItem, call, checkout, dashboardRefund, db, orders, pool, reset, sql, studentPays, webhook, world } from './db-harness.mjs';

after(() => pool.end());
beforeEach(reset);
async function paidOrder() {
  const r = await checkout([{ menu_item_id: await addItem('Plate', 1750), quantity: 1 }]);
  const s = studentPays(r.url);
  assert.equal(await webhook('checkout.session.completed', s), 200);
  return { id: r.order_id, pi: s.payment_intent, pay: world.payments.get(s.payment_intent) };
}
const order = async (id) => (await sql('select * from orders where id=$1', [id]))[0];
const vendorCancel = (id) => call({ action: 'cancel_order', order_id: id });
const studentCancel = (id) => call({ action: 'student_cancel_order', order_id: id, device_key: world.device });
const recover = (secret = 'fixture-notify') => call({ action: 'recover_refunds' }, { 'x-notify-secret': secret });
const refundPosts = () => world.requests.filter((r) => r.method === 'POST' && r.path === 'refunds');
const told = () => world.messages.map((m) => m.new_status);
const age = (id, minutes) => sql(`update orders set updated_at = now() - make_interval(mins => $2) where id=$1`, [id, minutes]);

test('1750 charge, 123 fee, 1627 to the truck; a full refund returns every cent', async () => {
  const o = await paidOrder();
  const truck = () => o.pay.amount - o.pay.reversed - (o.pay.fee - o.pay.feeRefunded);
  assert.deepEqual([o.pay.amount, o.pay.fee, truck()], [1750, 123, 1627]);
  const r = await vendorCancel(o.id);
  assert.equal(r.refunded, true); assert.equal(r.amount_cents, 1750);
  const sent = new URLSearchParams(refundPosts()[0].body);
  assert.deepEqual(['amount', 'reverse_transfer', 'refund_application_fee'].map((k) => sent.get(k)), ['1750', 'true', 'true']);
  assert.deepEqual([o.pay.refunds[0].amount, o.pay.reversed, o.pay.feeRefunded, truck()], [1750, 1750, 123, 0]);
  const row = await order(o.id);
  assert.deepEqual([row.status, row.refund_status, row.refund_reversal_status, row.total_cents], ['cancelled', 'succeeded', 'complete', 1750]);
});
test('a paid webhook that hits a database outage keeps the payment reference on retry', async () => {
  const r = await checkout([{ menu_item_id: await addItem('Plate', 1750), quantity: 1 }]);
  const s = studentPays(r.url);
  world.failRpc = 'apply_checkout_event';
  assert.equal(await webhook('checkout.session.completed', s, 'evt_same' + r.order_id), 500);
  assert.equal((await order(r.order_id)).status, 'pending_payment');
  assert.equal(await webhook('checkout.session.completed', s, 'evt_same' + r.order_id), 200);
  const row = await order(r.order_id);
  assert.deepEqual([row.status, row.payment_intent_id, row.total_cents], ['placed', s.payment_intent, 1750]);
});

test('finding 1: a refund the bank later rejects is recorded and the student is told', async () => {
  const o = await paidOrder();
  await vendorCancel(o.id);
  assert.equal((await order(o.id)).refund_status, 'succeeded');
  o.pay.refunds[0].status = 'failed';
  assert.equal(await webhook('refund.failed', o.pay.refunds[0]), 200);
  assert.equal((await order(o.id)).refund_status, 'failed');
  assert.deepEqual(told(), ['refund_succeeded', 'refund_failed']);
});
test('finding 1: a success read before the failure cannot undo it afterwards', async () => {
  const o = await paidOrder();
  world.refundStatus = 'pending';
  await vendorCancel(o.id);
  const refund = o.pay.refunds[0];
  refund.status = 'succeeded';
  // Between this delivery reading "succeeded" and saving it, the failure lands.
  world.afterList = async () => { world.afterList = null; refund.status = 'failed'; assert.equal(await webhook('refund.failed', refund), 200); };
  assert.equal(await webhook('refund.updated', refund), 200);
  assert.equal((await order(o.id)).refund_status, 'failed');
});
test('a new full refund after a failed one is recorded as the real outcome', async () => {
  const o = await paidOrder();
  await vendorCancel(o.id);
  o.pay.refunds[0].status = 'failed';
  await webhook('refund.failed', o.pay.refunds[0]);
  const second = dashboardRefund(o.pi, { amount: 1750 });
  assert.equal(await webhook('refund.created', second), 200);
  const row = await order(o.id);
  assert.deepEqual([row.refund_status, row.refund_id], ['succeeded', second.id]);
});

test('finding 2: a dashboard refund of an active order is flagged, not ignored', async () => {
  for (const amount of [1750, 1000]) {
    const o = await paidOrder();
    assert.equal(await webhook('refund.created', dashboardRefund(o.pi, { amount })), 200);
    const row = await order(o.id);
    assert.deepEqual([row.status, row.refund_status], ['placed', 'needs_review'], String(amount));
    assert.equal(refundPosts().length, 0);
  }
});
test('finding 2: a refund matching no order or two orders is kept for a person', async () => {
  const o = await paidOrder(), other = await paidOrder();
  const refund = dashboardRefund(o.pi, {});
  await sql('update orders set payment_intent_id=$1 where id=$2', [o.pi, other.id]);
  assert.equal(await webhook('refund.created', refund, 'evt_two' + o.id), 200);
  assert.equal(await webhook('refund.created', refund, 'evt_two' + o.id), 200);
  assert.deepEqual([(await order(o.id)).refund_status, (await order(other.id)).refund_status], ['needs_review', 'needs_review']);
  await sql(`update orders set payment_intent_id='pi_other_' || id where payment_intent_id=$1`, [o.pi]);
  assert.equal(await webhook('refund.updated', refund), 200);
  assert.deepEqual((await sql('select reason, amount_cents from payment_exceptions where refund_id=$1 order by created_at', [refund.id]))
    .map((x) => [x.reason, x.amount_cents]), [['several orders', 1750], ['no order', 1750]]);
});

test('finding 3: a refund that never reached Stripe is recovered by the vendor button', async () => {
  const o = await paidOrder();
  world.offline = (m, path) => path === 'refunds';
  assert.equal((await studentCancel(o.id)).code, 'refund_pending');
  assert.deepEqual([(await order(o.id)).refund_status, o.pay.refunds.length], ['pending', 0]);
  world.offline = null;
  assert.equal((await vendorCancel(o.id)).amount_cents, 1750);
  assert.equal((await order(o.id)).refund_status, 'succeeded');
  assert.equal(refundPosts().at(-1).key, 'refund_' + o.id);
});
test('finding 3: the scheduled check recovers it too, once, and only with the secret', async () => {
  const o = await paidOrder();
  world.offline = (m, path) => path === 'refunds';
  await studentCancel(o.id);
  world.offline = null;
  assert.equal((await recover('wrong')).status, 403);
  assert.equal((await recover('')).status, 403);
  await recover();
  assert.equal(o.pay.refunds.length, 0, 'a brand-new cancellation is left to its own request');
  await age(o.id, 30);
  await Promise.all([recover(), recover()]);
  assert.deepEqual(o.pay.refunds.map((r) => r.amount), [1750]);
  assert.equal((await order(o.id)).refund_status, 'succeeded');
  assert.deepEqual(told(), ['refund_succeeded']);
});
test('finding 3: a refund Stripe made but we never heard about is found, not repeated', async () => {
  const o = await paidOrder();
  world.failRpc = 'record_order_refund';
  assert.equal((await vendorCancel(o.id)).code, 'refund_pending');
  world.keys.clear(); // Stripe may forget keys after 24 hours.
  await age(o.id, 26 * 60);
  await recover();
  assert.equal(refundPosts().length, 1);
  assert.deepEqual(o.pay.refunds.map((r) => r.amount), [1750]);
  assert.equal((await order(o.id)).refund_status, 'succeeded');
});
test('student and vendor cancelling together make one 1750 refund and one message', async () => {
  const o = await paidOrder();
  await Promise.all([studentCancel(o.id), vendorCancel(o.id), vendorCancel(o.id)]);
  assert.deepEqual(o.pay.refunds.map((r) => r.amount), [1750]);
  assert.deepEqual(told(), ['refund_succeeded']);
});

test('finding 4: a 1000 dashboard refund stops the app sending the other 750', async () => {
  const o = await paidOrder();
  dashboardRefund(o.pi, { amount: 1000 });
  const r = await vendorCancel(o.id);
  assert.deepEqual([r.refunded, r.refund_status, r.amount_cents], [false, 'needs_review', 0]);
  assert.deepEqual(o.pay.refunds.map((x) => x.amount), [1000]);
  assert.equal((await order(o.id)).refund_status, 'needs_review');
  await vendorCancel(o.id);
  assert.equal(refundPosts().length, 0);
});
test('finding 4: a partial refund slipping in after the check is still never topped up', async () => {
  const o = await paidOrder();
  world.afterList = () => { world.afterList = null; dashboardRefund(o.pi, { amount: 1000 }); };
  assert.equal((await vendorCancel(o.id)).refund_status, 'needs_review');
  assert.deepEqual(o.pay.refunds.map((x) => x.amount), [1000]);
});

test('two dashboard refunds of 1000 and 750 are never recorded as one full refund', async () => {
  const o = await paidOrder();
  dashboardRefund(o.pi, { amount: 1000 }); dashboardRefund(o.pi, { amount: 750 });
  assert.equal((await vendorCancel(o.id)).refund_status, 'needs_review');
  assert.match(world.logs.join(' '), /partial or repeated refunds/);
});
test('a pending refund is not called refunded, and repeats do not send another', async () => {
  const o = await paidOrder();
  world.refundStatus = 'pending';
  for (let i = 0; i < 2; i++) {
    const r = await vendorCancel(o.id);
    assert.deepEqual([r.status, r.refunded, r.refund_status, r.amount_cents], [200, false, 'pending', 0]);
  }
  assert.equal(refundPosts().length, 1);
  assert.deepEqual(told(), []);
  o.pay.refunds[0].status = 'succeeded';
  assert.equal(await webhook('refund.updated', { id: o.pay.refunds[0].id, status: 'pending' }), 200);
  assert.deepEqual([(await order(o.id)).refund_status, ...told()], ['succeeded', 'refund_succeeded']);
});
test('a failed student message never turns a completed refund into an error', async () => {
  const o = await paidOrder();
  world.notifyDown = true;
  const r = await vendorCancel(o.id);
  assert.deepEqual([r.status, r.amount_cents], [200, 1750]);
  assert.match(world.logs.join(' '), /notify returned 403/);
});

test('finding 5: refunding the student without taking back the truck share is flagged', async () => {
  const o = await paidOrder();
  dashboardRefund(o.pi, {});
  assert.equal((await vendorCancel(o.id)).refunded, true);
  const row = await order(o.id);
  assert.deepEqual([row.refund_status, row.refund_reversal_status], ['succeeded', 'needs_review']);
});

// Older code could move an order to the kitchen and fail to save which payment paid for it.
async function lostPayment({ paid = true, session = false } = {}) {
  const r = await checkout([{ menu_item_id: await addItem('Plate', 1750), quantity: 1 }]);
  const s = [...world.sessions.values()].find((x) => x.url === r.url);
  if (paid) studentPays(r.url);
  await sql(`update orders set status='placed', payment_intent_id=null, checkout_session_id = case when $2 then checkout_session_id end where id=$1`, [r.order_id, session]);
  return { id: r.order_id, s, pay: world.payments.get(s.payment_intent) };
}
const problems = async (id) => (await sql('select problem, amount_cents from refund_problems where order_id=$1', [id])).map((p) => [p.problem, p.amount_cents]);
test('lost payment id: cancelling finds the payment in Stripe and refunds 1750', async () => {
  for (const [session, cancel] of [[true, vendorCancel], [false, studentCancel]]) {
    const o = await lostPayment({ session });
    assert.deepEqual([(await cancel(o.id)).amount_cents, o.pay.refunds.map((x) => x.amount), o.pay.reversed, o.pay.feeRefunded], [1750, [1750], 1750, 123]);
    const row = await order(o.id);
    assert.deepEqual([row.status, row.refund_status, row.payment_intent_id, row.checkout_session_id], ['cancelled', 'succeeded', o.s.payment_intent, o.s.id]);
  }
});
test('truly unpaid order: cancels cleanly, closes its payment page, no refund and no message', async () => {
  for (const status of ['open', 'expired']) {
    const o = await lostPayment({ paid: false, session: true });
    o.s.status = status;
    const r = await vendorCancel(o.id);
    assert.deepEqual([r.status, r.refunded, r.refund_status, r.amount_cents], [200, false, 'none', 0]);
    assert.equal(o.s.status, 'expired');
    assert.deepEqual([(await order(o.id)).status, refundPosts().length, told(), await problems(o.id)], ['cancelled', 0, [], []]);
  }
});
test('payment cannot be determined: flagged with its 1750 cents, then settled when Stripe answers', async () => {
  const o = await lostPayment();
  world.offline = (m, path) => path.startsWith('checkout/sessions');
  assert.deepEqual([(await vendorCancel(o.id)).refund_status, (await order(o.id)).status], ['needs_review', 'cancelled']);
  assert.deepEqual(await problems(o.id), [['refund needs_review', 1750]]);
  await recover();
  assert.equal(o.pay.refunds.length, 0);
  world.offline = null;
  await recover();
  assert.deepEqual([(await order(o.id)).refund_status, o.pay.refunds.map((x) => x.amount)], ['succeeded', [1750]]);
});
test('no session in Stripe, or one for other cents, is never treated as unpaid', async () => {
  const gone = await lostPayment(); world.sessions.delete(gone.s.id);
  const other = await lostPayment(); other.s.amount_total = 1700;
  for (const o of [gone, other]) {
    assert.equal((await vendorCancel(o.id)).refund_status, 'needs_review');
    assert.deepEqual(await problems(o.id), [['refund needs_review', 1750]]);
  }
  assert.equal(refundPosts().length, 0);
});
test('a payment landing on an already cancelled order is saved and refunded, not lost', async () => {
  const r = await checkout([{ menu_item_id: await addItem('Plate', 1750), quantity: 1 }]);
  await sql(`update orders set status='cancelled' where id=$1`, [r.order_id]);
  const s = studentPays(r.url);
  assert.equal(await webhook('checkout.session.completed', s), 200);
  assert.deepEqual([(await order(r.order_id)).status, (await order(r.order_id)).refund_status], ['cancelled', 'pending']);
  await age(r.order_id, 30); await recover();
  assert.deepEqual(world.payments.get(s.payment_intent).refunds.map((x) => x.amount), [1750]);
});
test('the watchdog counts problems and calls out without exposing anything to browsers', async () => {
  const o = await paidOrder();
  dashboardRefund(o.pi, { amount: 1000 });
  await vendorCancel(o.id);
  assert.equal((await sql('select problem from refund_problems where order_id=$1', [o.id]))[0].problem, 'refund needs_review');
  await sql('select check_old_refunds()');
  for (const role of ['anon', 'authenticated']) {
    const c = await pool.connect();
    try {
      await c.query(`set role ${role}`);
      for (const q of ['select check_old_refunds()', 'select * from refund_problems', 'select * from payment_exceptions'])
        await assert.rejects(c.query(q), /permission denied/);
    } finally { await c.query('reset role'); c.release(); }
  }
});
test('two pickup taps on separate connections: exactly one succeeds', async () => {
  const o = await paidOrder();
  await sql(`update orders set status='ready' where id=$1`, [o.id]);
  const tap = async () => {
    const c = await pool.connect();
    try { await c.query("select set_config('request.jwt.claim.sub',$1,false)", [world.user]); await c.query('set role authenticated');
      await c.query('select vendor_transition_order($1,$2)', [o.id, 'picked_up']); return 'ok'; }
    catch (e) { return e.message; }
    finally { await c.query('reset role'); c.release(); }
  };
  assert.deepEqual((await Promise.all([tap(), tap()])).sort(), ['Order already moved or transition unavailable', 'ok']);
});

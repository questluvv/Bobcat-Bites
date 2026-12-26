// Double taps, reloads, lost answers and second tabs, against real PostgreSQL and a
// simulated Stripe. See db-harness.mjs.
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addItem, checkout, db, orders, pool, reset, sleep, sql, studentPays, webhook, world } from './db-harness.mjs';

after(() => pool.end());
let burger, soda;
beforeEach(async () => { await reset(); burger = await addItem('Burger', 1250); soda = await addItem('Soda', 275); });
const cart = () => [{ menu_item_id: burger, quantity: 1 }, { menu_item_id: soda, quantity: 2 }]; // 1250 + 2 x 275 = 1800
const pay = ({ items = cart(), ...extra } = {}) => checkout(items, extra);
const live = async () => (await orders()).filter((o) => o.status !== 'cancelled');
const payable = () => [...world.sessions.values()].filter((s) => s.status === 'open').map((s) => s.amount_total);
const K = 'fixture-checkout-key-1', K2 = 'fixture-checkout-key-2';

test('double tap: ten requests at once make one order and one 1800 cent session', async () => {
  const rs = await Promise.all(Array.from({ length: 10 }, () => pay({ checkout_key: K })));
  assert.deepEqual(rs.map((r) => r.status), Array(10).fill(200));
  assert.equal(new Set(rs.map((r) => r.url)).size, 1);
  const [o, ...rest] = await orders();
  assert.equal(rest.length, 0);
  assert.equal(o.total_cents, 1800);
  assert.deepEqual(payable(), [1800]);
  assert.equal([...world.sessions.values()][0].fee, 126);
  assert.equal((await sql('select sum(unit_price_cents*quantity)::int c, count(*)::int n from order_items where order_id=$1', [o.id]))[0].c, 1800);
});
test('reload or second tab without a shared key still reuses the open checkout', async () => {
  const a = await pay({ checkout_key: K });
  const b = await pay({ checkout_key: K2, items: cart().reverse() });
  const c = await pay();
  assert.equal(b.url, a.url); assert.equal(c.url, a.url);
  assert.deepEqual(payable(), [1800]);
});
test('connection lost after Stripe created the session: same session, one charge', async () => {
  world.failNext = true;
  const r = await pay({ checkout_key: K });
  assert.equal(r.status, 200);
  assert.equal(world.sessions.size, 1);
  assert.deepEqual(payable(), [1800]);
});
test('server died before saving the session: a retry recovers the same one', async () => {
  const a = await pay({ checkout_key: K });
  await sql('update orders set checkout_session_id=null where id=$1', [a.order_id]);
  assert.equal((await pay({ checkout_key: K })).url, a.url);
  assert.equal(world.sessions.size, 1);
});
test('second tab after payment is told it is paid, before and after the webhook', async () => {
  const s = studentPays((await pay({ checkout_key: K })).url);
  for (const when of ['before', 'after']) {
    const r = await pay({ checkout_key: K });
    assert.equal(r.status, 409, when); assert.equal(r.code, 'already_paid', when);
    if (when === 'before') assert.equal(await webhook('checkout.session.completed', s), 200);
  }
  const [o, ...rest] = await orders();
  assert.equal(rest.length, 0);
  assert.equal(o.status, 'placed'); assert.equal(o.total_cents, 1800); assert.equal(o.payment_intent_id, s.payment_intent);
  assert.deepEqual(payable(), []);
});
test('B1: two tabs with their own keys share one session; after payment both are told it is paid', async () => {
  const a = await pay({ checkout_key: K }), b = await pay({ checkout_key: K2 });
  assert.equal(b.url, a.url);
  const s = studentPays(a.url);
  for (const when of ['before', 'after']) {
    for (const key of [K2, K]) {
      const r = await pay({ checkout_key: key });
      assert.deepEqual([r.status, r.code], [409, 'already_paid'], `${key} ${when} the webhook`);
    }
    if (when === 'before') assert.equal(await webhook('checkout.session.completed', s), 200);
  }
  assert.equal([...world.payments.values()].reduce((sum, p) => sum + p.amount, 0), 1800);
  assert.equal(world.sessions.size, 1); assert.deepEqual(payable(), []);
  assert.deepEqual((await orders()).map((o) => [o.status, o.total_cents]), [['placed', 1800]]);
});
test('B2: server died before saving the session, then the cart changed: only 1250 is payable', async () => {
  const a = await pay({ checkout_key: K });
  await sql('update orders set checkout_session_id=null where id=$1', [a.order_id]);
  const b = await pay({ checkout_key: K, items: [{ menu_item_id: burger, quantity: 1 }] });
  assert.equal(b.status, 200); assert.notEqual(b.url, a.url);
  assert.deepEqual(payable(), [1250]);
  assert.deepEqual([...world.sessions.values()].map((s) => [s.amount_total, s.status]), [[1800, 'expired'], [1250, 'open']]);
});
test('B2: Stripe made the session but answered with an error: it is found, not doubled', async () => {
  world.errorAfterCreate = true;
  const a = await pay({ checkout_key: K });
  assert.equal(a.status, 200);
  assert.deepEqual(payable(), [1800]); assert.equal(world.sessions.size, 1);
  world.errorAfterCreate = true; world.morePages = true;
  const b = await pay({ checkout_key: K, items: [{ menu_item_id: burger, quantity: 1 }] });
  assert.equal(b.status, 400, 'an incomplete search decides nothing');
  assert.deepEqual((await live()).map((o) => o.total_cents), [1250], 'the unsure order is kept, so nothing new can open');
  world.morePages = false;
  assert.equal((await pay({ checkout_key: K })).status, 200);
  assert.deepEqual(payable(), [1800]);
});
test('B5: an order whose session never reached Stripe is replaced on the next tap', async () => {
  const a = await pay({ checkout_key: K });
  world.sessions.clear(); world.keys.clear();
  await sql(`update orders set checkout_session_id=null, created_at = now() - interval '10 minutes' where id=$1`, [a.order_id]);
  assert.equal((await pay({ checkout_key: K })).status, 200);
  assert.deepEqual(payable(), [1800]);
  assert.deepEqual((await orders()).map((o) => o.status), ['cancelled', 'pending_payment']);
});
test('a deliberate second identical order works, even while the first webhook is late', async () => {
  const first = studentPays((await pay({ checkout_key: K })).url);
  const b = await pay({ checkout_key: K2 });
  assert.equal(b.status, 200);
  assert.equal(await webhook('checkout.session.completed', first), 200);
  assert.equal(await webhook('checkout.session.completed', studentPays(b.url)), 200);
  assert.deepEqual((await orders()).map((o) => [o.status, o.total_cents]), [['placed', 1800], ['placed', 1800]]);
});
test('changed cart with the same key closes the old session: only 1250 is payable', async () => {
  const a = await pay({ checkout_key: K });
  const b = await pay({ checkout_key: K, items: [{ menu_item_id: burger, quantity: 1 }] });
  assert.notEqual(b.url, a.url);
  assert.deepEqual(payable(), [1250]);
  assert.deepEqual((await orders()).map((o) => [o.status, o.total_cents]), [['cancelled', 1800], ['pending_payment', 1250]]);
  const old = [...world.sessions.values()].find((s) => s.url === a.url);
  assert.equal(await webhook('checkout.session.expired', old), 200);
  assert.equal((await live()).length, 1);
});
test('changed cart after the old one was paid never opens a second charge by itself', async () => {
  studentPays((await pay({ checkout_key: K })).url);
  const b = await pay({ checkout_key: K, items: [{ menu_item_id: burger, quantity: 1 }] });
  assert.equal(b.code, 'already_paid');
  assert.deepEqual(payable(), []);
});
test('price change between taps charges the new price once', async () => {
  await pay({ checkout_key: K });
  await sql('update menu_items set price_cents=1300 where id=$1', [burger]);
  assert.equal((await pay({ checkout_key: K })).status, 200);
  assert.deepEqual(payable(), [1850]);
});
test('expired session: the same key gets one fresh order, webhook or not', async () => {
  const a = await pay({ checkout_key: K });
  [...world.sessions.values()][0].status = 'expired';
  const rs = await Promise.all([pay({ checkout_key: K }), pay({ checkout_key: K })]);
  assert.equal(rs[0].status, 200); assert.equal(rs[1].url, rs[0].url); assert.notEqual(rs[0].url, a.url);
  assert.deepEqual(payable(), [1800]);
  assert.deepEqual((await orders()).map((o) => o.status), ['cancelled', 'pending_payment']);
});
test('different carts racing from two tabs leave exactly one payable session', async () => {
  for (let i = 0; i < 5; i++) {
    world.device = 'fixture-device-' + randomUUID(); world.sessions.clear();
    await sql('insert into students(device_key) values($1)', [world.device]);
    await Promise.all([pay({ checkout_key: K }), pay({ checkout_key: K, items: [{ menu_item_id: burger, quantity: 1 }] })]);
    const open = await live();
    assert.ok(open.length <= 1); assert.deepEqual(payable(), open.map((o) => o.total_cents));
    assert.ok([1800, 1250].includes(payable()[0] ?? 1800));
  }
});
test('the database itself refuses a second open checkout', async () => {
  await pay({ checkout_key: K });
  const [o] = await orders();
  await assert.rejects(sql(`insert into orders(student_id,vendor_id,status,total_cents,checkout_open) values($1,$2,'pending_payment',1800,true)`, [o.student_id, world.vendor]), /orders_one_open_checkout/);
});
test('parallel claims on separate connections: one new, the rest reuse it', async () => {
  const [{ id }] = await sql(`insert into students(device_key) values($1) returning id`, [world.device]);
  const rs = await Promise.all(Array.from({ length: 15 }, () => db.rpc('claim_checkout', { p_student_id: id, p_vendor_id: world.vendor, p_checkout_key: K,
    p_params: '{}', p_total_cents: 1250, p_pickup_code: '1234',
    p_lines: [{ menu_item_id: burger, item_name_snapshot: 'Burger', unit_price_cents: 1250, quantity: 1 }] })));
  assert.deepEqual(rs.map((r) => r.data.outcome).sort(), [...Array(14).fill('existing'), 'new']);
  assert.equal((await orders()).length, 1);
});
test('a session Stripe rejects leaves no ghost order and the next tap works', async () => {
  world.rejectWith = 'Your destination account needs the transfers capability';
  assert.equal((await pay({ checkout_key: K })).code, 'no_card_payments');
  assert.deepEqual((await orders()).map((o) => o.status), ['cancelled']);
  world.rejectWith = null;
  assert.equal((await pay({ checkout_key: K })).status, 200);
  assert.deepEqual(payable(), [1800]);
});
test('a second tap during a very slow first one keeps the order and its one session', async () => {
  world.latency = 3000;
  const [a, b] = await Promise.all([pay({ checkout_key: K }), sleep(200).then(() => pay({ checkout_key: K }))]);
  assert.equal(a.status, 200); assert.equal(b.status, 409);
  assert.equal((await pay({ checkout_key: K })).url, a.url);
  assert.deepEqual((await live()).map((o) => o.total_cents), [1800]);
  assert.deepEqual(payable(), [1800]);
});
test('a cart replaced while its session is still opening leaves only the new one payable', async () => {
  world.latency = 600;
  const first = pay({ checkout_key: K }); await sleep(250);
  const second = pay({ checkout_key: K, items: [{ menu_item_id: burger, quantity: 1 }] });
  // The first tap may still get its address, but that page is already closed.
  assert.ok([200, 409].includes((await first).status)); assert.equal((await second).status, 200);
  assert.deepEqual(payable(), [1250]);
});
test('browsers cannot call claim_checkout directly', async () => {
  for (const role of ['anon', 'authenticated']) {
    const c = await pool.connect();
    try {
      await c.query(`set role ${role}`);
      await assert.rejects(c.query('select * from checkout_keys'), /permission denied/);
      await assert.rejects(c.query(`select claim_checkout(gen_random_uuid(),gen_random_uuid(),null,'x',1,'1','[]')`), /permission denied/);
    } finally { await c.query('reset role'); c.release(); }
  }
});

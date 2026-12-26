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
// Stops claim_checkout inside PostgreSQL between any two of its statements, by adding a
// pause to a copy of the installed function. The pause is a lock this test holds, and the
// test moves on only when PostgreSQL reports who is waiting. No timing is involved.
const GAP = 7001;
async function claimWithGaps(run) {
  const [{ def }] = await sql(`select pg_get_functiondef('public.claim_checkout'::regproc) def`);
  const start = def.indexOf('\nbegin\n') + 7; let gaps = 0;
  const body = def.slice(start).replace(/;\n(?=(?:\s*--[^\n]*\n|\s*\n)*\s*(?:select|insert|if|return|perform)\b)/g,
    () => `;\n  if public.test_pause(${++gaps}, p_student_id) then null; end if;\n`);
  await sql(`create table test_pause_at(gap integer, student_id uuid);
    create function test_pause(n integer, s uuid) returns boolean language plpgsql as $$ begin
      if exists(select 1 from public.test_pause_at p where p.gap = n and p.student_id = s) then perform pg_advisory_xact_lock_shared(${GAP}); end if;
      return true; end $$`);
  try { await sql(def.slice(0, start) + body); await run(gaps); }
  finally { await sql(def); await sql('drop function test_pause(integer, uuid); drop table test_pause_at'); }
}
const until = async (check) => { for (let i = 0; i < 500; i++) { if (await check()) return; await sleep(5); } throw new Error('the expected state never came'); };
// K2 taps again. Another connection runs `event` while the tap is stopped at `gap`: either
// in full right there, or already begun before the tap and committed there.
async function tapDuring(gap, begun, student, event) {
  const holder = await pool.connect(), other = await pool.connect();
  try {
    await sql('truncate test_pause_at'); await sql('insert into test_pause_at values($1,$2)', [gap, student]);
    await holder.query('select pg_advisory_lock($1)', [GAP]);
    const [{ pid }] = (await other.query('select pg_backend_pid() pid')).rows;
    const paused = async () => (await sql(`select 1 from pg_locks where locktype='advisory' and objid=$1 and not granted`, [GAP])).length > 0;
    if (begun) { await other.query('begin'); await event(other); }
    let tapped = false, ran = false, reached = false;
    const tap = pay({ checkout_key: K2 }).finally(() => { tapped = true; });
    await until(async () => tapped || (reached = await paused()) || (begun && (await sql('select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))', [pid])).length));
    const done = (begun ? other.query('commit') : event(other)).finally(() => { ran = true; });
    await until(async () => ran || (await sql('select cardinality(pg_blocking_pids($1)) n', [pid]))[0].n > 0);
    await holder.query('select pg_advisory_unlock($1)', [GAP]);
    await done;
    return { ...(await tap), reached };
  } finally { await holder.query('select pg_advisory_unlock_all()'); holder.release(); other.release(); }
}
test('payment, expiry or cancellation landing between any two steps of a retry never makes a second charge', async () => {
  await claimWithGaps(async (gaps) => {
    const reached = new Set();
    for (const what of ['paid', 'cancelled', 'expired']) for (const begun of [false, true]) for (let gap = 1; gap <= gaps; gap++) {
      const at = `${what}, ${begun ? 'begun before' : 'run at'} gap ${gap} of ${gaps}`;
      world.device = 'fixture-device-' + randomUUID(); world.sessions.clear(); world.payments.clear();
      const a = await pay({ checkout_key: K }); assert.equal((await pay({ checkout_key: K2 })).url, a.url);
      const [{ student_id }] = await orders();
      const s = what === 'expired' ? Object.assign([...world.sessions.values()][0], { status: 'expired' }) : studentPays(a.url);
      if (what === 'cancelled') assert.equal(await webhook('checkout.session.completed', s), 200);
      const event = (c) => what === 'cancelled' ? c.query('select claim_order_cancellation($1,null,$2)', [a.order_id, student_id])
        : c.query('select apply_checkout_event($1,$2,$3,$4,$5,1800,$6,$7)', ['evt_' + randomUUID(),
          'checkout.session.' + (what === 'paid' ? 'completed' : 'expired'), a.order_id, s.id, s.payment_intent ?? null, 'usd', s.payment_status]);
      const r = await tapDuring(gap, begun, student_id, event);
      if (r.reached && !begun && what === 'paid') reached.add(gap);
      const rows = (await orders()).map((o) => [o.status, o.total_cents]);
      if (what === 'expired') {
        assert.equal(r.status, 200, at); assert.deepEqual(payable(), [1800], at);
        assert.deepEqual(rows, [['cancelled', 1800], ['pending_payment', 1800]], at);
      } else {
        assert.deepEqual([r.status, r.code], [409, 'already_paid'], at);
        assert.deepEqual([world.sessions.size, payable(), [...world.payments.values()].map((p) => p.amount)], [1, [], [1800]], at);
        assert.deepEqual(rows, [[what === 'paid' ? 'placed' : 'cancelled', 1800]], at);
        assert.equal((await pay({ checkout_key: K2 })).code, 'already_paid', at);
      }
    }
    assert.ok(reached.has(1) && reached.has(2), 'the tap really was stopped mid-claim');
  });
});
test('a slow request cannot move a key away from the order that was paid with it', async () => {
  const small = [{ menu_item_id: burger, quantity: 1 }];
  await pay({ checkout_key: K });
  // While K2's first tap is between seeing the open page and handing it over: the other tab
  // changes its cart, then K2 taps again and pays 1800.
  world.afterGet = async () => {
    assert.equal((await pay({ checkout_key: K, items: small })).status, 200);
    const s = studentPays((await pay({ checkout_key: K2 })).url);
    assert.equal(await webhook('checkout.session.completed', s), 200);
  };
  for (let i = 0; i < 2; i++) assert.equal((await pay({ checkout_key: K2 })).code, 'already_paid');
  assert.deepEqual([...world.payments.values()].map((p) => p.amount), [1800]); assert.deepEqual(payable(), []);
});
test('not even the edge function can write checkout keys except through the locked functions', async () => {
  await pay({ checkout_key: K });
  const { error } = await db.from('checkout_keys').update({ checkout_key: 'moved' }).eq('checkout_key', K);
  assert.match(error?.message ?? 'allowed', /permission denied/);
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
      await assert.rejects(c.query(`select tie_checkout_key(gen_random_uuid(),'x')`), /permission denied/);
      await assert.rejects(c.query(`select claim_checkout(gen_random_uuid(),gen_random_uuid(),null,'x',1,'1','[]')`), /permission denied/);
    } finally { await c.query('reset role'); c.release(); }
  }
});

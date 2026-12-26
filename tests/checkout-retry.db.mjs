// Runs the real stripe function against a real, disposable PostgreSQL that already
// has tests/db-bootstrap.sql and every migration applied. Stripe is simulated.
// Needs PG* variables and the "pg" package. Never point this at Supabase.
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID, webcrypto, createHmac } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import pg from 'pg';

if (!['localhost', '127.0.0.1'].includes(process.env.PGHOST)) throw new Error('Disposable local database only');
pg.types.setTypeParser(1184, (v) => new Date(v).toISOString());
const pool = new pg.Pool({ max: 20 });
after(() => pool.end());
const sql = async (text, args = []) => (await pool.query(text, args)).rows;

// The few supabase-js calls the function makes, sent to PostgreSQL as service_role.
async function asService(text, args) {
  const c = await pool.connect();
  try { await c.query('set role service_role'); return { data: (await c.query(text, args)).rows, error: null }; }
  catch (e) { return { data: null, error: { message: e.message, code: e.code } }; }
  finally { await c.query('reset role'); c.release(); }
}
const db = {
  auth: {},
  async rpc(name, args) {
    const keys = Object.keys(args);
    const vals = keys.map((k) => args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]);
    const r = await asService(`select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')}) r`, vals);
    return { data: r.data?.[0]?.r ?? null, error: r.error };
  },
  from(table) {
    let kind = 'select', row = {}, conflict = null, single = false; const where = [], args = [];
    const p = (v) => `$${args.push(v)}`;
    const run = () => {
      const cols = Object.keys(row);
      let text;
      if (kind === 'insert' || kind === 'upsert') {
        text = `insert into public.${table}(${cols}) values(${cols.map((c) => p(row[c]))})`
          + (kind === 'upsert' ? ` on conflict(${conflict}) do update set ${cols.map((c) => `${c}=excluded.${c}`)}` : '') + ' returning *';
      } else {
        const set = cols.map((c) => `${c}=${p(row[c])}`);
        const w = where.map(([c, op, v]) => op === 'null' ? `${c} is null` : op === 'in' ? `${c}::text = any(${p(v)})` : `${c}=${p(v)}`);
        text = (kind === 'update' ? `update public.${table} set ${set}` : `select * from public.${table}`)
          + (w.length ? ' where ' + w.join(' and ') : '') + (kind === 'update' ? ' returning *' : '');
      }
      return asService(text, args).then((r) => single && r.data ? { ...r, data: r.data[0] ?? null } : r);
    };
    const q = {
      select: () => q, insert: (r) => (kind = 'insert', row = r, q), update: (r) => (kind = 'update', row = r, q),
      upsert: (r, o) => (kind = 'upsert', row = r, conflict = o.onConflict, q),
      eq: (c, v) => (where.push([c, '=', v]), q), in: (c, v) => (where.push([c, 'in', v]), q), is: (c) => (where.push([c, 'null']), q),
      maybeSingle: () => (single = true, q), single: () => (single = true, q), then: (a, b) => run().then(a, b),
    };
    return q;
  },
};

// Stripe v1 behavior that matters here: a key replays the first result, the same key
// with other parameters is refused, and a key still in progress answers 409.
let sessions, keys, latency, failNext, rejectWith;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reply = (body, status = 200) => Response.json(body, { status });
async function fakeStripe(url, opts) {
  const path = new URL(url).pathname.replace('/v1/', ''), body = String(opts.body ?? '');
  const [, , id, verb] = path.split('/');
  if (id) {
    const s = sessions.get(id);
    if (verb === 'expire') {
      if (s.status !== 'open') return reply({ error: { message: 'Only open sessions can be expired' } }, 400);
      s.status = 'expired';
    }
    return reply(s);
  }
  assert.equal(path, 'checkout/sessions');
  const key = opts.headers['Idempotency-Key'], known = key && keys.get(key);
  if (known) {
    if (known.body !== body) return reply({ error: { message: 'Keys can only be used with the same parameters' } }, 400);
    if (!known.done) return reply({ error: { message: 'in use', code: 'idempotency_key_in_use' } }, 409);
    return reply(known.session);
  }
  if (rejectWith) return reply({ error: { message: rejectWith } }, 400);
  const entry = { body, done: false }; if (key) keys.set(key, entry);
  await sleep(latency);
  const f = new URLSearchParams(body); let amount = 0;
  for (let i = 0; f.has(`line_items[${i}][quantity]`); i++) amount += f.get(`line_items[${i}][quantity]`) * f.get(`line_items[${i}][price_data][unit_amount]`);
  const s = { id: 'cs_' + randomUUID(), status: 'open', payment_status: 'unpaid', currency: 'usd', amount_total: amount,
    fee: Number(f.get('payment_intent_data[application_fee_amount]')), metadata: { order_id: f.get('metadata[order_id]') } };
  s.url = 'https://checkout.example/' + s.id;
  sessions.set(s.id, s); entry.session = s; entry.done = true;
  if (failNext) { failNext = false; throw new TypeError('connection reset after Stripe did the work'); }
  return reply(s);
}

let handler;
const source = readFileSync(new URL('../supabase/functions/stripe/index.ts', import.meta.url), 'utf8');
vm.runInContext(stripTypeScriptTypes(source.replace(/^import .*;\r?\n/m, '')), vm.createContext({
  createClient: () => db, fetch: fakeStripe, crypto: webcrypto, console: { log() {}, error() {} }, setTimeout,
  Request, Response, URL, URLSearchParams, TextEncoder, AbortSignal,
  Deno: { env: { get: (n) => ({ STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture' })[n] }, serve: (f) => { handler = f; } },
}));

let vendor, burger, soda, device;
beforeEach(async () => {
  sessions = new Map(); keys = new Map(); latency = 40; failNext = false; rejectWith = null; device = 'fixture-device-' + randomUUID();
  [{ id: vendor }] = await sql(`insert into vendors(name,status,is_open,payout_account_id) values('Fixture truck','approved',true,'acct_fixture') returning id`);
  const item = async (n, c) => (await sql('insert into menu_items(vendor_id,name,price_cents) values($1,$2,$3) returning id', [vendor, n, c]))[0].id;
  burger = await item('Burger', 1250); soda = await item('Soda', 275);
});
const cart = () => [{ menu_item_id: burger, quantity: 1 }, { menu_item_id: soda, quantity: 2 }]; // 1250 + 2 x 275 = 1800
async function pay(extra = {}) {
  const r = await handler(new Request('https://example.test/stripe', { method: 'POST', body: JSON.stringify({
    action: 'create_checkout', device_key: device, student_name: 'Fixture', vendor_id: vendor, items: cart(), ...extra }) }));
  return { status: r.status, ...(await r.json()) };
}
async function webhook(type, s) {
  const payload = JSON.stringify({ id: 'evt_' + randomUUID(), type, data: { object: s } }), t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', 'whsec_fixture').update(`${t}.${payload}`).digest('hex');
  return (await handler(new Request('https://example.test/stripe/webhook', { method: 'POST', body: payload, headers: { 'stripe-signature': `t=${t},v1=${v1}` } }))).status;
}
function studentPays(url) {
  const s = [...sessions.values()].find((x) => x.url === url);
  assert.equal(s.status, 'open', 'student can only pay an open session');
  return Object.assign(s, { status: 'complete', payment_status: 'paid', payment_intent: 'pi_' + randomUUID() });
}
const orders = () => sql(`select o.* from orders o join students s on s.id=o.student_id where s.device_key=$1 order by o.created_at`, [device]);
const live = async () => (await orders()).filter((o) => o.status !== 'cancelled');
const payable = () => [...sessions.values()].filter((s) => s.status === 'open').map((s) => s.amount_total);
const K = 'fixture-checkout-key-1', K2 = 'fixture-checkout-key-2';

test('double tap: ten requests at once make one order and one 1800 cent session', async () => {
  const rs = await Promise.all(Array.from({ length: 10 }, () => pay({ checkout_key: K })));
  assert.deepEqual(rs.map((r) => r.status), Array(10).fill(200));
  assert.equal(new Set(rs.map((r) => r.url)).size, 1);
  const [o, ...rest] = await orders();
  assert.equal(rest.length, 0);
  assert.equal(o.total_cents, 1800);
  assert.deepEqual(payable(), [1800]);
  assert.equal([...sessions.values()][0].fee, 126);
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
  failNext = true;
  const r = await pay({ checkout_key: K });
  assert.equal(r.status, 200);
  assert.equal(sessions.size, 1);
  assert.deepEqual(payable(), [1800]);
});
test('server died before saving the session: a retry recovers the same one', async () => {
  const a = await pay({ checkout_key: K });
  await sql('update orders set checkout_session_id=null where id=$1', [a.order_id]);
  assert.equal((await pay({ checkout_key: K })).url, a.url);
  assert.equal(sessions.size, 1);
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
  const old = [...sessions.values()].find((s) => s.url === a.url);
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
  [...sessions.values()][0].status = 'expired';
  const rs = await Promise.all([pay({ checkout_key: K }), pay({ checkout_key: K })]);
  assert.equal(rs[0].status, 200); assert.equal(rs[1].url, rs[0].url); assert.notEqual(rs[0].url, a.url);
  assert.deepEqual(payable(), [1800]);
  assert.deepEqual((await orders()).map((o) => o.status), ['cancelled', 'pending_payment']);
});
test('different carts racing from two tabs leave exactly one payable session', async () => {
  for (let i = 0; i < 5; i++) {
    device = 'fixture-device-' + randomUUID(); sessions.clear();
    await sql('insert into students(device_key) values($1)', [device]);
    await Promise.all([pay({ checkout_key: K }), pay({ checkout_key: K, items: [{ menu_item_id: burger, quantity: 1 }] })]);
    const open = await live();
    assert.ok(open.length <= 1); assert.deepEqual(payable(), open.map((o) => o.total_cents));
    assert.ok([1800, 1250].includes(payable()[0] ?? 1800));
  }
});
test('the database itself refuses a second open checkout', async () => {
  await pay({ checkout_key: K });
  const [o] = await orders();
  await assert.rejects(sql(`insert into orders(student_id,vendor_id,status,total_cents,checkout_open) values($1,$2,'pending_payment',1800,true)`, [o.student_id, vendor]), /orders_one_open_checkout/);
});
test('parallel claims on separate connections: one new, the rest reuse it', async () => {
  const [{ id }] = await sql(`insert into students(device_key) values($1) returning id`, [device]);
  const rs = await Promise.all(Array.from({ length: 15 }, () => db.rpc('claim_checkout', { p_student_id: id, p_vendor_id: vendor, p_checkout_key: K,
    p_fingerprint: createHash('sha256').update('x').digest('hex'), p_total_cents: 1250, p_pickup_code: '1234',
    p_lines: [{ menu_item_id: burger, item_name_snapshot: 'Burger', unit_price_cents: 1250, quantity: 1 }] })));
  assert.deepEqual(rs.map((r) => r.data.outcome).sort(), [...Array(14).fill('existing'), 'new']);
  assert.equal((await orders()).length, 1);
});
test('a session Stripe rejects leaves no ghost order and the next tap works', async () => {
  rejectWith = 'Your destination account needs the transfers capability';
  assert.equal((await pay({ checkout_key: K })).code, 'no_card_payments');
  assert.deepEqual((await orders()).map((o) => o.status), ['cancelled']);
  rejectWith = null;
  assert.equal((await pay({ checkout_key: K })).status, 200);
  assert.deepEqual(payable(), [1800]);
});
test('a second tap during a very slow first one keeps the order and its one session', async () => {
  latency = 3000;
  const [a, b] = await Promise.all([pay({ checkout_key: K }), sleep(200).then(() => pay({ checkout_key: K }))]);
  assert.equal(a.status, 200); assert.equal(b.status, 409);
  assert.equal((await pay({ checkout_key: K })).url, a.url);
  assert.deepEqual((await live()).map((o) => o.total_cents), [1800]);
  assert.deepEqual(payable(), [1800]);
});
test('a cart replaced while its session is still opening is never sent to payment', async () => {
  latency = 600;
  const first = pay({ checkout_key: K }); await sleep(250);
  const second = pay({ checkout_key: K, items: [{ menu_item_id: burger, quantity: 1 }] });
  assert.equal((await first).status, 409); assert.equal((await second).status, 200);
  assert.deepEqual(payable(), [1250]);
});
test('browsers cannot call claim_checkout directly', async () => {
  for (const role of ['anon', 'authenticated']) {
    const c = await pool.connect();
    try {
      await c.query(`set role ${role}`);
      await assert.rejects(c.query(`select claim_checkout(gen_random_uuid(),gen_random_uuid(),null,'x',1,'1','[]')`), /permission denied/);
    } finally { await c.query('reset role'); c.release(); }
  }
});

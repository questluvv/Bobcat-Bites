// Runs the real stripe function against a real, disposable PostgreSQL that already has
// tests/db-bootstrap.sql and every migration applied. Stripe is simulated, with a money
// ledger. Needs PG* variables and the "pg" package. Never point this at Supabase.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID, webcrypto, createHmac } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import pg from 'pg';

if (!['localhost', '127.0.0.1'].includes(process.env.PGHOST)) throw new Error('Disposable local database only');
pg.types.setTypeParser(1184, (v) => new Date(v).toISOString());
export const pool = new pg.Pool({ max: 20 });
export const sql = async (text, args = []) => (await pool.query(text, args)).rows;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The few supabase-js calls the function makes, sent to PostgreSQL as service_role.
async function asService(text, args) {
  const c = await pool.connect();
  try { await c.query('set role service_role'); return { data: (await c.query(text, args)).rows, error: null }; }
  catch (e) { return { data: null, error: { message: e.message, code: e.code } }; }
  finally { await c.query('reset role'); c.release(); }
}
export const world = {};
export const db = {
  auth: { getUser: async () => ({ data: { user: world.user ? { id: world.user } : null } }) },
  async rpc(name, args) {
    if (world.failRpc === name) { world.failRpc = null; return { data: null, error: { message: 'simulated outage' } }; }
    const keys = Object.keys(args);
    const vals = keys.map((k) => args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]);
    const r = await asService(`select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')}) r`, vals);
    return { data: r.data?.[0]?.r ?? null, error: r.error };
  },
  from(table) {
    let kind = 'select', row = {}, conflict = null, single = false, counted = false, limit = ''; const sort = []; const where = [], args = [];
    const p = (v) => `$${args.push(v)}`;
    const run = () => {
      const rows = [row].flat(), cols = Object.keys(rows[0]);
      let text;
      if (kind === 'insert' || kind === 'upsert') {
        text = `insert into public.${table}(${cols}) values ${rows.map((r) => `(${cols.map((c) => p(r[c]))})`)}`
          + (kind === 'upsert' ? ` on conflict(${conflict}) do update set ${cols.map((c) => `${c}=excluded.${c}`)}` : '') + ' returning *';
      } else {
        const set = cols.map((c) => `${c}=${p(row[c])}`);
        const w = where.map(([c, op, v]) => op === 'null' ? `${c} is null` : op === 'in' ? `${c}::text = any(${p(v)})` : `${c}${op}${p(v)}`);
        text = (kind === 'update' ? `update public.${table} set ${set}` : `select * from public.${table}`)
          + (w.length ? ' where ' + w.join(' and ') : '') + (kind === 'update' ? ' returning *' : (sort.length ? ' order by ' + sort : '') + limit);
      }
      // As with PostgREST, count covers every matching row, not only the page returned.
      if (counted) text = text.replace('select *', 'select *, count(*) over ()::int as total');
      return asService(text, args).then((r) => counted && r.data ? { ...r, count: r.data[0]?.total ?? 0 } : single && r.data ? { ...r, data: r.data[0] ?? null } : r);
    };
    const add = (c, op) => (col, v) => (where.push([col, op, v]), q);
    const q = {
      select: (_, o) => (counted = o?.count === 'exact', q), insert: (r) => (kind = 'insert', row = r, q), update: (r) => (kind = 'update', row = r, q),
      upsert: (r, o) => (kind = 'upsert', row = r, conflict = o.onConflict, q),
      eq: add(0, '='), neq: add(0, '<>'), lt: add(0, '<'), in: add(0, 'in'), is: add(0, 'null'),
      order: (c, o) => (sort.push(c + (o?.ascending === false ? ' desc' : '')), q), limit: (n) => (limit = ` limit ${n}`, q),
      maybeSingle: () => (single = true, q), single: () => (single = true, q), then: (a, b) => run().then(a, b),
    };
    return q;
  },
};

// Stripe v1 behavior that matters here: a key replays the first result, the same key with
// other parameters is refused, and a key still in progress answers 409. A destination charge
// moves the whole amount to the truck and takes the application fee back.
const reply = (body, status = 200) => Response.json(body, { status });
const refused = (message, code, status = 400) => reply({ error: { message, code } }, status);
const live = (r) => !['failed', 'canceled'].includes(r.status);
function makeRefund(pay, { amount, reverse_transfer, refund_application_fee, metadata = {} }) {
  const left = pay.amount - pay.refunds.filter(live).reduce((s, r) => s + r.amount, 0);
  if (!left) return refused('Charge has already been refunded.', 'charge_already_refunded');
  amount ??= left;
  if (amount > left) return refused('Refund amount is greater than unrefunded amount on charge');
  const r = { id: 're_' + randomUUID(), status: world.refundStatus, amount, currency: 'usd', payment_intent: pay.id, metadata };
  pay.refunds.unshift(r);
  const share = (n) => Math.round(n * amount / pay.amount);
  if (reverse_transfer) pay.reversed += share(pay.amount);
  if (refund_application_fee) pay.feeRefunded += share(pay.fee);
  return r;
}
async function fakeFetch(url, opts = {}) {
  const u = new URL(url), body = String(opts.body ?? ''), method = opts.method ?? 'GET';
  if (u.pathname.endsWith('/notify')) { world.messages.push(JSON.parse(body)); return reply({}, world.notifyDown ? 403 : 200); }
  const path = u.pathname.replace('/v1/', '');
  world.requests.push({ method, path, body, key: opts.headers?.['Idempotency-Key'] });
  if (world.offline?.(method, path)) throw new TypeError('connection refused');
  if (method === 'GET') {
    if (path === 'refunds') {
      const data = structuredClone(world.payments.get(u.searchParams.get('payment_intent'))?.refunds ?? []);
      await world.afterList?.();
      return reply({ data });
    }
    if (path === 'checkout/sessions') {
      await world.beforeReply?.(); world.beforeReply = null;
      const from = Number(u.searchParams.get('created[gte]')), to = Number(u.searchParams.get('created[lte]'));
      return reply({ data: [...world.sessions.values()].filter((s) => s.created >= from && s.created <= to), has_more: !!world.morePages });
    }
    if (path.startsWith('refunds/')) return reply([...world.payments.values()].flatMap((p) => p.refunds).find((r) => r.id === path.split('/')[1]));
    if (path.startsWith('payment_intents/')) {
      const p = world.payments.get(path.split('/')[1]);
      return reply({ id: p.id, latest_charge: { transfer: { amount: p.amount, amount_reversed: p.reversed },
        application_fee_amount: p.fee, application_fee: { amount: p.fee, amount_refunded: p.feeRefunded } } });
    }
  }
  const [, , id, verb] = path.split('/');
  if (path.startsWith('checkout/sessions/')) {
    const s = world.sessions.get(id);
    if (verb === 'expire') {
      if (s.status !== 'open') return refused('Only open sessions can be expired');
      s.status = 'expired';
      return reply(s);
    }
    const seen = reply(s), after = world.afterGet; // What the function saw, however much later it acts on it.
    world.afterGet = null; await after?.();
    return seen;
  }
  const key = opts.headers['Idempotency-Key'], known = key && world.keys.get(key);
  if (known) {
    if (known.body !== body) return refused('Keys can only be used with the same parameters', 'idempotency_error');
    if (!known.done) return refused('in use', 'idempotency_key_in_use', 409);
    return known.result instanceof Response ? known.result.clone() : reply(known.result);
  }
  if (world.rejectWith) return refused(world.rejectWith);
  const entry = { body, done: false }; if (key) world.keys.set(key, entry);
  await sleep(world.latency);
  const f = new URLSearchParams(body);
  if (path === 'refunds') {
    entry.result = makeRefund(world.payments.get(f.get('payment_intent')), {
      amount: f.has('amount') ? Number(f.get('amount')) : undefined, reverse_transfer: f.get('reverse_transfer') === 'true',
      refund_application_fee: f.get('refund_application_fee') === 'true', metadata: { order_id: f.get('metadata[order_id]') } });
  } else {
    assert.equal(path, 'checkout/sessions');
    let amount = 0;
    for (let i = 0; f.has(`line_items[${i}][quantity]`); i++) amount += f.get(`line_items[${i}][quantity]`) * f.get(`line_items[${i}][price_data][unit_amount]`);
    const created = Math.floor(Date.now() / 1000);
    if (Number(f.get('expires_at')) < created + 1800 - 5) { world.keys.delete(key); return refused('expires_at must be at least 30 minutes from now'); }
    const s = { id: 'cs_' + randomUUID(), created: Math.floor(Date.now() / 1000), status: 'open', payment_status: 'unpaid', currency: 'usd', amount_total: amount,
      fee: Number(f.get('payment_intent_data[application_fee_amount]')), metadata: { order_id: f.get('metadata[order_id]') } };
    s.url = 'https://checkout.example/' + s.id;
    world.sessions.set(s.id, s); entry.result = s;
    if (world.errorAfterCreate) { world.errorAfterCreate = false; entry.result = refused('An unknown error occurred', 'api_error', 500); }
  }
  entry.done = true;
  if (world.failNext) { world.failNext = false; throw new TypeError('connection reset after Stripe did the work'); }
  return entry.result instanceof Response ? entry.result.clone() : reply(entry.result);
}

const env = { STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture', NOTIFY_SECRET: '__NOTIFY_SECRET__', SUPABASE_URL: 'https://fixture.test', ADMIN_PIN: 'fixture-pin' };
function load(name) {
  let handler;
  const source = readFileSync(new URL(`../supabase/functions/${name}/index.ts`, import.meta.url), 'utf8');
  vm.runInContext(stripTypeScriptTypes(source.replace(/^import .*;\r?\n/m, '')), vm.createContext({
    createClient: () => db, fetch: fakeFetch, crypto: webcrypto, console: { log() {}, error: (...a) => world.logs.push(a.join(' ')) }, setTimeout,
    Request, Response, URL, URLSearchParams, TextEncoder, AbortSignal,
    Deno: { env: { get: (n) => env[n] }, serve: (f) => { handler = f; } },
  }));
  return handler;
}
const handler = load('stripe'), api = load('api');
export const adminList = async () =>
  (await api(new Request('https://example.test/api', { method: 'POST', body: JSON.stringify({ action: 'admin_list', pin: 'fixture-pin' }) }))).json();

export async function reset() {
  Object.assign(world, { sessions: new Map(), payments: new Map(), keys: new Map(), requests: [], messages: [], logs: [], latency: 40,
    failNext: false, failRpc: null, rejectWith: null, offline: null, notifyDown: false, morePages: false, afterGet: null, errorAfterCreate: false, beforeReply: null, afterList: null, refundStatus: 'succeeded', device: 'fixture-device-' + randomUUID() });
  [{ id: world.user }] = await sql('insert into auth.users(id) values(gen_random_uuid()) returning id');
  [{ id: world.vendor }] = await sql(`insert into vendors(name,status,is_open,payout_account_id,owner_user_id) values('Fixture truck','approved',true,'acct_fixture',$1) returning id`, [world.user]);
}
export const addItem = async (name, cents) =>
  (await sql('insert into menu_items(vendor_id,name,price_cents) values($1,$2,$3) returning id', [world.vendor, name, cents]))[0].id;
export async function call(body, headers = {}) {
  const r = await handler(new Request('https://example.test/stripe', { method: 'POST', headers, body: JSON.stringify(body) }));
  return { status: r.status, ...(await r.json()) };
}
export const checkout = (items, extra = {}) =>
  call({ action: 'create_checkout', device_key: world.device, student_name: 'Fixture', vendor_id: world.vendor, items, ...extra });
export async function webhook(type, object, id = 'evt_' + randomUUID()) {
  const payload = JSON.stringify({ id, type, data: { object } }), t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', 'whsec_fixture').update(`${t}.${payload}`).digest('hex');
  return (await handler(new Request('https://example.test/stripe/webhook', { method: 'POST', body: payload, headers: { 'stripe-signature': `t=${t},v1=${v1}` } }))).status;
}
export function studentPays(url) {
  const s = [...world.sessions.values()].find((x) => x.url === url);
  assert.equal(s.status, 'open', 'student can only pay an open session');
  Object.assign(s, { status: 'complete', payment_status: 'paid', payment_intent: 'pi_' + randomUUID() });
  world.payments.set(s.payment_intent, { id: s.payment_intent, amount: s.amount_total, fee: s.fee, refunds: [], reversed: 0, feeRefunded: 0 });
  return s;
}
// A person pressing Refund in the Stripe Dashboard: no order_id is attached.
export const dashboardRefund = (pi, opts) => makeRefund(world.payments.get(pi), opts);
export const orders = () => sql('select o.* from orders o join students s on s.id=o.student_id where s.device_key=$1 order by o.created_at', [world.device]);

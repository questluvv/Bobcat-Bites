import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { createHmac, webcrypto } from 'node:crypto';

const source = readFileSync(new URL('../supabase/functions/stripe/index.ts', import.meta.url), 'utf8');
function harness({ rpcError = null, claim = null, refund = null, outcome = null, respond = null, logs = [], fromResult = {}, fromResults = {} } = {}) {
  const calls = [], fetches = [];
  let handler;
  const db = {
    rpc: async (name, args) => { calls.push({ name, args }); return { error: rpcError, data: name === 'record_order_refund' ? outcome : claim }; },
    from: (table) => {
      calls.push({ table });
      const q = new Proxy({}, { get: (_, key) => key === 'then'
        ? (resolve) => Promise.resolve(resolve(fromResults[table] ?? fromResult))
        : () => q });
      return q;
    },
    auth: { getUser: async () => ({ data: { user: { id: 'vendor-user' } } }) },
  };
  const context = vm.createContext({
    createClient: () => db, Request, Response, URL, URLSearchParams, TextEncoder, AbortSignal, setTimeout,
    crypto: webcrypto, console: { log() {}, error: (...a) => logs.push(a.join(' ')) },
    fetch: async (url, opts) => { fetches.push({ url, opts }); return respond?.(url, opts) ?? Response.json(refund); },
    Deno: { env: { get: (name) => ({ STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture' })[name] ?? 'fixture' }, serve: (fn) => { handler = fn; } },
  });
  vm.runInContext(stripTypeScriptTypes(source.replace(/^import .*;\r?\n/m, ''), { mode: 'strip' }), context);
  const post = (body) => handler(new Request('https://example.test/stripe', { method: 'POST', body: JSON.stringify(body) }));
  const webhook = async (event) => {
    const payload = JSON.stringify(event), timestamp = Math.floor(Date.now() / 1000);
    // Ordinary valid test signature; no live keys or provider calls.
    const signature = createHmac('sha256', 'whsec_fixture').update(`${timestamp}.${payload}`).digest('hex');
    return handler(new Request('https://example.test/stripe/webhook', { method: 'POST', body: payload,
      headers: { 'stripe-signature': `t=${timestamp},v1=${signature}` } }));
  };
  return { post, webhook, handler: (req) => handler(req), calls, fetches };
}
const paidEvent = (type = 'checkout.session.completed', status = 'paid') => ({
  id: 'evt_fixture', type, data: { object: { id: 'cs_fixture', metadata: { order_id: 'order-fixture' },
    payment_intent: 'pi_fixture', payment_status: status, amount_total: 1500, currency: 'usd' } },
});

test('paid webhook forwards binding and totals to atomic database processing', async () => {
  const h = harness();
  assert.equal((await h.webhook(paidEvent())).status, 200);
  assert.equal(h.calls[0].name, 'apply_checkout_event');
  assert.equal(h.calls[0].args.p_session_id, 'cs_fixture');
  assert.equal(h.calls[0].args.p_amount, 1500);
  assert.equal(h.calls[0].args.p_payment_intent, 'pi_fixture');
  assert.equal(h.calls.filter(c => c.table).length, 0);
});
test('database failure returns retryable 500 and never drops the payment reference', async () => {
  const h = harness({ rpcError: { message: 'private database detail' } });
  const response = await h.webhook(paidEvent());
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /private database detail/);
  assert.equal(h.calls.length, 1);
});
test('unpaid completion never reaches the kitchen; async success does', async () => {
  const h = harness();
  assert.equal((await h.webhook(paidEvent('checkout.session.completed', 'unpaid'))).status, 200);
  assert.equal(h.calls.length, 0);
  assert.equal((await h.webhook(paidEvent('checkout.session.async_payment_succeeded'))).status, 200);
  assert.equal(h.calls.length, 1);
});
test('expiration failure is retryable too', async () => {
  const h = harness({ rpcError: { message: 'outage' } });
  assert.equal((await h.webhook(paidEvent('checkout.session.expired', 'unpaid'))).status, 500);
});
test('invalid signature cannot write a payment', async () => {
  const h = harness();
  const response = await h.handler(new Request('https://example.test/stripe/webhook', {
    method: 'POST', body: JSON.stringify(paidEvent()), headers: { 'stripe-signature': 'invalid-fixture' },
  }));
  assert.equal(response.status, 400);
  assert.equal(h.calls.length, 0);
});
for (const quantity of [0, -1, 1.5, '2', null, 21]) {
  test(`checkout rejects invalid quantity ${JSON.stringify(quantity)} before database writes`, async () => {
    const h = harness();
    const response = await h.post({ action: 'create_checkout', device_key: 'fixture-device-key', student_name: 'Fixture', vendor_id: 'vendor-fixture', items: [{ menu_item_id: 'item-fixture', quantity }] });
    assert.equal(response.status, 400);
    assert.equal(h.calls.length, 0);
  });
}
test('duplicate modifiers cannot be charged twice', async () => {
  const h = harness();
  const response = await h.post({ action: 'create_checkout', device_key: 'fixture-device-key', student_name: 'Fixture', vendor_id: 'vendor-fixture', items: [{ menu_item_id: 'item-fixture', quantity: 1, modifier_ids: ['same', 'same'] }] });
  assert.equal(response.status, 400);
  assert.equal(h.calls.length, 0);
});
test('missing menu-choice data fails closed rather than using the base price', async () => {
  const h = harness({ fromResults: {
    vendors: { data: { status: 'approved', is_open: true, payout_account_id: 'acct_fixture' } },
    menu_items: { data: [{ id: 'item-fixture', name: 'Fixture', price_cents: 1500 }] },
    menu_item_variants: { data: null, error: { message: 'choice query failed' } },
    menu_item_modifiers: { data: [] },
  } });
  const response = await h.post({ action: 'create_checkout', device_key: 'fixture-device-key', student_name: 'Fixture', vendor_id: 'vendor-fixture', items: [{ menu_item_id: 'item-fixture', quantity: 1 }] });
  assert.equal(response.status, 400);
  assert.equal(h.fetches.length, 0);
});
test('failed cancellation claim never calls Stripe', async () => {
  const h = harness({ fromResult: { data: { id: 'vendor-fixture' } }, rpcError: { message: 'not eligible' } });
  assert.equal((await h.post({ action: 'cancel_order', order_id: 'other-order' })).status, 409);
  assert.equal(h.fetches.length, 0);
});

// Refund outcomes are tested against a real database in refunds.db.mjs.
test('payment failures log the real cause without returning it to the caller', async () => {
  const logs = [];
  const h = harness({ logs, rpcError: { message: 'private database detail' } });
  const response = await h.webhook(paidEvent());
  assert.equal(response.status, 500);
  assert.match(logs.join('\n'), /private database detail/);
  assert.doesNotMatch(await response.text(), /private database detail/);
});
// Runs named functions from a page with fake browser pieces.
const page = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const fn = (html, name) => html.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`))[0];

test('pickup is one tap: the vendor sends no code', async () => {
  const sent = [];
  const ctx = vm.createContext({ sb: { rpc: async (n, a) => (sent.push([n, a]), {}) }, loadOrders() {}, toast() {}, console });
  await vm.runInContext(fn(page('vendor_app.html'), 'setOrder') + `setOrder('order-fixture','picked_up')`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [['vendor_transition_order', { p_order_id: 'order-fixture', p_status: 'picked_up', p_eta_minutes: null }]]);
});
function clearing({ removed = true, offline = false } = {}) {
  const store = new Map([['bb_device_key', 'fixture'], ['bb_name', 'Fixture'], ['other', 'kept']]), seen = { reloads: 0, unsubscribed: 0, alerts: [], atFetch: null };
  const sub = { toJSON: () => ({}), unsubscribe: async () => { seen.unsubscribed++; } };
  const ctx = vm.createContext({
    clearingAccess: false, deviceKey: 'fixture', orderPollTimer: 0, clearInterval() {}, SUBSCRIBE_URL: '', state: { orders: [{ id: 'order-fixture', status: 'placed' }], cart: [1] },
    render: () => { seen.shown = ctx.state.orders.length; }, AbortSignal, console: { error() {} },
    confirm: () => true, alert: (m) => seen.alerts.push(m), location: { reload: () => seen.reloads++ },
    localStorage: { removeItem: (k) => store.delete(k) },
    navigator: { serviceWorker: { getRegistration: async () => (seen.atFirstWait = [ctx.deviceKey, seen.shown], { pushManager: { getSubscription: async () => sub } }) } },
    fetch: async (_, o) => { seen.atFetch = [...store.keys()]; seen.keys = [ctx.deviceKey, JSON.parse(o.body).device_key]; if (offline) throw new Error('offline'); return Response.json({ ok: true, removed }); },
  });
  return vm.runInContext(fn(page('index.html'), 'clearOrderAccess') + 'clearOrderAccess()', ctx).then(() => ({ ...seen, left: [...store.keys()] }));
}
test('clearing access removes the key first, even when alerts cannot be removed', async () => {
  const ok = await clearing(), offline = await clearing({ offline: true });
  assert.deepEqual([ok.atFetch, ok.left, ok.unsubscribed, ok.reloads, ok.alerts.length], [['other'], ['other'], 1, 1, 0]);
  assert.deepEqual([ok.atFirstWait, ok.keys], [[null, 0], [null, 'fixture']]);
  assert.deepEqual([offline.left, offline.unsubscribed, offline.reloads, offline.alerts.length], [['other'], 0, 1, 1]);
});
test('clearing access keeps a truck alert subscription in the same browser', async () => {
  assert.equal((await clearing({ removed: false })).unsubscribed, 0);
});
test('other tabs start again when the device key is cleared, the clearing tab does not', () => {
  const listener = page('index.html').match(/window\.addEventListener\("storage"[\s\S]*?\n}\);\n/)[0];
  for (const [event, clearingAccess, expected] of [[{ key: 'bb_device_key', newValue: null }, false, 1], [{ key: null, newValue: null }, false, 1],
    [{ key: 'bb_name', newValue: null }, false, 0], [{ key: 'bb_device_key', newValue: 'fixture' }, false, 0], [{ key: 'bb_device_key', newValue: 'new' }, true, 0]]) {
    let reloads = 0, handler;
    vm.runInContext(listener, vm.createContext({ clearingAccess, deviceKey: 'fixture', location: { reload: () => reloads++ }, window: { addEventListener: (_, f) => { handler = f; } } }));
    handler(event);
    assert.equal(reloads, expected, JSON.stringify([event, clearingAccess]));
  }
});
test('a failed refresh keeps the last orders and says so, in both apps', async () => {
  const kept = [{ id: 'order-fixture', status: 'placed' }];
  const query = new Proxy({}, { get: (_, k) => k === 'then' ? (r) => r({ data: null, error: { message: 'outage' } }) : () => query });
  for (const [file, extra] of [['vendor_app.html', { sb: { from: () => query }, ORDER_COLS: '' }],
    ['index.html', { api: async () => { throw new Error('outage'); }, notifyOrderChanges() {}, deviceKey: 'fixture' }]]) {
    let renders = 0;
    const state = { screen: 'orders', vendor: { id: 'vendor-fixture' }, orders: kept };
    const ctx = vm.createContext({ state, render: () => renders++, console: { error() {} }, $: () => ({}), ...extra });
    await vm.runInContext(fn(page(file), 'loadOrders') + 'loadOrders()', ctx);
    assert.deepEqual([state.orders, state.ordersStale, renders], [kept, true, 1], file);
  }
});

test('all inline browser scripts still parse and vendor screens remain defined', () => {
  for (const file of ['index.html', 'vendor_app.html', 'admin_app.html']) {
    const html = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) new vm.Script(match[1]);
    if (file === 'vendor_app.html') {
      assert.match(html, /function render\(/);
      assert.match(html, /function confirmOrder\(/);
      assert.match(html, /vendor_transition_order/);
    }
  }
});

test('every tab sends one shared checkout key; paying again needs a yes and a new key', async () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const fn = (name) => html.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`))[0];
  const store = new Map([['bb_device_key', 'fixture-device-key']]);
  const tab = (respond, yes) => {
    const sent = [], went = [], location = {};
    const ctx = vm.createContext({
      crypto: webcrypto, location, deviceKey: 'fixture-device-key', toast() {}, money: String, cartTotal: () => 1800,
      localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
      $: () => ({ value: 'Fixture', focus() {} }), isOrderable: () => true, confirm: () => yes, go: (s) => went.push(s),
      state: { truck: { id: 'vendor-fixture' }, cart: [{ menu_item_id: 'item-fixture', modifier_ids: [], qty: 1 }] }, setTimeout,
      loadOrders: async () => { ctx.state.paidCheckout = ctx.state.checkoutKey + ' vendor-fixture'; }, // The list confirms the payment.
      stripeApi: async (body) => { sent.push(body.checkout_key); return respond(sent.length); },
    });
    vm.runInContext(fn('checkoutKey') + fn('placeOrder') + 'state.checkoutKey = checkoutKey();', ctx);
    return { sent, went, location, tap: () => vm.runInContext('placeOrder()', ctx) };
  };
  const paid = () => { throw Object.assign(new Error('paid'), { code: 'already_paid' }); };
  const a = tab(() => ({ url: 'https://checkout.example/a' })), b = tab(paid, false);
  const again = tab((n) => n === 1 ? paid() : { url: 'https://checkout.example/b' }, true);
  await a.tap(); await b.tap(); await again.tap();
  assert.equal(a.location.href, 'https://checkout.example/a');
  assert.deepEqual(b.sent, a.sent);
  assert.deepEqual(b.went, ['orders']);
  assert.equal(b.location.href, undefined);
  assert.equal(again.sent[0], a.sent[0]);
  assert.notEqual(again.sent[1], a.sent[0]);
  assert.equal(again.location.href, 'https://checkout.example/b');
  // The device key changed in another tab: start over instead of ordering as someone else.
  const c = tab(() => ({ url: 'https://checkout.example/c' }));
  let reloads = 0; c.location.reload = () => reloads++;
  store.set('bb_device_key', 'another-device-key'); await c.tap();
  assert.deepEqual([c.sent.length, reloads], [0, 1]);
});
test('only a payment the server confirms clears the checkout key, and only its own', async () => {
  const html = page('index.html');
  const store = new Map(), localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  let rows = [];
  const ctx = vm.createContext({ localStorage, location: { search: '?paid=1', pathname: '/' }, history: { replaceState() {} }, URLSearchParams,
    go() {}, toast() {}, requestNotifyPermission() {}, render() {}, notifyOrderChanges() {}, console, $: () => null,
    deviceKey: 'fixture', state: { orders: [], screen: 'orders' }, api: async () => ({ orders: rows }) });
  const saved = () => { store.clear(); store.set('bb_checkout_key', 'k1'); store.set('bb_checkout_order', 'k1 order-1'); };
  saved();
  vm.runInContext(html.match(/const backFromPay[\s\S]*?\n}\n(?=startOrderPolling)/)[0], ctx);
  assert.equal(store.get('bb_checkout_key'), 'k1', 'the return address proves nothing');
  vm.runInContext(fn(html, 'loadOrders'), ctx);
  const load = async (...r) => { rows = r; await vm.runInContext('loadOrders()', ctx); return store.get('bb_checkout_key'); };
  assert.equal(await load({ id: 'order-1', status: 'pending_payment' }, { id: 'order-0', status: 'placed' }), 'k1');
  assert.equal(await load({ id: 'order-1', status: 'placed' }), undefined);
  saved(); store.set('bb_checkout_key', 'k2');
  assert.equal(await load({ id: 'order-1', status: 'placed' }), 'k2');
});

// Minimal in-memory database for the notify function.
function notifyHarness(rows, failOn) {
  let handler; const logs = [];
  const from = (table) => {
    let kind = 'select', row; const tests = [];
    const run = () => {
      if (failOn === table) return { data: null, error: { message: 'outage' } };
      const hit = (r) => tests.every((f) => f(r));
      const found = (rows[table] ?? []).filter(hit);
      if (kind === 'delete') rows[table] = rows[table].filter((r) => !hit(r));
      if (kind === 'insert') rows[table].push(row);
      return { data: found, error: null };
    };
    const q = { select: () => q, delete: () => (kind = 'delete', q), insert: (r) => (kind = 'insert', row = r, q),
      eq: (k, v) => (tests.push((r) => (k === 'endpoint' ? r.subscription.endpoint : r[k]) === v), q),
      is: (k) => (tests.push((r) => r[k] == null), q), not: (k) => (tests.push((r) => r[k] != null), q),
      maybeSingle: () => { const r = run(); return Promise.resolve({ ...r, data: r.data?.[0] ?? null }); }, then: (f) => f(run()) };
    return q;
  };
  const src = readFileSync(new URL('../supabase/functions/notify/index.ts', import.meta.url), 'utf8').replace(/^import .*;\r?\n/gm, '');
  vm.runInContext(stripTypeScriptTypes(src, { mode: 'strip' }), vm.createContext({
    createClient: () => ({ from }), webpush: { setVapidDetails() {} }, Request, Response, URL, URLSearchParams, TextEncoder, btoa, crypto: webcrypto,
    console: { log() {}, info() {}, warn() {}, error: (...a) => logs.push(a.join(' ')) }, fetch: async () => { throw new Error('no network'); },
    Deno: { env: { get: (n) => n === 'NOTIFY_SECRET' ? 'fixture-notify' : undefined }, serve: (f) => { handler = f; } } }));
  const post = async (path, body) => { const r = await handler(new Request('https://example.test/notify' + path, { method: 'POST',
    headers: { 'x-notify-secret': 'fixture-notify' }, body: JSON.stringify(body) })); return { status: r.status, ...(await r.json()) }; };
  return { post, logs };
}
test('a student cannot take over or remove a truck alert subscription', async () => {
  const subscription = { endpoint: 'https://push.example/shared' }, device_key = 'fixture-device-key';
  const rows = { push_subscriptions: [{ id: 1, vendor_id: 'vendor-fixture', subscription }] };
  const h = notifyHarness(rows);
  assert.equal((await h.post('/subscribe', { device_key, subscription })).subscribed, false);
  assert.equal((await h.post('/subscribe', { device_key, subscription, unsubscribe: true })).removed, false);
  assert.deepEqual(rows.push_subscriptions.map((r) => r.vendor_id), ['vendor-fixture']);
  rows.push_subscriptions = [];
  assert.equal((await h.post('/subscribe', { device_key, subscription })).subscribed, true);
  assert.equal((await h.post('/subscribe', { device_key, subscription, unsubscribe: true })).removed, true);
  assert.equal(rows.push_subscriptions.length, 0);
});
test('a failed lookup is an error, not "never paid"', async () => {
  const h = notifyHarness({}, 'orders');
  assert.equal((await h.post('', { event: 'status_change', order_id: 'order-fixture', new_status: 'cancelled' })).status, 500);
  assert.match(h.logs.join(' '), /lookup failed/);
});
test('an admin alert that reaches nobody is reported as a failure', async () => {
  const h = notifyHarness({ push_subscriptions: [] });
  const r = await h.post('', { event: 'admin_alert', message: 'fixture', admin_device_keys: ['fixture-device-key'] });
  assert.deepEqual([r.status, r.ok, r.push_sent], [502, false, 0]);
});
test('a different vendor signing in sees none of the last vendor data; a token refresh keeps it', () => {
  const state = { user: { id: 'a' }, vendor: { id: 'v' }, orders: [1], refunds: [1], menu: [1] };
  const ctx = vm.createContext({ state, loadedOnce: true });
  vm.runInContext(fn(page('vendor_app.html'), 'setUser') + `setUser({ id: 'a' })`, ctx);
  assert.equal(state.orders.length, 1);
  vm.runInContext(`setUser({ id: 'b' })`, ctx);
  assert.deepEqual([state.vendor, state.orders.length, state.refunds.length, state.menu.length, ctx.loadedOnce], [null, 0, 0, 0, false]);
});
test('a profile or menu answer that arrives after another account signs in is dropped', async () => {
  let arrive;
  const query = new Proxy({}, { get: (_, k) => k === 'then' ? (r) => { arrive = r; } : () => query });
  const state = { user: { id: 'a' }, vendor: { id: 'va' }, menu: [], orders: [] }, toasts = []; let renders = 0;
  const ctx = vm.createContext({ state, loadedOnce: true, sb: { from: () => query }, render: () => renders++, toast: (m) => toasts.push(m), console: { error() {} } });
  for (const f of ['setUser', 'loadVendor', 'loadMenu']) vm.runInContext(fn(page('vendor_app.html'), f), ctx);
  const late = async (loader, answer, next) => {
    vm.runInContext(`setUser({ id: 'a' })`, ctx); state.vendor = { id: 'va' };
    const done = vm.runInContext(loader + '()', ctx); await null;
    vm.runInContext(`setUser(${JSON.stringify(next)})`, ctx); if (next) state.vendor = { id: 'vb' };
    arrive(answer); await done;
    assert.deepEqual([state.vendor?.id, state.menu.length, renders, toasts.length], [next ? 'vb' : undefined, 0, 0, 0], loader);
  };
  for (const next of [{ id: 'b' }, null]) {
    await late('loadVendor', { data: { id: 'va' } }, next);
    await late('loadMenu', { data: [{ id: 'old' }], error: null }, next);
    await late('loadMenu', { data: null, error: { message: 'outage' } }, next);
  }
  vm.runInContext('loadMenu()', ctx); assert.equal(renders, 0, 'nobody signed in: nothing to load');
  vm.runInContext(`setUser({ id: 'a' })`, ctx);
  let done = vm.runInContext('loadVendor()', ctx); await null; arrive({ data: { id: 'va' } }); await done;
  done = vm.runInContext('loadMenu()', ctx); await null; arrive({ data: [{ id: 'mine' }], error: null }); await done;
  assert.deepEqual([state.vendor.id, state.menu[0].id], ['va', 'mine']);
});
test('a vendor refund list that fails to refresh says so, and late answers after logout are dropped', async () => {
  let refundFails = true, logout = false;
  const state = { screen: 'orders', vendor: { id: 'v' }, orders: [], refunds: [{ id: 'old' }] };
  const query = (cancelled) => new Proxy({}, { get: (_, k) => k === 'then' ? (r) => { if (logout) state.vendor = null; r(cancelled && refundFails ? { data: null, error: { message: 'outage' } } : { data: [{ id: 'new', status: 'placed' }], error: null }); }
    : (col, v) => query(cancelled || v === 'cancelled') });
  const ctx = vm.createContext({ state, sb: { from: () => query(false) }, ORDER_COLS: '', render() {}, console: { error() {} }, $: () => ({}), Date });
  const load = () => vm.runInContext('loadOrders()', ctx);
  vm.runInContext(fn(page('vendor_app.html'), 'loadOrders'), ctx);
  await load(); assert.deepEqual([state.refundsStale, state.refunds[0].id, state.orders[0].id], [true, 'old', 'new']);
  refundFails = false; await load(); assert.deepEqual([state.refundsStale, state.refunds[0].id], [false, 'new']);
  logout = true; state.orders = []; await load(); assert.equal(state.orders.length, 0);
});
test('the admin app shows refund problems, and never shows a failed load as none', () => {
  const show = (refundProblems) => { const view = {};
    vm.runInContext(fn(page('admin_app.html'), 'render') + 'render()', vm.createContext({ $: () => view, pin: '1', vendors: [], refundProblems, refundProblemCount: 501, esc: String, Date })); return view.innerHTML; };
  assert.match(show([{ order_id: 'order-fixture', problem: 'refund failed', amount_cents: 1750, since: '2026-12-26' }]), /refund failed.*\$17\.50/s);
  assert.match(show([{ order_id: 'order-fixture', problem: 'refund failed', amount_cents: 1750, since: '2026-12-26' }]), /501, showing the first 1/);
  assert.match(show(null), /Couldn't load refund problems/);
  assert.doesNotMatch(show([]), /efund/);
});
test('the cancellation message does not claim a refund has started', () => {
  const src = page('supabase/functions/notify/index.ts');
  assert.match(src, /order was cancelled\. Your refund isn't confirmed yet/);
  assert.doesNotMatch(src, /We've started your full refund/);
});

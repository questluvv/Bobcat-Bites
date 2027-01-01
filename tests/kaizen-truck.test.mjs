import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const page = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const vendor = page('vendor_app.html');
const fn = (html, name) => html.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`))[0];
const cut = (html, from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return html.slice(a, b); };
const quiet = { error() {}, warn() {} };
// A database query that answers every call with one fixed reply.
const answers = (reply) => { const q = new Proxy({}, { get: (_, k) => k === 'then' ? (ok) => ok(reply()) : () => q }); return { from: () => q }; };

test('a dropped signal keeps the truck; only a real "no truck" answer offers registration', async () => {
  let reply = { data: null, error: { message: 'TypeError: Failed to fetch' } };
  const state = { user: { id: 'u' }, vendor: { id: 'v' } };
  let ended = 0;
  const ctx = vm.createContext({ state, sb: answers(() => reply), console: quiet, endLogin: () => ended++ });
  vm.runInContext(fn(vendor, 'loadVendor') + vendor.match(/function loginRejected.*\n/)[0], ctx);
  for (const error of [{ message: 'TypeError: Failed to fetch' }, { code: '57014', message: 'canceling statement due to statement timeout' },
    { message: 'upstream: could not fetch JWT keys' }, { code: 'PGRST300', message: 'Server lacks JWT secret' }, { code: 'PGRST301', message: 'No suitable key or wrong key type' }, { code: 'PGRST303', message: 'JWT issued at future' }]) {
    reply = { data: null, error };
    await vm.runInContext('loadVendor()', ctx);
    assert.deepEqual([state.vendor?.id, state.vendorFailed, ended], ['v', true, 0]);
  }
  for (const error of [{ code: 'PGRST303', message: 'JWT expired' }, { code: 'PGRST301', message: 'JWSError JWSInvalidSignature' }]) {
    reply = { data: null, error }; ended = 0;
    await vm.runInContext('loadVendor()', ctx);
    assert.equal(ended, 1, 'a refused login goes to sign-in');
  }
  reply = { data: null, error: null };
  await vm.runInContext('loadVendor()', ctx);
  assert.deepEqual([state.vendor, state.vendorFailed], [null, false]);
});
test('logging out without signal does not pretend to have logged out', async () => {
  for (const [error, want] of [[{ message: 'Failed to fetch' }, ['u', 'Not logged out yet']], [null, [undefined, '']]]) {
    const state = { user: { id: 'u' } }, cleared = [], steps = [];
    const ctx = vm.createContext({ state, sb: { auth: { signOut: async () => { steps.push('signOut'); return { error }; } } }, setUser: (u) => { state.user = u; state.leaving = ''; }, render() {}, clearScreen: () => cleared.push(state.leaving), setTimeout: () => 0, clearTimeout() {}, console: quiet, toast() {}, guardAlerts: () => steps.push('put back'), forgetAlerts: async () => steps.push('server'), dropAlerts: async () => steps.push('phone') });
    const done = vm.runInContext(fn(vendor, 'logout') + 'logout()', ctx);
    assert.deepEqual(cleared, ['Logging out…'], 'student names go before the answer comes');
    await done;
    assert.deepEqual([state.user?.id, state.leaving], want);
    assert.deepEqual(steps, error ? ['server', 'signOut', 'put back'] : ['server', 'signOut', 'phone'], 'a failed logout keeps the phone as it was');
  }
});

// The alarm, for one or more tabs that share one browser's storage.
const alarms = (tabs, { storage, locks = true } = {}) => {
  const clock = { now: 1e6 }, saved = {}, tail = { p: Promise.resolve() };
  storage ??= { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = v; } };
  const request = (_, __, f) => (tail.p = tail.p.then(f));
  const reload = () => {
    const state = { user: {}, vendor: {}, orders: [], ordersShown: 1 }, tab = { state, saved, rings: 0, buzzes: 0 };
    const ctx = vm.createContext({ state, Date: { now: () => clock.now }, localStorage: storage, console: quiet, AbortSignal, ring: () => tab.rings++, navigator: { vibrate: () => tab.buzzes++, ...(locks && { locks: { request } }) } });
    vm.runInContext('let audio = { state: "running" }, rungHere = {}, buzzed = {};' + fn(vendor, 'ringNew'), ctx);
    tab.run = (code) => vm.runInContext(code, ctx);
    return tab;
  };
  return { clock, reload, tabs: Array.from({ length: tabs }, reload) };
};
const placed = (...ids) => ids.map((id) => ({ id, status: 'placed' }));

test('each order rings once when it arrives, and never again', async () => {
  const { clock, tabs: [t], reload } = alarms(1);
  const check = async (ms, orders, tab = t) => { clock.now += ms; tab.state.orders = orders; tab.rings = 0; await tab.run('ringNew()'); return tab.rings; };
  assert.deepEqual([await check(0, placed('a')), await check(5000, placed('a')), await check(3600000, placed('a'))], [1, 0, 0], 'no reminders');
  assert.equal(await check(5000, placed('a', 'b', 'c')), 1, 'two arriving together share one ring');
  assert.equal(await check(5000, placed('a', 'b', 'c', 'd')), 1, 'a later one rings for itself');
  assert.equal(await check(0, [{ id: 'e', status: 'confirmed' }]), 0, 'already handled');
  const again = reload();
  assert.equal(await check(0, placed('a', 'b'), again), 0, 'a reload does not ring again');
  assert.equal(await check(0, placed('a', 'b', 'f'), again), 1, 'one that arrived during the reload does');
  assert.equal(await check(90000000, placed('a'), again), 0, 'still waiting a day later');
  assert.equal(await check(0, placed('g', 'a'), again), 1);
  assert.deepEqual(Object.keys(JSON.parse(again.saved.bb_rung)), ['a', 'g'], 'old orders are forgotten');
  again.state.leaving = 'x'; assert.equal(await check(0, placed('h'), again), 0, 'quiet while logging out');
  assert.doesNotMatch(vendor, /remind|etaOpenedAt/);
});
test('an order that came while sound was blocked rings once when sound returns, if still waiting', async () => {
  const { tabs: [t] } = alarms(1);
  t.run('audio.state = "suspended"'); t.state.orders = placed('a', 'b');
  await t.run('ringNew()'); await t.run('ringNew()');
  assert.deepEqual([t.rings, t.buzzes], [0, 1]);
  t.state.orders = [{ id: 'a', status: 'confirmed' }, ...placed('b')];
  t.run('audio.state = "running"'); await Promise.all([t.run('ringNew()'), t.run('ringNew()')]);
  assert.equal(t.rings, 1);
  t.run('audio.state = "suspended"'); t.state.orders = placed('c'); await t.run('ringNew()');
  t.run('audio.state = "running"'); t.state.orders = [{ id: 'c', status: 'confirmed' }]; await t.run('ringNew()');
  assert.equal(t.rings, 1, 'answered before the sound came back');
  t.state.orders = placed('d'); const asked = t.run('ringNew()'); t.run('audio.state = "suspended"'); await asked;
  assert.deepEqual([t.rings, JSON.parse(t.saved.bb_rung).d], [1, undefined], 'sound lost while waiting for the other tab: not marked as rung');
  t.run('audio.state = "running"'); await t.run('ringNew()'); assert.equal(t.rings, 2);
  assert.match(fn(vendor, 'allowSound'), /onstatechange = \(\) => \{ drawNotice\(\); ringNew\(\); \}/);
});
test('two tabs of one truck ring once between them, and any trouble sharing still rings once each', async () => {
  const both = async (opts) => { const a = alarms(2, opts); for (const t of a.tabs) t.state.orders = placed('a');
    await Promise.all(a.tabs.map((t) => t.run('ringNew()'))); await Promise.all(a.tabs.map((t) => t.run('ringNew()'))); return a.tabs.map((t) => t.rings).reduce((x, y) => x + y); };
  assert.equal(await both(), 1);
  assert.equal(await both({ locks: false }), 1);
  assert.equal(await both({ storage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } } }), 2);
  const a = alarms(2); for (const t of a.tabs) t.state.orders = placed('a');
  a.tabs[0].run('audio = null'); // The first tab has no sound, so it must not claim the ring.
  await a.tabs[0].run('ringNew()'); await a.tabs[1].run('ringNew()');
  assert.deepEqual(a.tabs.map((t) => t.rings), [0, 1]);
});
test('the new-order bar is hidden when signed out or resetting a password', () => {
  const show = (extra) => {
    const el = { style: {}, innerHTML: '' }, document = {};
    const ctx = vm.createContext({ $: () => el, document, state: { user: {}, vendor: {}, orders: [{ status: 'placed' }, { status: 'placed' }, { status: 'ready' }], ...extra } });
    vm.runInContext(fn(vendor, 'drawNotice') + 'drawNotice()', ctx);
    return [el.style.display, document.title, el.innerHTML.slice(0, 12)];
  };
  assert.deepEqual(show({}), ['block', '(2) New order · Bobcat Bites — Vendor', '2 new orders']);
  for (const extra of [{ user: null }, { vendor: null }, { recovery: true }]) assert.deepEqual(show(extra), ['none', 'Bobcat Bites — Vendor', '']);
});

// Acting on orders, with answers, loads and timers released by hand. `db` is what the server holds.
const acting = () => {
  const timers = [], loads = [], sent = [], clock = { now: 1e6 }, db = { a: 'placed', b: 'placed' };
  const rows = () => Object.entries(db).filter(([, s]) => s !== 'cancelled').map(([id, status]) => ({ id, status }));
  const state = { user: { id: 'u' }, vendor: {}, screen: 'orders', orders: rows(), ordersSeq: 5, ordersShown: 5 };
  const ctx = vm.createContext({ state, $: () => ({}), Date: { now: () => clock.now }, render() {}, drawNotice() {}, keepAwake() {}, ringNew() {}, clearTimeout: (i) => { timers[i - 1] = null; }, setTimeout: (f, ms) => timers.push([f, ms]),
    loadOrders: () => { const seq = ++state.ordersSeq; return new Promise((r) => loads.push((ok) => { if (ok) { state.ordersShown = seq; state.orders = rows(); vm.runInContext('noticeOrders()', ctx); } r(); })); },
    send: () => new Promise((r) => sent.push(r)) });
  vm.runInContext(fn(vendor, 'noticeOrders') + cut(vendor, 'const UNSURE', 'let etaOrderId'), ctx);
  const run = (c) => vm.runInContext(c, ctx);
  return { state, db, clock, timers, loads, sent, run, tap: (id, what = 'Confirm') => run(`whileBusy('${id}', '${what}', send)`), step: (id) => state.busy?.[id]?.step,
    poll: () => { run('loadOrders()'); loads.at(-1)(true); } };
};
const settle = () => new Promise((r) => setImmediate(r));

test('buttons come back only after the answer and a check that began after it', async () => {
  const t = acting();
  t.tap('a'); t.tap('a'); t.tap('b');
  assert.equal(t.sent.length, 2, 'second tap on a sends nothing; b is not blocked');
  t.poll(); assert.equal(t.step('a'), 'Working…');
  t.sent[0](); await settle();
  assert.equal(t.step('a'), 'Checking…');
  t.loads.at(-1)(false); await settle();
  assert.deepEqual([t.step('a'), t.step('b')], ['Not confirmed yet', 'Working…']);
  t.poll(); assert.equal(t.step('a'), undefined, 'polling returning is enough');
});
test('Decline hangs: an old status never opens Confirm, and a late landing clears it', async () => {
  const t = acting();
  t.tap('a', 'Decline');
  assert.equal(t.timers[0][1], 20000); t.timers[0][0]();
  t.loads.at(-1)(true); await settle();
  assert.equal(t.step('a'), 'Not confirmed yet', 'the check said placed');
  t.poll(); t.tap('a', 'Confirm');
  assert.deepEqual([t.step('a'), t.sent.length], ['Not confirmed yet', 1]);
  t.db.a = 'confirmed'; t.poll(); assert.equal(t.step('a'), 'Not confirmed yet', 'accepted on another phone: a late cancel would still go through');
  t.db.a = 'cancelled'; t.poll(); assert.equal(t.step('a'), undefined);
  t.sent[0](); await settle(); assert.equal(t.step('a'), undefined);
});
test('Confirm hangs: Decline is not offered until it lands or is answered', async () => {
  const t = acting();
  t.tap('a'); t.timers[0][0](); t.loads.at(-1)(true); await settle();
  t.tap('a', 'Decline'); assert.equal(t.sent.length, 1);
  t.db.a = 'confirmed'; t.poll(); assert.equal(t.step('a'), undefined, 'moved on, so a late Confirm would be refused');
  t.tap('b'); t.timers.at(-1)[0](); t.loads.at(-1)(true); await settle();
  t.sent[1](); await settle(); t.loads.at(-1)(true); await settle();
  assert.equal(t.step('b'), undefined, 'answered, then checked');
});
test('the same request can be sent again, and both must be answered', async () => {
  const t = acting();
  t.tap('a'); t.timers[0][0](); t.loads.at(-1)(true); await settle();
  t.run(`sendAgain('a')`); assert.deepEqual([t.sent.length, t.step('a')], [2, 'Working…']);
  t.sent[1](); await settle(); t.loads.at(-1)(true); await settle();
  assert.equal(t.step('a'), 'Not confirmed yet', 'the first is still out there');
  t.sent[0](); await settle(); t.loads.at(-1)(true); await settle();
  assert.equal(t.step('a'), undefined);
});
test('a dropped line is not an answer; it stops counting after 7 minutes', async () => {
  const t = acting();
  t.tap('a', 'Decline'); t.sent[0]('unknown'); await settle(); t.loads.at(-1)(true); await settle();
  assert.equal(t.step('a'), 'Not confirmed yet');
  t.clock.now += 419000; t.poll(); assert.equal(t.step('a'), 'Not confirmed yet');
  t.clock.now += 2000; t.poll(); assert.equal(t.step('a'), undefined);
});
test('a check that hangs gives up after 10 seconds', async () => {
  const t = acting();
  t.tap('a'); t.sent[0](); await settle();
  assert.equal(t.timers[1][1], 10000);
  t.timers[1][0](); assert.equal(t.step('a'), 'Not confirmed yet');
  t.run(`checkOrder('a')`); t.loads.at(-1)(true); await settle(); assert.equal(t.step('a'), undefined, 'Check again works');
});
test('a request answered during a failed logout does not stay on Working', async () => {
  const t = acting();
  t.tap('a'); t.state.leaving = 'Logging out…'; t.sent[0](); await settle();
  assert.deepEqual([t.step('a'), t.loads.length], ['Not confirmed yet', 0], 'nothing is checked while logging out');
  t.state.leaving = ''; t.poll(); assert.equal(t.step('a'), undefined);
});
test('saying no to the cancel question frees the order at once, with no check', async () => {
  const t = acting();
  t.tap('a', 'Cancel'); t.sent[0](false); await settle();
  assert.deepEqual([t.step('a'), t.loads.length], [undefined, 0]);
});
test('order requests say whether the server really answered', async () => {
  const said = [], run = async (name, extra, call) => vm.runInContext(fn(vendor, name) + call, vm.createContext({ toast: (m) => { said.push(m); }, console: quiet, NETWORK_MSG: 'network', ...extra }));
  const move = (error) => run('setOrder', { sb: { rpc: async () => ({ error }) } }, `setOrder('a', 'ready')`);
  assert.deepEqual([await move(null), await move({ code: 'P0001', message: 'Order already moved' }), await move({ code: '', message: 'TypeError: Failed to fetch' })], [undefined, undefined, 'unknown']);
  const cancel = (e) => run('cancelOrder', { state: { orders: [] }, confirm: () => true, money: String, stripeApi: async () => { throw Object.assign(new Error('x'), e); } }, `cancelOrder('a')`);
  assert.deepEqual([await cancel({}), await cancel({ status: 504 }), await cancel({ status: 409 }), await cancel({ status: 500 })], ['unknown', 'unknown', undefined, undefined]);
  assert.equal(await cancel({ status: 502, code: 'refund_pending' }), undefined);
  assert.match(said.at(-1), /^Order cancelled\. The refund isn't confirmed yet/);
  assert.match(page('supabase/functions/stripe/index.ts'), /code: "refund_pending" \}, 502\)/, 'what the function really returns');
});
test('logging out keeps a late order check from bringing the badge back, and a queued alarm from ringing', async () => {
  const badge = {}, state = { screen: 'orders', vendor: { id: 'v' }, orders: [], ordersSeq: 0, ordersShown: 0, refundsShown: 0, leaving: 'Logging out…' };
  const ctx = vm.createContext({ state, sb: answers(() => ({ data: placed('a'), error: null })), ORDER_COLS: '', render() {}, $: () => badge, Date, console: quiet });
  await vm.runInContext(fn(vendor, 'loadOrders') + 'loadOrders()', ctx);
  assert.equal(badge.innerHTML, '');
  const { tabs: [t] } = alarms(1); t.state.orders = placed('a');
  const asked = t.run('ringNew()'); t.state.leaving = 'Logging out…'; await asked;
  assert.equal(t.rings, 0);
});
test('an order being moved shows Working and no action buttons', () => {
  const view = { innerHTML: '', style: {} };
  const draw = (busy) => {
    const ctx = vm.createContext({ $: () => view, state: { user: {}, vendor: { status: 'approved', is_open: true }, screen: 'orders', ordersShown: 1, orders: [{ id: 'a', status: 'confirmed', created_at: 0, total_cents: 1295 }], busy },
      keepTyped: () => () => {}, drawNotice() {}, loadOrdersOnce() {}, loadOrders() {}, clearInterval() {}, setInterval() {}, esc: String, money: String, Date });
    vm.runInContext(fn(vendor, 'orderTimes') + fn(vendor, 'render') + 'render()', ctx);
    return view.innerHTML;
  };
  assert.match(draw(undefined), /setOrder\('a','ready'\)/);
  assert.match(draw({ a: { step: 'Working…' } }), /disabled>Working/);
  assert.match(draw({ a: { step: 'Not confirmed yet' } }), /checkOrder\('a'\)">Check again/);
  assert.match(draw({ a: { step: 'Not confirmed yet', what: 'Cancel', from: 'confirmed' } }), /sendAgain\('a'\)">Cancel again/);
  assert.doesNotMatch(draw({ a: { step: 'Not confirmed yet', what: 'Decline', from: 'placed' } }), /sendAgain/, 'the order moved on elsewhere');
  assert.doesNotMatch(draw({ a: { step: 'Not confirmed yet' } }), /setOrder|cancelOrder/);
});

test('a sold-out change that did not save says so instead of looking done', async () => {
  for (const [val, error, want] of [[false, { message: 'timeout' }, /may still be able to order/], [true, { message: 'timeout' }, /may still not be able to order/], [false, null, null]]) {
    const said = []; let loads = 0;
    const ctx = vm.createContext({ sb: answers(() => ({ error })), toast: (m) => said.push(m), loadMenu: () => loads++, console: quiet, Date });
    await vm.runInContext(fn(vendor, 'toggleItem') + `toggleItem('m', ${val})`, ctx);
    if (want) { assert.match(said[0], want); assert.equal(loads, 0); } else assert.deepEqual([said, loads], [['Marked sold out'], 1]);
  }
});
test('the late-order warning matches how long the payment page stays open', () => {
  const seconds = Number(page('supabase/functions/stripe/index.ts').match(/expires_at: .*created_at\) \/ 1000\) \+ (\d+)/)[1]);
  assert.match(vendor, new RegExp(`up to about ${seconds / 60} minutes after they started`));
});

// The admin page's own script, with a stand-in for the api function.
const admin = page('admin_app.html');
const adminPage = (reply, pin = '') => {
  const els = {}, calls = [];
  const ctx = vm.createContext({ console: quiet, Date, setTimeout: () => 0, clearTimeout() {}, sessionStorage: { getItem: () => pin, setItem() {}, removeItem() {} },
    document: { getElementById: (id) => els[id] ??= { style: {}, classList: { remove() {} }, value: '1111' } },
    fetch: async (_, o) => { const a = JSON.parse(o.body); calls.push(a.action); const [status, body] = reply(a, calls.length); return { ok: status === 200, status, json: async () => body }; } });
  vm.runInContext(admin.match(/<script>([\s\S]*)<\/script>/)[1], ctx);
  return { calls, view: () => els.view.innerHTML, toast: () => els.toast?.textContent, run: (code) => vm.runInContext(code, ctx) };
};
const list = { ok: true, vendors: [{ id: 'a', name: 'T', status: 'pending', created_at: 0 }], refund_problems: [], refund_problem_count: 0 };

test('the PIN screen keeps saying why: wrong, or locked until a time', async () => {
  const p = adminPage((_, n) => n === 1 ? [401, { error: 'Bad PIN' }] : [429, { error: 'Too many attempts. Try again in 1800s.' }]);
  assert.match(p.view(), /5 requests in 10 minutes\. The sixth locks this page for 30 minutes/);
  await p.run('unlock()'); assert.match(p.view(), /Wrong PIN/);
  await p.run('unlock()'); assert.match(p.view(), /Locked for now\. Even the right PIN won&#39;t work until about \d+:\d\d/);
});
test('approving a truck uses one admin request, not two', async () => {
  const p = adminPage((a) => [200, a.action === 'admin_list' ? list : { ok: true }]);
  await p.run('unlock()'); await p.run(`setStatus('a', 'approved')`);
  assert.deepEqual(p.calls, ['admin_list', 'admin_set_status']);
  assert.match(p.view(), /pill approved/);
});
test('a failed approval or refresh says nothing changed and leaves the list as it was', async () => {
  const p = adminPage((_, n) => n === 1 ? [200, list] : [429, { error: 'Too many attempts. Try again in 60s.' }]);
  await p.run('unlock()');
  for (const code of [`setStatus('a', 'approved')`, 'refresh()']) { await p.run(code); assert.match(p.toast(), /Nothing changed\. Locked/); assert.match(p.view(), /pill pending/); }
});
test('a lost reply is not reported as a failed approval', async () => {
  const p = adminPage((_, n) => { if (n > 1) throw new TypeError('Failed to fetch'); return [200, list]; });
  await p.run('unlock()'); await p.run(`setStatus('a', 'approved')`);
  assert.match(p.toast(), /^Not confirmed\. Tap Refresh/);
});
test('refund advice looks at past refunds first, and promises no retry while the check is down', async () => {
  const advice = async (...problems) => {
    const p = adminPage(() => [200, { ...list, refund_problems: problems.map((problem) => ({ order_id: null, problem, amount_cents: 1295, since: null })), refund_problem_count: problems.length }]);
    await p.run('unlock()');
    return [...p.view().matchAll(/<div class="next">(.*?)<\/div>/g)].map((m) => m[1]);
  };
  for (const kind of ['refund pending too long', 'refund failed', 'refund needs_review']) assert.match((await advice(kind))[0], /^First open this payment in Stripe\. See which refunds were already made and how much is still owed/);
  for (const kind of ['refund failed', 'refund needs_review']) assert.match((await advice(kind))[0], /tick those boxes only for what has not come back/);
  assert.match((await advice('refund failed'))[0], /may still be owed the full amount\. Check whether the truck's share and our fee have come back/);
  assert.doesNotMatch((await advice('refund failed'))[0], /have already come back to/);
  assert.match((await advice('refund pending too long'))[0], /should try again by itself/);
  for (const down of ['scheduled refund check is not completing', 'scheduled refund check is not set up']) assert.doesNotMatch((await advice(down, 'refund pending too long')).join(' '), /should try again/);
});
test('every refund problem the database can report comes with a next step', async () => {
  const sql = page('supabase/migrations/20261222093000_refund_recovery.sql'), at = sql.indexOf('create view public.refund_problems');
  assert.equal(sql.slice(at, sql.indexOf(';', at)).match(/^ {4}select /gm).length, 5, 'a new kind of problem needs a next step in admin_app.html');
  const kinds = ['refund pending too long', 'refund failed', 'refund needs_review', 'truck share or fee not checked', 'truck share or fee not returned', 'refund matches no order', 'refund matches several orders', 'scheduled refund check is not set up', 'scheduled refund check is not completing'];
  for (const problem of kinds) {
    const p = adminPage(() => [200, { ...list, refund_problems: [{ order_id: null, problem, amount_cents: 1295, since: '2026-12-26' }], refund_problem_count: 1 }]);
    await p.run('unlock()');
    assert.match(p.view(), /<div class="next">\w/, problem);
  }
});

test('a request that lost its login is a lost signal, never an empty answer', async () => {
  const sent = [], state = { user: { id: 'u' } };
  const ctx = vm.createContext({ state, KEY: 'pub', Headers, fetch: async (u) => sent.push(u) });
  vm.runInContext(fn(vendor, 'signedFetch'), ctx);
  const go = (url, key) => { ctx.a = [url, { headers: { Authorization: 'Bearer ' + key } }]; return vm.runInContext('signedFetch(...a)', ctx); };
  await assert.rejects(go('https://x/rest/v1/orders', 'pub'), /Network/);
  await go('https://x/rest/v1/orders', 'login'); await go('https://x/auth/v1/token', 'pub');
  state.user = null; await go('https://x/rest/v1/vendors', 'pub');
  assert.equal(sent.length, 3);
});
test('the screen lock is given back at once, even if it is granted after closing', async () => {
  let held = 0, grant;
  const old = new Date(Date.now() - 36 * 60000).toISOString(), state = { user: {}, vendor: { is_open: true, updated_at: old }, orders: [] };
  const lock = () => { held++; return { addEventListener() {}, release: async () => { held--; } }; };
  const ctx = vm.createContext({ state, document: {}, console: quiet, navigator: { wakeLock: { request: () => new Promise((r) => { grant = () => r(lock()); }) } } });
  vm.runInContext(cut(vendor, 'let wake = null', '\n// Cancelling goes'), ctx);
  const call = () => vm.runInContext('keepAwake()', ctx);
  let asking = call(); grant(); await asking; assert.equal(held, 1);
  state.vendor.is_open = false; await call(); assert.equal(held, 0);
  state.vendor.is_open = true; asking = call(); state.leaving = 'x'; await call(); grant(); await asking; assert.equal(held, 0);
  state.leaving = ''; state.vendor.is_open = false;
  const wants = () => vm.runInContext('wantAwake()', ctx);
  assert.equal(wants(), false, 'closed over 35 minutes ago, nothing left');
  state.orders = [1]; assert.equal(wants(), true, 'orders remain');
  state.orders = []; state.vendor.updated_at = new Date(Date.now() - 34 * 60000).toISOString(); assert.equal(wants(), true, 'late orders can still come');
  state.leaving = 'x'; assert.equal(wants(), false, 'logging out always lets go');
});

test('saying no when sending a cancel again keeps the first deadline', async () => {
  const t = acting();
  t.tap('a', 'Cancel'); t.sent[0]('unknown'); await settle(); t.loads.at(-1)(true); await settle();
  t.clock.now += 300000; t.run(`sendAgain('a')`); t.sent[1](false); await settle(); t.loads.at(-1)(true); await settle();
  assert.equal(t.step('a'), 'Not confirmed yet');
  t.clock.now += 121000; t.poll(); assert.equal(t.step('a'), undefined, '7 minutes after the request that was really sent');
});
test('the fresh queue is drawn before a refund lookup that hangs', async () => {
  const draws = [], badge = {}, state = { user: {}, vendor: { id: 'v' }, screen: 'orders', orders: placed('old'), ordersSeq: 0, ordersShown: 0, refundsShown: 0, busy: { old: { from: 'placed', open: 0, after: 0 } } };
  let asks = 0;
  const q = new Proxy({}, { get: (_, k) => k === 'then' ? (ok) => { if (!asks++) ok({ data: placed('new'), error: null }); } : () => q });
  const ctx = vm.createContext({ state, sb: { from: () => q }, ORDER_COLS: '', Date, console: quiet, $: () => badge, drawNotice() {}, keepAwake() {}, ringNew() {}, render: () => draws.push(state.orders[0].id) });
  vm.runInContext(fn(vendor, 'loadOrders') + fn(vendor, 'noticeOrders') + 'state.noticeOrders = noticeOrders; loadOrders()', ctx);
  await settle();
  assert.equal(asks, 2, 'the refund lookup is still waiting');
  assert.deepEqual(draws, ['new']); assert.match(badge.innerHTML, />1</);
  assert.deepEqual([state.ordersShown, state.refundsShown], [1, 0]);
});
test('a login that can no longer be renewed goes to sign-in, with the truck and orders cleared', async () => {
  let heard, cleared = 0, renders = 0;
  const state = { user: { id: 'u' }, vendor: { id: 'v' }, orders: placed('a') };
  const ctx = vm.createContext({ state, loadedOnce: true, sb: { auth: { onAuthStateChange: (f) => { heard = f; } } }, clearScreen: () => cleared++, guardAlerts() {}, render: () => renders++, keepAwake() {}, loadVendor: () => assert.fail('nobody to load for') });
  vm.runInContext(fn(vendor, 'setUser') + cut(vendor, 'sb.auth.onAuthStateChange(', '\nasync function forgotPassword'), ctx);
  heard('SIGNED_OUT', null);
  assert.deepEqual([state.user, state.vendor, state.orders.length, cleared, renders], [null, null, 0, 1, 1]);
});

const NOW = Date.parse('2026-12-27T20:00:00Z'), ago = (m) => new Date(NOW - m * 60000).toISOString();
test('due and late times come only from the order itself, and checkout time is called that', () => {
  const times = (o) => { const t = vm.runInContext(fn(vendor, 'orderTimes') + `orderTimes(o, ${NOW})`, vm.createContext({ o, Date })); return [t.started.replace(/\d+:\d\d\s[AP]M/, 'T'), t.due.replace(/\d+:\d\d\s[AP]M/, 'T'), t.late]; };
  const S = 'Checkout started T';
  assert.deepEqual(times({ status: 'placed', created_at: ago(33) }), [S, '', false], 'no waiting time is claimed');
  assert.deepEqual(times({ status: 'confirmed', created_at: ago(25), confirmed_at: ago(20), eta_minutes: 10 }), [S, '10 min late, due T', true]);
  assert.deepEqual(times({ status: 'confirmed', created_at: ago(90), confirmed_at: ago(85), eta_minutes: 10 }), [S, '1 h 15 min late, due T', true]);
  assert.deepEqual(times({ status: 'confirmed', created_at: ago(9), confirmed_at: ago(4), eta_minutes: 10 }), [S, 'Due T, in 6 min', false]);
  assert.deepEqual(times({ status: 'confirmed', created_at: ago(11), confirmed_at: ago(10), eta_minutes: 10 }), [S, 'Due T, now', false]);
  assert.deepEqual(times({ status: 'confirmed', created_at: ago(9), confirmed_at: null, eta_minutes: 10 }), [S, '', false], 'no promise is guessed');
  assert.deepEqual(times({ status: 'ready', created_at: ago(60), confirmed_at: ago(50), eta_minutes: 10 }), [S, '', false]);
});
test('a phone with a wrong clock uses the time in the server reply, when it can read it', async () => {
  for (const [date, want] of [[NOW - 45 * 60000, -45 * 60000], [NOW - 20000, 0], [null, undefined]]) {
    const state = {};
    class Clock extends Date { static now() { return NOW; } }
    const ctx = vm.createContext({ state, KEY: 'pub', Headers, Date: Clock, fetch: async () => ({ headers: new Headers(date ? { date: new Date(date).toUTCString() } : {}) }) });
    await vm.runInContext(fn(vendor, 'signedFetch') + `signedFetch('https://x/rest/v1/orders')`, ctx);
    assert.equal(state.clockGap, want);
  }
});
test('an unchanged order list is left alone, and any real change is drawn', () => {
  let now = NOW, writes = 0, html = '';
  const view = { style: {}, get innerHTML() { return html; }, set innerHTML(v) { html = v; writes++; list = {}; } };
  let list = null; // The list element is new after every write, as in a browser.
  class Clock extends Date { static now() { return now; } }
  const o = { id: 'a', status: 'confirmed', created_at: ago(12), confirmed_at: ago(5), eta_minutes: 10, total_cents: 1295, pickup_code: 'K7M2', refund_status: 'none', order_items: [{ quantity: 1, item_name_snapshot: 'Torta', notes: '' }] };
  const state = { user: {}, vendor: { status: 'approved', is_open: true }, screen: 'orders', ordersShown: 1, orders: [o], refunds: [] };
  const ctx = vm.createContext({ state, $: (id) => id === 'ordersList' ? list : view, keepTyped: () => () => {}, drawNotice() {}, loadOrdersOnce() {}, loadOrders() {}, clearInterval() {}, setInterval() {}, esc: String, money: String, Date: Clock });
  vm.runInContext(fn(vendor, 'orderTimes') + fn(vendor, 'render'), ctx);
  const drew = (change) => { change?.(); writes = 0; vm.runInContext('render()', ctx); return writes; };
  assert.deepEqual([drew(), drew(), drew()], [1, 0, 0]);
  assert.equal(drew(() => { o.order_items[0].notes = 'No onions'; }), 1); assert.match(html, /No onions/);
  assert.equal(drew(() => { o.refund_status = 'needs_review'; }), 1);
  assert.equal(drew(() => { state.refunds = [{ id: 'r', refund_status: 'pending', total_cents: 1 }]; }), 1);
  assert.equal(drew(() => { state.refunds = [{ id: 'r', refund_status: 'failed', total_cents: 1 }]; }), 1);
  assert.equal(drew(() => { state.refundsStale = true; }), 1);
  assert.equal(drew(() => { state.busy = { a: { step: 'Working…', what: 'Cancel', from: 'confirmed' } }; }), 1);
  assert.equal(drew(() => { state.busy.a.step = 'Not confirmed yet'; }), 1); assert.match(html, /Cancel again/);
  assert.equal(drew(() => { state.busy = {}; }), 1);
  assert.match(html, /in 5 min/);
  assert.equal(drew(() => { now += 60000; }), 1); assert.match(html, /in 4 min/);
  assert.equal(drew(() => { now += 6 * 60000; }), 1); assert.match(html, /order late.*2 min late/s);
  assert.equal(drew(), 0);
  assert.equal(drew(() => { o.status = 'ready'; }), 1);
  assert.equal(drew(() => { state.ordersStale = true; }), 1);
});

test('opening a reset link works: the login library calls us before the page has its state', async () => {
  const src = cut(vendor, 'const sb = supabase.createClient', '\n// Read synchronously') + '\nlet state = {};';
  let asked;
  const supabase = { createClient: (_, __, o) => { asked = o.global.fetch('https://x/auth/v1/user', { headers: {} }); return {}; } };
  vm.runInContext(src, vm.createContext({ supabase, SUPABASE_URL: '', KEY: 'pub', Headers, Date, fetch: async () => ({ ok: true, headers: new Headers() }) }));
  assert.equal((await asked).ok, true);
});
test('a used or expired reset link says so, and backing out of a reset goes through logout', () => {
  const failed = (hash) => vm.runInContext(cut(vendor, 'const LINK_FAILED', '\n') + ';LINK_FAILED', vm.createContext({ location: { hash, search: '' } }));
  assert.deepEqual([failed('#error=access_denied&error_code=otp_expired'), failed('#access_token=x&type=recovery'), failed('')], [true, false, false]);
  const view = { style: {} };
  const ctx = vm.createContext({ state: { linkFailed: true }, $: () => view, keepTyped: () => () => {}, drawNotice() {}, clearInterval() {} });
  vm.runInContext(fn(vendor, 'render') + 'render()', ctx);
  assert.match(view.innerHTML, /reset link has expired or was already used/);
  assert.match(fn(vendor, 'cancelRecovery'), /await logout\(\)/);
});

test('a break that could not end says so, and the failure is logged', async () => {
  const view = { style: {} }, vendorRow = { id: 'v', status: 'approved', is_open: true, orders_paused: true };
  const show = (agoMs) => { const ctx = vm.createContext({ state: { user: {}, screen: 'orders', orders: [], ordersShown: 1, vendor: { ...vendorRow, paused_until: new Date(Date.now() - agoMs).toISOString() } }, $: (id) => id === 'ordersList' ? null : view, keepTyped: () => () => {}, drawNotice() {}, loadOrdersOnce() {}, loadOrders() {}, clearInterval() {}, setInterval() {}, Date });
    try { vm.runInContext(fn(vendor, 'render') + 'render()', ctx); } catch (e) { if (!/drawn/.test(e.message)) throw e; } return view.innerHTML; };
  assert.match(show(-60000), /On break/); assert.match(show(5000), /On break/, 'reopening takes a moment');
  assert.match(show(20000), /break is over, but orders are still paused/); assert.doesNotMatch(show(20000), /On break/);
  const logs = [], state = { screen: 'menu', ordersSeq: 0, ordersShown: 0, refundsShown: 0, vendor: { ...vendorRow, paused_until: new Date(0).toISOString() } };
  const ctx = vm.createContext({ state, sb: answers(() => ({ data: [], error: null })), ORDER_COLS: '', $: () => ({}), Date, console: { error: (...a) => logs.push(a.join(' ')) }, updateVendor: async () => ({ message: 'offline' }), toast: assert.fail });
  await vm.runInContext(fn(vendor, 'loadOrders') + 'loadOrders()', ctx);
  assert.match(logs[0], /could not reopen orders: offline/);
});

test('approval shows up by itself, an unchanged truck is not redrawn, and an old answer never wins', async () => {
  const said = [], waiting = []; let draws = 0;
  const state = { user: { id: 'u' }, vendor: { id: 'v', status: 'pending' } }, document = { hidden: false };
  const q = new Proxy({}, { get: (_, k) => k === 'then' ? (ok) => waiting.push((data) => ok({ data, error: null })) : () => q });
  const ctx = vm.createContext({ state, document, sb: { from: () => q }, console: quiet, toast: (m) => said.push(m), render: () => draws++, keepAwake() {} });
  vm.runInContext(fn(vendor, 'loadVendor') + fn(vendor, 'refreshTruck'), ctx);
  const ask = (code = 'refreshTruck()') => vm.runInContext(code, ctx);
  let a = ask(); await null; waiting[0]({ id: 'v', status: 'pending' }); await a; assert.equal(draws, 0);
  a = ask(); await null; waiting[1]({ id: 'v', status: 'approved' }); await a;
  assert.deepEqual([draws, said.length, state.vendor.status], [1, 1, 'approved']);
  a = ask(); const b = ask('loadVendor()'); await null;
  waiting[3]({ id: 'v', status: 'approved', is_open: false }); await b;
  waiting[2]({ id: 'v', status: 'approved', is_open: true }); await a;
  assert.equal(state.vendor.is_open, false, 'the older answer is dropped');
  document.hidden = true; await ask(); state.leaving = 'x'; document.hidden = false; await ask();
  assert.equal(waiting.length, 4, 'nothing is asked while hidden or logging out');
});

// Push alerts on one phone. `rows` is what the server holds; `sub` is what the browser holds.
const phone = ({ user = { id: 'u' }, saved = {}, sub = true, reply, supported = true } = {}) => {
  const t = { saved, sent: [], logs: [], timers: [], unsubscribed: 0, state: { user, vendor: { id: 'v' } } };
  let n = 0;
  const make = () => { const endpoint = 'https://push.test/' + ++n; return { endpoint, toJSON: () => ({ endpoint }), unsubscribe: async () => { t.unsubscribed++; t.sub = null; return true; } }; };
  t.sub = sub ? make() : null;
  const reg = { pushManager: { getSubscription: async () => t.sub, subscribe: async () => (t.sub ??= make()) } };
  const from = (table) => { const ask = [table]; const q = new Proxy({}, { get: (_, k) => k === 'then' ? (ok, no) => { t.sent.push(ask); return Promise.resolve(reply ? reply(ask, t) : { data: [], error: null }).then(ok, no); } : (...a) => { ask.push(k, ...a); return q; } }); return q; };
  const window = { addEventListener() {}, ...(supported && { PushManager: 1 }) }, said = t.said = [];
  t.ctx = vm.createContext({ state: t.state, window, navigator: { serviceWorker: { getRegistration: async () => reg, ready: Promise.resolve(reg) } }, location: { protocol: 'https:' }, Notification: { permission: 'granted', requestPermission: async () => 'granted' },
    localStorage: { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = v; }, removeItem: (k) => { delete saved[k]; } }, sb: { from, auth: { storageKey: 'login' } }, b64ToU8: String, VAPID_PUBLIC: '', AbortController, setInterval() {}, render() {}, toast: (m) => said.push(m), alert: (m) => said.push(m),
    console: { error: (...a) => t.logs.push(a.join(' ')) }, setTimeout: (f) => t.timers.push(f), clearTimeout() {} });
  vm.runInContext(cut(vendor, '// Logging out ends the alerts', '// ---------- payouts'), t.ctx);
  t.run = (c) => vm.runInContext(c, t.ctx);
  return t;
};
test('logging out makes the server forget this phone only, and never waits long for it', async () => {
  let t = phone(); await t.run('forgetAlerts()');
  assert.deepEqual(t.sent, [['push_subscriptions', 'delete', 'eq', 'vendor_id', 'v', 'eq', 'endpoint', 'https://push.test/1', 'select', 'id', 'abortSignal', t.sent[0].at(-1)]]);
  assert.equal(t.unsubscribed, 0, 'the phone itself waits until the logout worked');
  t = phone({ reply: () => new Promise(() => {}) }); const done = t.run('forgetAlerts()'); await settle(); t.timers[0](); await done;
  assert.match(t.logs[0], /could not forget this phone: no answer/);
  t = phone({ reply: () => ({ error: { message: 'JWT expired' } }) }); await t.run('forgetAlerts()'); assert.match(t.logs[0], /JWT expired/);
  t = phone({ supported: false }); await t.run('forgetAlerts()'); assert.equal(await t.run('dropAlerts()'), true); assert.deepEqual([t.sent, t.logs], [[], []]);
  assert.match(fn(vendor, 'endLogin'), /dropAlerts\(\)/);
  assert.match(cut(vendor, 'sb.auth.onAuthStateChange(', '\nasync function forgotPassword'), /clearScreen\(\);\n  guardAlerts\(\)/); assert.match(fn(vendor, 'init'), /guardAlerts\(\)/);
});
test('alerts end when the login is gone or changes hands, and stay when only the signal is lost', async () => {
  const guard = async (opts) => { const t = phone(opts); t.run('guardAlerts()'); await settle(); return [t.unsubscribed, t.saved.bb_truck_login]; };
  assert.deepEqual(await guard({}), [0, 'u'], 'first time here');
  assert.deepEqual(await guard({ saved: { bb_truck_login: 'u', login: 'x' } }), [0, 'u']);
  assert.deepEqual(await guard({ user: null, saved: { bb_truck_login: 'u' } }), [1, undefined], 'login ended while the app was closed');
  assert.deepEqual(await guard({ user: null, saved: { bb_truck_login: 'u', login: 'x' } }), [0, 'u'], 'no signal to renew the login');
  assert.deepEqual(await guard({ user: { id: 'w' }, saved: { bb_truck_login: 'u', login: 'x' } }), [1, 'w'], 'another account');
  assert.deepEqual(await guard({ user: null }), [0, undefined], 'a phone no truck used, such as a student\'s');
  const t = phone({ user: null, saved: { bb_truck_login: 'u' } }); t.sub.unsubscribe = async () => false;
  t.run('guardAlerts()'); await settle(); assert.match(t.logs[0], /could not turn off/); assert.equal(t.saved.bb_truck_login, 'u', 'tried again next time');
});
test('My Truck says alerts are on only when the server lists this phone for this truck', async () => {
  const status = (opts) => phone(opts).run('alertsStatus()');
  assert.deepEqual([await status({ reply: () => ({ data: [{ id: 1 }] }) }), await status({ reply: () => ({ data: [] }) }), await status({ sub: false }), await status({ reply: () => ({ error: { message: 'Failed to fetch' } }) })], ['on', 'off', 'off', 'unknown']);
});
test('alerts turn on again after a logout, even if this phone is listed for the student app', async () => {
  let t = phone({ sub: false, reply: () => ({ error: null }) }); await t.run('enableAlerts()');
  assert.deepEqual([t.sent.length, t.said.length, !!t.sub], [1, 1, true]); assert.match(t.said[0], /ON/);
  t = phone({ reply: (_, t) => ({ error: t.sent.length === 1 ? { code: '42501', message: 'row-level security' } : null }) }); await t.run('enableAlerts()');
  assert.deepEqual([t.unsubscribed, t.sub.endpoint], [1, 'https://push.test/2']); assert.match(t.said[0], /ON/);
  t = phone({ sub: false, reply: (_, t) => { t.state.user = null; return { error: null }; } }); await t.run('enableAlerts()');
  assert.deepEqual([t.sub, t.said], [null, []], 'logged out while turning them on');
});
test('Decline and Cancel name the order and ask once; no sends nothing', async () => {
  const asked = [], sent = []; let yes = false;
  const state = { busy: { a: {} }, orders: [{ id: 'a', pickup_code: 'AB12', total_cents: 1296 }, { id: 'b', total_cents: 500, students: { full_name: 'Sam P' } }] };
  const ctx = vm.createContext({ state, confirm: (m) => { asked.push(m); return yes; }, toast() {}, console: quiet, stripeApi: async (body) => { sent.push(JSON.stringify(body)); throw new Error('no answer'); } });
  const run = (c) => vm.runInContext(c, ctx); run(fn(vendor, 'cancelOrder') + vendor.match(/const money = .*\n/)[0]);
  assert.equal(await run("cancelOrder('a')"), false); assert.equal(await run("cancelOrder('b', true)"), false);
  assert.deepEqual(asked, ["Decline order AB12 ($12.96)? The student is refunded, and this can't be undone.", "Cancel order for Sam P ($5.00)? The student is refunded, and this can't be undone."]);
  assert.deepEqual(sent, []);
  yes = true; assert.equal(await run("cancelOrder('a')"), 'unknown'); assert.equal(await run("cancelOrder('a')"), 'unknown');
  assert.equal(asked.length, 3, 'Decline again does not ask a second time');
  assert.deepEqual(sent, Array(2).fill('{"action":"cancel_order","order_id":"a"}'), 'the request is unchanged');
});
test('the break timer uses the corrected time on a phone whose clock is wrong', async () => {
  const gap = 20 * 60000, saves = [], state = { clockGap: gap, vendor: { id: 'v', orders_paused: true }, screen: 'menu', ordersSeq: 0, ordersShown: 0, refundsShown: 0 };
  const ctx = vm.createContext({ state, sb: answers(() => ({ data: [], error: null })), ORDER_COLS: '', $: () => ({}), Date, console: quiet, updateVendor: async (p) => { saves.push(p); }, closeBreak() {}, loadVendor: async () => {}, render() {}, toast() {} });
  const run = (c) => vm.runInContext(c, ctx); run(fn(vendor, 'startBreak') + fn(vendor, 'loadOrders'));
  await run('startBreak(15)');
  assert.ok(Math.abs(Date.parse(saves[0].paused_until) - Date.now() - gap - 15 * 60000) < 2000);
  const ends = async (ms) => { saves.length = 0; state.vendor = { id: 'v', orders_paused: true, paused_until: new Date(Date.now() + gap + ms).toISOString() }; await run('loadOrders()'); return saves.length; };
  assert.deepEqual([await ends(60000), await ends(-1000)], [0, 1]);
  assert.match(vendor, /const stuck = vd\.paused_until && Date\.now\(\) \+ \(state\.clockGap \|\| 0\)/);
});
test('a failed logout puts this phone back on the list, or says alerts may be off', async () => {
  const db = (rows, down = {}) => (ask) => { const w = ask[1]; if (down[w]) return { error: { message: 'Failed to fetch' } }; if (w === 'delete') { const data = rows.splice(0); return { data, error: null }; } if (w === 'select') return { data: rows.map((id) => ({ id })), error: null }; rows.push(ask[2].subscription.endpoint); return { error: null }; };
  const down = {}, rows = ['https://push.test/1'], t = phone({ reply: db(rows, down) });
  await t.run('forgetAlerts()'); assert.deepEqual(rows, []);
  t.state.leaving = 'Logging out…'; t.run('guardAlerts()'); await settle(); assert.deepEqual(rows, [], 'not while still logging out');
  t.state.leaving = 'Not logged out yet'; t.run('guardAlerts()'); await settle();
  assert.deepEqual([rows, t.saved.bb_alerts_cut, !!t.state.alertsCut], [['https://push.test/1'], undefined, false]);
  await t.run('forgetAlerts()'); down.insert = true; t.run('guardAlerts()'); await settle();
  assert.match(t.state.alertsCut, /^Order alerts are off on this phone/); assert.equal(t.saved.bb_alerts_cut, 'u');
  await t.run('forgetAlerts()'); assert.equal(t.saved.bb_alerts_cut, 'u', 'a second try finds no row but still owes one');
  down.insert = false; t.run('guardAlerts()'); await settle(); assert.deepEqual([rows.length, t.state.alertsCut, t.saved.bb_alerts_cut], [1, '', undefined], 'fixed when signal is back');
  const none = phone({ reply: db([]) }); await none.run('forgetAlerts()'); assert.equal(none.saved.bb_alerts_cut, undefined, 'alerts that were never on are not turned on');
  assert.match(vendor, /function stayLoggedIn\(\).*guardAlerts\(\)/);
  const lost = phone({ reply: () => ({ error: { message: 'Failed to fetch' } }) }); await lost.run('forgetAlerts()'); lost.run('guardAlerts()'); await settle(); assert.match(lost.state.alertsCut, /may be off/, 'nobody knows if the server got it');
  assert.equal(vendor.split('${state.alertsCut}</b>').length, 3, 'said on the failed-logout screen and on Orders');
});
test('alerts that could not be removed are said out loud and tried again, and never cost a wanted one', async () => {
  const t = phone({ user: null, saved: { bb_truck_login: 'u' }, reply: () => ({ error: null }) }), real = t.sub.unsubscribe;
  t.sub.unsubscribe = async () => { throw new Error('push service down'); };
  t.run('guardAlerts()'); await settle(); assert.equal(t.state.alertsStuck, true);
  t.sub.unsubscribe = () => new Promise(() => {}); t.run('guardAlerts()'); await settle(); t.timers.at(-1)(); await settle(); assert.equal(t.run('dropping'), null, 'a browser that never answers does not block');
  t.sub.unsubscribe = real; t.run('guardAlerts()'); await settle(); assert.deepEqual([t.state.alertsStuck, t.sub, t.saved.bb_truck_login], [false, null, undefined]);
  for (const id of ['u', 'w']) {
    const p = phone({ user: null, saved: { bb_truck_login: 'u' }, reply: () => ({ error: null }) }); p.sub.unsubscribe = async () => false;
    p.run('guardAlerts()'); await settle(); assert.equal(p.state.alertsStuck, true);
    p.state.user = { id }; p.run('guardAlerts()'); await settle(); assert.equal(p.state.alertsStuck, id === 'w', 'another truck is still told');
    await p.run('enableAlerts()'); let cut = 0; p.sub.unsubscribe = async () => { cut++; return true; };
    p.run('guardAlerts()'); await settle(); assert.deepEqual([cut, p.state.alertsStuck, p.saved.bb_truck_login], [0, false, id]);
  }
  assert.equal(vendor.split('state.alertsStuck ? STUCK_ALERTS').length, 3, 'said on sign-in and on Orders');
});
// One truck row list, and a browser whose answers are released by hand.
const races = (user = { id: 'u' }) => {
  const rows = ['https://push.test/1'], down = {}, t = phone({ user: null, saved: { bb_truck_login: 'u' }, reply: (ask) => {
    const w = ask[1]; if (down[w]) return { error: { message: 'Failed to fetch' } };
    if (w === 'select') return { data: rows.filter((e) => ask.includes(e)).map((id) => ({ id })), error: null };
    const e = ask[2].subscription.endpoint; if (!rows.includes(e)) rows.push(e); return { error: null };
  } });
  const back = async () => { t.run(cut(vendor, 'function setUser(', '// The last person')); t.ctx.loadedOnce = true; t.ctx.who = user; t.run('setUser(who); state.vendor = { id: "v" }; guardAlerts()'); await settle(); };
  const timeout = async () => { t.timers.at(-1)(); await settle(); };
  const slowUnsubscribe = () => { const real = t.sub.unsubscribe; let land; t.sub.unsubscribe = () => new Promise((r) => { land = async () => { await real(); r(true); await settle(); }; }); return () => land(); };
  const slowLookup = () => { const p = t.ctx.navigator.serviceWorker, real = p.getRegistration, held = []; p.getRegistration = () => new Promise((r) => held.push(r)); return async () => { p.getRegistration = real; held.splice(0).forEach(async (r) => r(await real())); await settle(); }; };
  return { t, rows, down, back, timeout, slowUnsubscribe, slowLookup };
};
test('a removal overtaken by a new login or by turning alerts on never removes the wanted one', async () => {
  for (const late of [true, false]) for (const enable of [true, false]) {
    const { t, back, timeout, slowLookup } = races(), answer = slowLookup();
    t.run('guardAlerts()'); await settle(); if (late) await timeout();
    await back(); if (enable) { const on = t.run('enableAlerts()'); await answer(); await on; }
    await answer(); await settle();
    assert.deepEqual([t.unsubscribed, !!t.sub, t.state.alertsCut || ''], [0, true, ''], 'late ' + late + ', enable ' + enable);
  }
  const { t, rows, slowLookup } = races(), answer = slowLookup(); t.state.user = { id: 'u' };
  const gone = t.run('forgetAlerts()'); await settle(); t.timers.at(-1)(); await gone; await answer();
  assert.deepEqual([rows.length, t.sent.length], [1, 0], 'a late lookup deletes no row');
  const now = races({ id: 'w' }), reply = now.slowLookup(); now.t.state.user = { id: 'u' };
  const early = now.t.run('forgetAlerts()'); await settle(); await now.back(); await reply(); await early;
  assert.deepEqual([now.rows.length, now.t.sent.filter((x) => /delete/i.test(JSON.stringify(x))).length], [1, 0], 'another account signing in during the lookup keeps its row');
});
test('an unsubscribe that lands after the time limit is noticed, and the truck is told', async () => {
  for (const enable of [true, false]) {
    const { t, back, timeout, slowUnsubscribe } = races(), land = slowUnsubscribe();
    t.run('guardAlerts()'); await settle(); await timeout(); assert.equal(t.state.alertsStuck, true);
    await back(); if (enable) await t.run('enableAlerts()'); assert.equal(t.state.alertsCut || '', '');
    await land(); await settle();
    assert.equal(t.sub, null); assert.match(t.state.alertsCut, /^Order alerts are off/); assert.equal(t.saved.bb_alerts_cut, 'u');
    await t.run('enableAlerts()'); assert.deepEqual([!!t.sub, t.state.alertsCut, t.saved.bb_alerts_cut], [true, '', undefined], 'the button works');
  }
  const other = races({ id: 'w' }), land = other.slowUnsubscribe();
  other.t.run('guardAlerts()'); await settle(); await other.timeout(); await other.back(); await land(); await settle();
  assert.deepEqual([other.t.sub, other.t.state.alertsCut], [null, ''], 'another truck that never had alerts here is not warned');
});
test('the same truck back after only its row was deleted gets the row again, or is told', async () => {
  for (const fails of [false, true]) {
    const { t, rows, down, back } = races(); rows.length = 0; t.saved.bb_alerts_cut = 'u'; t.sub.unsubscribe = async () => { throw new Error('push service down'); };
    t.run('guardAlerts()'); await settle(); assert.deepEqual([t.state.alertsStuck, t.saved.bb_alerts_cut], [true, 'u']);
    down.insert = fails; await back();
    if (!fails) assert.deepEqual([rows.length, t.state.alertsCut, t.saved.bb_alerts_cut], [1, '', undefined]);
    else { assert.match(t.state.alertsCut, /^Order alerts are off/); assert.equal(t.saved.bb_alerts_cut, 'u'); }
  }
});

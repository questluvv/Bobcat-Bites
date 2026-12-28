import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const page = readFileSync(new URL('../vendor_app.html', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const cut = (from, to) => { const a = page.indexOf(from), b = page.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return page.slice(a, b); };
const setup = (screen, extra = {}) => {
  const timers = [], loads = [];
  const el = { style: {}, classList: { add() {}, remove() {} }, innerHTML: '' };
  const ctx = vm.createContext({ $: () => el, esc: String, clearInterval: (id) => { if (timers[id - 1]) timers[id - 1] = null; }, setInterval: (fn, ms) => timers.push([fn, ms]),
    loadOrders: () => loads.push(1), loadMenu() {}, fillPayoutCard() {}, alertsStatus: async () => "on", ORDER_COLS: "", Date, console,
    document: { querySelectorAll: () => [], hidden: false, addEventListener: (_, fn) => { ctx.onVisible = fn; } },
    state: { user: { id: 'u' }, vendor: { id: 'v', name: 'T', status: 'approved', is_open: true }, screen, orders: [], refunds: [], menu: [], ...extra } });
  vm.runInContext(cut('function go(screen)', '\ninit();'), ctx);
  return { ctx, timers, loads };
};
const draw = (ctx) => vm.runInContext('render()', ctx);

for (const screen of ['orders', 'menu', 'truck']) test(`new orders are checked every 8 seconds on the ${screen} tab`, () => {
  const { ctx, timers, loads } = setup(screen);
  draw(ctx);
  assert.equal(loads.length, 1);
  assert.deepEqual(timers.map(([, ms]) => ms), [8000]);
  timers[0][0]();
  assert.equal(loads.length, 2);
});
test('signed out and password reset screens never check for orders', () => {
  for (const extra of [{ user: null }, { recovery: true }]) {
    const { ctx, timers, loads } = setup('orders', extra);
    draw(ctx);
    assert.equal(timers.length + loads.length, 0);
  }
});
test('returning to the page checks at once, but only when signed in', () => {
  const listener = cut('document.addEventListener("visibilitychange"', '\n\n// PWA');
  for (const [extra, hidden, want] of [[{}, false, 1], [{}, true, 0], [{ user: null }, false, 0], [{ recovery: true }, false, 0]]) {
    const { ctx, loads } = setup('menu', extra);
    vm.runInContext(listener, ctx);
    ctx.document.hidden = hidden;
    ctx.onVisible();
    assert.equal(loads.length, want);
  }
});
test('drawing the page again never leaves two timers running', () => {
  const { ctx, timers } = setup('menu');
  for (let i = 0; i < 4; i++) draw(ctx);
  assert.equal(timers.filter(Boolean).length, 1);
});
test('opening the Orders tab checks at once', () => {
  const { ctx, loads } = setup('menu');
  draw(ctx);
  vm.runInContext(`go('orders')`, ctx);
  assert.equal(loads.length, 2);
});

// The real loadOrders, with replies released by hand.
const loader = (over = {}) => {
  const waiting = [], draws = [], badge = {};
  const state = { screen: 'orders', vendor: { id: 'v' }, orders: [], refunds: [], ordersSeq: 0, ordersShown: 0, refundsShown: 0, ...over };
  const from = () => { const q = new Proxy({}, { get: (_, k) => k === 'then' ? (ok) => waiting.push((data, error = null) => ok({ data, error })) : () => q }); return q; };
  const ctx = vm.createContext({ state, sb: { from }, ORDER_COLS: '', render: () => draws.push(1), $: () => badge, Date, console: { error() {} } });
  vm.runInContext(cut('async function loadOrders()', '\n}\n') + '\n}', ctx);
  return { state, waiting, draws, badge, load: () => vm.runInContext('loadOrders()', ctx) };
};
const settle = () => new Promise((r) => setImmediate(r));
const order = (id) => [{ id, status: 'placed' }];

test('a slow older reply never replaces a newer list of orders or refunds', async () => {
  const { state, waiting, load } = loader();
  load(); const b = load(); await settle();
  waiting[1](order('new')); await settle(); // b's orders
  waiting[2]([{ id: 'new-refund' }]); await b;
  waiting[0]([]); await settle(); // a's orders arrive last
  assert.deepEqual([state.orders[0].id, state.refunds[0].id, waiting.length], ['new', 'new-refund', 3]);
  load(); const d = load(); await settle();
  waiting[3](order('c')); await settle(); waiting[4](order('d')); await settle();
  waiting[6]([{ id: 'd-refund' }]); await d;
  waiting[5]([{ id: 'c-refund' }]); await settle();
  assert.deepEqual([state.orders[0].id, state.refunds[0].id], ['d', 'd-refund']);
});
test('an older failure does not mark a newer good list as out of date', async () => {
  const { state, waiting, load } = loader();
  const a = load(), b = load(); await settle();
  waiting[1](order('new')); await settle(); waiting[2]([]); await b;
  waiting[0](null, { message: 'timeout' }); await a;
  assert.equal(state.ordersStale, false);
});
test('password reset neither starts a check nor accepts a late reply', async () => {
  const blocked = loader({ recovery: true });
  blocked.load(); await settle();
  assert.equal(blocked.waiting.length, 0);
  const { state, waiting, draws, load } = loader();
  load(); await settle();
  state.recovery = true; waiting[0](order('late')); await settle();
  assert.deepEqual([state.orders.length, draws.length], [0, 0]);
});
test('a new order updates the badge without redrawing Menu or My Truck, so typing is kept', async () => {
  for (const [screen, want] of [['menu', 0], ['truck', 0], ['orders', 1]]) {
    const { waiting, draws, badge, load } = loader({ screen });
    const a = load(); await settle(); waiting[0](order('x')); await settle(); waiting[1]([]); await a;
    assert.match(badge.innerHTML, />1</);
    assert.equal(draws.length, want);
  }
});

test('an empty kitchen is only claimed after a good load', () => {
  const show = (extra) => {
    const { ctx } = setup('orders', { ordersShown: 1, ...extra });
    draw(ctx);
    return vm.runInContext('$().innerHTML', ctx);
  };
  assert.equal(show({}).match(/Nothing here/g).length, 3);
  for (const bad of [{ ordersStale: true }, { ordersStale: true, ordersShown: 0 }, { ordersShown: 0 }]) assert.doesNotMatch(show(bad), /Nothing here/);
  assert.equal(show({ ordersStale: true }).match(/There may be orders you can't see/g).length, 3);
});
test('an older refund failure does not mark a newer good refund list as out of date', async () => {
  const { state, waiting, load } = loader();
  load(); await settle(); waiting[0](order('a')); await settle(); // first check, refunds still waiting
  load(); await settle(); waiting[2](order('b')); await settle();
  waiting[3]([{ id: 'good' }]); await settle();
  waiting[1](null, { message: 'timeout' }); await settle();
  assert.deepEqual([state.refundsStale, state.refunds[0].id], [false, 'good']);
});
test('a password reset during the refund request drops its reply', async () => {
  const { state, waiting, draws, load } = loader();
  load(); await settle(); waiting[0](order('a')); await settle();
  state.recovery = true; waiting[1]([{ id: 'late' }]); await settle();
  assert.deepEqual([state.refunds.length, draws.length], [0, 0]);
});
test('the badge still counts the newer list after an older reply is dropped', async () => {
  const { waiting, badge, load } = loader();
  load(); load(); await settle();
  waiting[1]([{ id: 'x', status: 'placed' }, { id: 'y', status: 'placed' }]); await settle(); waiting[2]([]); await settle();
  waiting[0]([]); await settle();
  assert.match(badge.innerHTML, />2</);
});

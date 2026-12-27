import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const page = readFileSync(new URL('../vendor_app.html', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const cut = (from, to) => { const a = page.indexOf(from), b = page.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return page.slice(a, b); };
const setup = (screen, extra = {}) => {
  const timers = [], loads = [];
  const el = { style: {}, classList: { add() {}, remove() {} }, innerHTML: '' };
  const ctx = vm.createContext({ $: () => el, esc: String, clearInterval() {}, setInterval: (fn, ms) => timers.push([fn, ms]),
    loadOrders: () => loads.push(1), loadMenu() {}, renderPayoutCard() {}, console,
    document: { querySelectorAll: () => [], hidden: false, addEventListener: (_, fn) => { ctx.onVisible = fn; } },
    state: { user: { id: 'u' }, vendor: { id: 'v', name: 'T', status: 'approved', is_open: true }, screen, orders: [], refunds: [], menu: [], ...extra } });
  vm.runInContext(cut('function go(screen)', '\ninit();'), ctx);
  return { ctx, timers, loads };
};
const draw = (ctx) => { try { vm.runInContext('render()', ctx); } catch (e) { if (e.name !== 'ReferenceError') throw e; } }; // later page helpers are not loaded here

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

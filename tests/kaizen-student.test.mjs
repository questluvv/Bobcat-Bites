import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const cut = (from, to) => { const a = page.indexOf(from), b = page.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return page.slice(a, b); };
const settle = () => new Promise((r) => setImmediate(r));
// The real student page script, with a fake page, storage and network. Menu replies are released by hand.
function app({ store = {}, search = '', over = {} } = {}) {
  const saved = new Map(Object.entries({ bb_device_key: 'fixture-device-key', ...store })), els = {}, waiting = [], sent = [], logs = [];
  const el = (id) => els[id] ??= { id, value: '', innerHTML: '', style: {}, classList: { add() {}, remove() {} }, querySelector: () => null, contains: () => false, focus() {}, setAttribute() {} };
  const from = (table) => { let id; const q = new Proxy({}, { get: (_, k) => k === 'then'
    ? (ok) => table === 'vendors' && id && ctx.vendorOne ? ctx.vendorOne().then(ok) : table === 'vendors' ? (ctx.asked++, ok({ data: ctx.vendors, error: ctx.outage || null })) : waiting.push({ id, reply: (data, error = null) => ok({ data, error }) })
    : (col, v) => { if (k === 'eq' && ['vendor_id', 'id'].includes(col)) id = v; return q; } }); return q; };
  const ctx = vm.createContext({ vendors: ['a', 'b'].map((id) => ({ id, name: id, is_open: true, orders_paused: false, accepts_cards: true })), outage: null, asked: 0,
    supabase: { createClient: () => ({ from }) }, crypto, URLSearchParams, AbortSignal, setTimeout: (fn, ms) => (ctx.timers.push([fn, ms]), 1), timers: [], clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    console: { info() {}, warn() {}, error: (...a) => logs.push(a.join(' ')) }, history: { replaceState() {} }, navigator: { userAgent: '' }, scrollTo() {}, confirm: () => true, matchMedia: () => ({ matches: true }),
    location: { hash: '', search, origin: 'http://localhost', hostname: 'localhost', protocol: 'http:', pathname: '/', reload: () => ctx.reloads++ }, reloads: 0, listeners: {}, fetch: async (url, o) => {
      const body = JSON.parse(o.body); sent.push(body);
      if (body.action === 'my_orders') { if (ctx.ordersReply) return ctx.ordersReply(); return new Promise(() => {}); }
      if (body.action === 'student_cancel_order') return ctx.cancelReply();
      if (body.action === 'create_checkout' && ctx.checkoutReply) return ctx.checkoutReply(body);
      return Response.json(body.action === 'status' ? { enabled: true } : { url: 'https://checkout.example/x', order_id: 'order-1' }); },
    localStorage: { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => { if (ctx.full?.(k)) throw new Error('QuotaExceededError'); saved.set(k, String(v)); }, removeItem: (k) => saved.delete(k) },
    document: { getElementById: el, createElement: () => el('new'), querySelectorAll: () => [], addEventListener() {}, body: { appendChild() {}, children: [] }, activeElement: null }, ...over });
  ctx.window = ctx; ctx.addEventListener = (k, f) => { ctx['on_' + k] = f; (ctx.listeners[k] ??= []).push(f); };
  vm.runInContext(page.match(/<script>([\s\S]*)<\/script>/)[1], ctx);
  const run = (code) => vm.runInContext(code, ctx);
  return { ctx, run, waiting, sent, logs, saved, view: () => els.view.innerHTML, pays: () => sent.filter((b) => b.action === 'create_checkout') };
}
const item = (id, price_cents = 900, extra = {}) => ({ id, name: 'Item ' + id, price_cents, default_prep_minutes: 5, category: 'main', menu_item_variants: [], menu_item_modifiers: [], ...extra });

test('a truck never shows another truck\'s menu, even when replies arrive late', async () => {
  const { run, waiting, view } = app(); await settle();
  run(`openTruck('a')`); await settle(); waiting[0].reply([item('burger')]); await settle();
  assert.match(view(), /Item burger/);
  run(`openTruck('b')`); await settle();
  assert.match(view(), /Loading menu/); assert.doesNotMatch(view(), /Item burger/);
  run(`openTruck('a')`); await settle(); run(`openTruck('b')`); await settle();
  waiting[3].reply([item('taco')]); await settle(); waiting[2].reply([item('burger')]); await settle();
  assert.match(view(), /Item taco/); assert.doesNotMatch(view(), /Item burger/);
});
test('a failed menu says so and can be retried; an empty menu is not "loading"', async () => {
  const { run, waiting, view, logs } = app(); await settle();
  run(`openTruck('a')`); await settle(); waiting[0].reply(null, { message: 'timeout' }); await settle();
  assert.match(view(), /Couldn't load this menu/); assert.match(view(), /Try again/); assert.match(logs.join(), /menu load failed: timeout/);
  run('loadMenu()'); await settle(); waiting[1].reply([]); await settle();
  assert.match(view(), /Nothing on this menu right now/); assert.doesNotMatch(view(), /Loading menu/);
});

test('"No orders yet" is only said after a good load', async () => {
  const { ctx, run, view } = app({ search: '?paid=1' }); await settle();
  assert.match(view(), /Loading your orders/); assert.doesNotMatch(view(), /No orders yet/);
  ctx.ordersReply = () => Response.json({ error: 'outage' }, { status: 500 }); await run('loadOrders()');
  assert.match(view(), /don't pay again/); assert.doesNotMatch(view(), /No orders yet/);
  ctx.ordersReply = () => Response.json({ orders: [] }); await run('loadOrders()');
  assert.match(view(), /No orders yet/);
});
test('a failed truck list never says there are no trucks, and keeps the last good list', async () => {
  const { ctx, run, view } = app(); await settle();
  ctx.outage = { message: 'offline' }; ctx.asked = 0; await run('loadTrucks()');
  assert.equal(ctx.asked, 1);
  assert.equal(run('state.trucks.length'), 2); assert.equal(run('hasAcceptsCards && hasPausedUntil'), true);
  ctx.outage = { message: 'no column', code: '42703' }; ctx.asked = 0; await run('loadTrucks()'); assert.equal(ctx.asked, 3);
  run('state.trucks = []; render()');
  assert.match(view(), /Couldn’t load trucks/); assert.doesNotMatch(view(), /No town trucks listed|No menu yet/);
  ctx.outage = null; ctx.vendors = []; await run('loadTrucks()');
  assert.match(view(), /No town trucks listed/);
});

async function atCheckout(a = app()) {
  await settle(); a.run(`openTruck('a')`); await settle(); a.waiting[0].reply([item('x', 1500), item('y', 700)]); await settle();
  a.run(`setQty('x', 1); setQty('y', 1); setQty('y', 1); state.screen = 'checkout'; render(); $('s_name').value = 'Fixture'`);
  return a;
}
test('a raised price stops once with the exact new total, then pays', async () => {
  const a = await atCheckout(), menu = [item('x', 1600), item('y', 700)];
  assert.equal(a.run('cartTotal()'), 2900);
  let p = a.run('checkThenPay()'); await settle(); a.waiting[1].reply(menu); await p;
  assert.equal(a.pays().length, 0); assert.equal(a.run('cartTotal()'), 3000);
  assert.match(a.view(), /Item x is now \$16\.00\. It was \$15\.00\./); assert.match(a.view(), /Pay \$30\.00 with card/);
  p = a.run('checkThenPay()'); await settle(); a.waiting[2].reply(menu); await p;
  assert.deepEqual(a.pays().map((b) => b.items), [[{ menu_item_id: 'x', modifier_ids: [], quantity: 1 }, { menu_item_id: 'y', modifier_ids: [], quantity: 2 }]]);
});
test('a sold-out item is named and removed before paying', async () => {
  const a = await atCheckout();
  const p = a.run('checkThenPay()'); await settle(); a.waiting[1].reply([item('y', 700)]); await p;
  assert.equal(a.pays().length, 0); assert.equal(a.run('cartTotal()'), 1400); assert.match(a.view(), /Item x is no longer available/);
});
test('a failed or slow menu check never blocks paying, and a second tap sends nothing extra', async () => {
  const a = await atCheckout();
  const p = a.run('checkThenPay()'); a.run('checkThenPay()'); await settle();
  assert.equal(a.waiting.length, 2); a.waiting[1].reply(null, { message: 'outage' }); await p;
  assert.equal(a.pays().length, 1); assert.match(a.logs.join(), /menu check skipped: outage/);
  const b = await atCheckout(), q = b.run('checkThenPay()'); await settle();
  b.ctx.timers.find(([, ms]) => ms === 4000)[0](); await q;
  assert.equal(b.pays().length, 1);
});
test('leaving checkout during the check does not open the payment page', async () => {
  const a = await atCheckout(), p = a.run('checkThenPay()'); await settle();
  a.run(`state.screen = 'menu'; render()`); a.waiting[1].reply([item('x', 1500), item('y', 700)]); await p;
  assert.equal(a.pays().length, 0);
});
test('a changed size or topping is matched exactly', () => {
  const { run } = app();
  const pizza = (whole, mod) => item('p', 1, { menu_item_variants: [{ id: 'w', label: 'Whole', price_cents: whole, sort: 1 }], menu_item_modifiers: mod ? [{ id: 'm', label: 'Ham', price_cents: mod, sort: 1 }] : [] });
  const match = (menu) => { run(`state.cart = [{ menu_item_id: 'p', variant_id: 'w', modifier_ids: ['m'], name: 'Pizza', unit: 3200, qty: 1 }]`); return [run(`matchCart(${JSON.stringify(menu)})`).length, run('cartTotal()')]; };
  assert.deepEqual(match([pizza(3000, 200)]), [0, 3200]);
  assert.deepEqual(match([pizza(3000, 250)]), [1, 3250]);
  assert.deepEqual(match([pizza(3000)]), [1, 0]);
});

const menuA = [item('x', 1500), item('y', 700)];
test('reopening the same truck keeps the cart; another truck or a paid key does not', async () => {
  const reopen = async (id, before = '') => { const a = await atCheckout(); a.run(`${before}; go('trucks'); openTruck('${id}')`); await settle(); a.waiting[1].reply(menuA); await settle(); return a.run('cartTotal()'); };
  assert.equal(await reopen('a'), 2900);
  assert.equal(await reopen('b'), 0);
  assert.equal(await reopen('a', `localStorage.removeItem('bb_checkout_key')`), 0); // The server said that order was paid.
});
test('leaving Stripe without paying brings the cart back with the same checkout key', async () => {
  const a = await atCheckout(), p = a.run('checkThenPay()'); await settle(); a.waiting[1].reply(menuA); await p;
  const back = async (change = () => {}, search = '?pay_cancelled=1') => { const store = Object.fromEntries(a.saved); change(store); const b = app({ store, search }); await settle(); await settle(); b.waiting[0]?.reply([item('x', 1600), item('y', 700)]); await settle(); return b; };
  const b = await back();
  assert.deepEqual([b.run('state.screen'), b.run('cartTotal()'), b.run('state.checkoutKey')], ['checkout', 3000, a.pays()[0].checkout_key]);
  assert.match(b.view(), /Item x is now \$16\.00/);
  for (const change of [(s) => { s.bb_checkout_key = 'another-key'; }, (s) => { delete s.bb_checkout_key; }, (s) => { delete s.bb_cart; }, (s) => { s.bb_cart = '{'; },
    (s) => { s.bb_cart = JSON.stringify({ ...JSON.parse(s.bb_cart), at: Date.now() - 3600001 }); }]) assert.deepEqual([(await back(change)).run('state.screen'), (await back(change)).run('state.cart.length')], ['trucks', 0]);
  assert.equal((await back(undefined, '?paid=1')).saved.has('bb_cart'), false);
});
test('the browser Back button never leaves Pay stuck', async () => {
  const a = await atCheckout(); a.run(`$('view').innerHTML = 'Placing…'`);
  a.ctx.ordersReply = () => Response.json({ orders: [] });
  a.ctx.on_pageshow({ persisted: true }); await settle(); await settle();
  assert.match(a.view(), /Pay \$29\.00 with card/);
});

// --- After review: several tabs, late replies and full storage ---
const replyWith = (...orders) => () => Response.json({ orders });
const paid = { id: 'order-1', status: 'placed', refund_status: 'none', total_cents: 2900, created_at: 0 };
const payBtn = (a) => a.view().match(/<button class="primary" type="submit"[^>]*>[^<]*/)?.[0] ?? '';
async function payNow(a, menu = menuA) { const n = a.waiting.length, p = a.run('checkThenPay()'); await settle(); a.waiting[n].reply(menu); await p; }
const later = () => { let go; const p = new Promise((r) => { go = r; }); return [p, go]; };

test('orders: an outage after an empty list no longer says "No orders yet"', async () => {
  const a = app({ search: '?paid=1' }); await settle();
  a.ctx.ordersReply = replyWith(); await a.run('loadOrders()'); assert.match(a.view(), /No orders yet/);
  a.ctx.ordersReply = () => Response.json({ error: 'x' }, { status: 500 }); await a.run('loadOrders()');
  assert.doesNotMatch(a.view(), /No orders yet/); assert.match(a.view(), /don't pay again/);
});
test('orders: a late older reply or failure never replaces a newer list', async () => {
  for (const late of [Response.json({ orders: [] }), Response.json({ error: 'x' }, { status: 500 })]) {
    const a = app({ search: '?paid=1' }); await settle();
    const [slow, release] = later();
    a.ctx.ordersReply = () => slow; const old = a.run('loadOrders()');
    a.ctx.ordersReply = replyWith(paid); await a.run('loadOrders()');
    release(late); await old;
    assert.deepEqual([a.run('state.orders.length'), a.run('state.ordersStale')], [1, false]);
  }
});
test('old iPhones: menus and orders load without AbortSignal.timeout, and still time out', async () => {
  class Old extends AbortSignal {} Object.defineProperty(Old, 'timeout', { value: undefined, writable: true });
  const a = app({ over: { AbortSignal: Old, AbortController } }); await settle();
  a.ctx.ordersReply = replyWith(paid); await a.run('loadOrders()'); assert.equal(a.run('state.orders.length'), 1);
  a.run(`openTruck('a')`); await settle(); a.waiting[0].reply(menuA); await settle(); assert.match(a.view(), /Item x/);
  a.run('globalThis.sig = AbortSignal.timeout(1234)'); assert.equal(a.run('sig.aborted'), false);
  a.ctx.timers.find(([, ms]) => ms === 1234)[0](); assert.equal(a.run('sig.aborted'), true);
});
test('a late status reply for one truck never replaces the truck now open', async () => {
  const a = await atCheckout(); const [slow, release] = later();
  a.ctx.vendorOne = () => slow; const p = a.run('refreshTruck()'); await settle();
  a.run(`go('trucks'); openTruck('b')`); release({ data: { id: 'a', name: 'a', is_open: true } }); await p;
  assert.equal(a.run('state.truck.id'), 'b');
});
test('leaving checkout cancels a price check, even after coming straight back', async () => {
  for (const [what, id] of [[`state.screen = 'menu'; render(); state.screen = 'checkout'; render()`, 'a'], [`state.screen = 'menu'; render(); setQty('x', 1); state.screen = 'checkout'; render()`, 'a']]) {
    const a = await atCheckout(), p = a.run('checkThenPay()'); await settle();
    a.run(what); a.waiting[1].reply(menuA); await p; assert.equal(a.pays().length, 0, what);
    await payNow(a); assert.equal(a.pays().length, 1, 'a new tap still works'); assert.equal(a.pays()[0].vendor_id, id);
  }
});
test('nothing can change the cart or pay again while the payment page is opening', async () => {
  const a = await atCheckout(); const [slow, release] = later(); a.ctx.checkoutReply = () => slow;
  const p = a.run('checkThenPay()'); await settle(); a.waiting[1].reply(menuA); await settle();
  assert.equal(a.pays().length, 1);
  a.run(`checkThenPay(); state.screen = 'menu'; render(); setQty('x', 1); openTruck('b'); state.screen = 'checkout'; render()`); await settle();
  assert.deepEqual([a.waiting.length, a.run('cartTotal()'), a.run('state.truck.id')], [2, 2900, 'a']); assert.match(payBtn(a), /disabled/);
  release(Response.json({ error: 'Something went wrong' }, { status: 400 })); await p;
  await payNow(a); assert.equal(a.pays().length, 2);
});
test('full storage: the cart is not saved, but Pay still reaches Stripe', async () => {
  const a = await atCheckout(); a.ctx.full = (k) => k === 'bb_cart'; await payNow(a);
  assert.equal(a.pays().length, 1); assert.match(a.logs.join(), /cart.*not saved/i);
});
test('coming Back from Stripe keeps Pay off until the server has answered', async () => {
  const back = async (reply) => { const a = await atCheckout(); await payNow(a); a.ctx.ordersReply = reply; a.ctx.on_pageshow({ persisted: true }); assert.match(payBtn(a), /disabled/);
    const n = a.pays().length; await a.run('checkThenPay()'); assert.equal(a.pays().length, n); await settle(); await settle(); return a; };
  const unpaid = await back(replyWith({ ...paid, status: 'pending_payment' }));
  assert.match(payBtn(unpaid), /Pay \$29\.00/); assert.doesNotMatch(payBtn(unpaid), /disabled/);
  const done = await back(replyWith(paid)); assert.deepEqual([done.run('state.screen'), done.run('state.cart.length')], ['orders', 0]);
  const expired = await back(replyWith({ ...paid, status: 'cancelled' })); assert.doesNotMatch(payBtn(expired), /disabled/);
  const down = await back(() => Response.json({ error: 'x' }, { status: 500 })), key = down.pays()[0].checkout_key;
  assert.match(down.view(), /can't confirm whether you already paid/); assert.match(down.view(), /Check again/); assert.match(payBtn(down), /disabled/);
  down.ctx.ordersReply = replyWith({ ...paid, status: 'pending_payment' }); await down.run('checkPaid()'); await payNow(down);
  assert.deepEqual(down.pays().map((b) => b.checkout_key), [key, key]);
});
test('a cart brought back after leaving Stripe also waits for the server', async () => {
  const a = await atCheckout(); await payNow(a);
  const b = app({ store: Object.fromEntries(a.saved), search: '?pay_cancelled=1' }); await settle(); await settle(); b.waiting[0].reply(menuA); await settle();
  assert.equal(b.run('state.screen'), 'checkout'); assert.match(payBtn(b), /disabled/);
});
test('a cart left open for hours: paying after another tab paid asks first, and "no" sends nothing more', async () => {
  for (const yes of [false, true]) {
    const a = await atCheckout(), key = a.run('state.checkoutKey');
    a.saved.delete('bb_checkout_key'); // Another tab saw that this order was paid and dropped the key.
    a.run(`listeners.storage.forEach((f) => f({ key: 'bb_checkout_order', oldValue: '${key} order-1 a', newValue: null }))`); a.ctx.ordersReply = replyWith(paid);
    let asked = 0; a.ctx.confirm = () => (asked++, yes);
    a.ctx.checkoutReply = (b) => b.checkout_key === key ? Response.json({ error: 'paid', code: 'already_paid' }, { status: 409 }) : Response.json({ url: 'https://checkout.example/2', order_id: 'order-2' });
    await payNow(a);
    assert.equal(asked, 1); assert.equal(a.pays()[0].checkout_key, key); assert.equal(a.pays().length, yes ? 2 : 1);
    if (yes) assert.notEqual(a.pays()[1].checkout_key, key);
  }
});
test('a 2900 cart cut to 1400 is sent under the same key, so the server replaces the 2900 checkout', async () => {
  const a = await atCheckout(); await payNow(a);
  await payNow(a, [item('y', 700)]); assert.equal(a.pays().length, 1); assert.equal(a.run('cartTotal()'), 1400);
  await payNow(a, [item('y', 700)]);
  assert.deepEqual(a.pays().map((b) => b.items.length), [2, 1]); assert.equal(a.pays()[1].checkout_key, a.pays()[0].checkout_key);
});
test('shared phone: other tabs and pages kept by the Back button drop the old cart, and a running check saves nothing', async () => {
  const live = await atCheckout(); live.saved.delete('bb_device_key');
  live.run('listeners.storage.forEach((f) => f({ key: "bb_device_key", newValue: null }))'); assert.equal(live.ctx.reloads, 1);
  const back = await atCheckout(); back.saved.set('bb_device_key', 'someone-else'); back.ctx.on_pageshow({ persisted: true });
  assert.deepEqual([back.ctx.reloads, back.run('state.cart.length')], [1, 0]); assert.doesNotMatch(back.view(), /Item x/);
  const busy = await atCheckout(), p = busy.run('checkThenPay()'); await settle(); busy.saved.delete('bb_device_key'); busy.waiting[1].reply(menuA); await p;
  assert.deepEqual([busy.saved.has('bb_cart'), busy.pays().length], [false, 0]);
});
test('a cancelled, never paid order keeps the checkout key everywhere; a confirmed payment drops it', async () => {
  const cancelled = (refund_status) => ({ ...paid, status: 'cancelled', refund_status });
  for (const [o, kept] of [[cancelled('none'), true], [cancelled('needs_review'), true], [cancelled('pending'), false], [cancelled('succeeded'), false], [cancelled('failed'), false], [paid, false]]) {
    const a = await atCheckout(); await payNow(a); const key = a.pays()[0].checkout_key;
    a.ctx.ordersReply = replyWith(o); await a.run('loadOrders()');
    assert.equal(a.saved.get('bb_checkout_key') === key, kept, o.status + ' ' + o.refund_status);
  }
  // Expired unpaid, then Back, a second tab and a reload: one key for all, until the payment is confirmed.
  const a = await atCheckout(); await payNow(a); const key = a.pays()[0].checkout_key;
  a.ctx.ordersReply = replyWith(cancelled('none')); a.ctx.on_pageshow({ persisted: true }); await settle(); await settle();
  assert.doesNotMatch(payBtn(a), /disabled/); await payNow(a);
  const b = app({ store: Object.fromEntries(a.saved) }); b.ctx.ordersReply = a.ctx.ordersReply; await atCheckout(b); await settle(); await payNow(b);
  assert.deepEqual([a.pays()[1].checkout_key, b.pays()[0].checkout_key], [key, key]);
  b.ctx.ordersReply = replyWith(paid); await b.run('loadOrders()');
  assert.equal(b.saved.has('bb_checkout_key'), false);
});
test('another tab finishes the payment before Back: the page still finds the paid order', async () => {
  const a = await atCheckout(); await payNow(a);
  a.saved.delete('bb_checkout_order'); a.saved.delete('bb_checkout_key'); // What the other tab does once it sees the payment.
  a.ctx.ordersReply = replyWith(paid); a.ctx.on_pageshow({ persisted: true });
  assert.match(payBtn(a), /disabled/); await settle(); await settle();
  assert.deepEqual([a.run('state.screen'), a.run('state.cart.length'), a.pays().length], ['orders', 0, 1]);
});
test('each saved value can fail on its own: Pay still reaches Stripe with the same request', async () => {
  const good = await atCheckout(app({ store: { bb_checkout_key: 'fixture-checkout-key' } })); await payNow(good);
  for (const name of ['bb_name', 'bb_cart', 'bb_checkout_order']) {
    const a = await atCheckout(app({ store: { bb_checkout_key: 'fixture-checkout-key' } })); a.ctx.full = (k) => k === name; await payNow(a);
    assert.equal(a.ctx.location.href, 'https://checkout.example/x', name); assert.deepEqual(a.pays(), good.pays(), name);
    assert.match(a.logs.join(), /not saved: QuotaExceededError/); assert.equal(a.saved.get('bb_checkout_key'), 'fixture-checkout-key');
    a.ctx.ordersReply = replyWith(paid); a.ctx.on_pageshow({ persisted: true }); await settle(); await settle();
    assert.deepEqual([a.run('state.screen'), a.saved.has('bb_checkout_key')], ['orders', false], name);
  }
});
test('shared phone: an open tab empties the screen at once, before it reloads', async () => {
  const a = await atCheckout(); a.run('state.orders = [{}]'); a.saved.delete('bb_device_key');
  let atReload; a.ctx.location.reload = () => { atReload = [a.run('state.cart.length'), a.run('state.orders.length'), /Item x/.test(a.view())]; };
  a.run('listeners.storage.forEach((f) => f({ key: "bb_device_key", newValue: null }))');
  assert.deepEqual(atReload, [0, 0, false]);
});
test('the pickup code says it is not ready until the truck says ready', async () => {
  const a = app({ search: '?paid=1' }); await settle();
  for (const [status, waiting] of [['placed', true], ['confirmed', true], ['ready', false]]) {
    a.ctx.ordersReply = replyWith({ ...paid, status, pickup_code: '4821' }); await a.run('loadOrders()');
    assert.equal(/Not ready yet/.test(a.view()), waiting, status); assert.equal(/code wait/.test(a.view()), waiting, status); assert.match(a.view(), />4821</);
    assert.equal(/Show this code at the window/.test(a.view()), !waiting, status);
  }
});
test('messages stay long enough to read and errors interrupt a screen reader', async () => {
  const a = app(); await settle();
  const shown = (msg, kind) => { a.ctx.timers.length = 0; a.run(`$('toast').setAttribute = (k, v) => { $('toast')[k] = v; }`); a.run(`toast(${JSON.stringify(msg)}, ${JSON.stringify(kind)})`); return [a.ctx.timers.at(-1)[1], a.run(`$('toast')['aria-live']`)]; };
  assert.deepEqual(shown('Cola added'), [2800, 'polite']);
  assert.deepEqual(shown('Pick a size first', 'error'), [5000, 'assertive']);
  assert.ok(shown('Checking your payment. Your order will say placed once it goes through.')[0] > 6000);
  assert.match(page, /<div id="toast" class="toast" role="status"/);
});
test('already paid: the page asks only when the order is confirmed paid; otherwise it sends nothing and says it is not sure', async () => {
  const go = async (reply, yes) => {
    const a = await atCheckout(); await payNow(a); const key = a.pays()[0].checkout_key;
    let asked = 0; a.ctx.confirm = () => (asked++, yes); a.ctx.ordersReply = reply;
    a.ctx.checkoutReply = (b) => b.checkout_key === key ? Response.json({ error: 'paid', code: 'already_paid' }, { status: 409 }) : Response.json({ url: 'https://checkout.example/2', order_id: 'order-2' });
    a.ctx.location.href = ''; const n = a.waiting.length, p = a.run('checkThenPay()'); a.run('checkThenPay()'); await settle(); assert.equal(a.waiting.length, n + 1); a.waiting[n].reply(menuA); await p; await settle();
    return { a, key, asked, sent: a.pays().slice(1), key2: a.saved.get('bb_checkout_key') };
  };
  const yes = await go(replyWith(paid), true);
  assert.deepEqual([yes.asked, yes.sent.length, yes.sent[1].checkout_key === yes.key], [1, 2, false]);
  assert.deepEqual({ ...yes.sent[1], checkout_key: 0 }, { ...yes.sent[0], checkout_key: 0 });
  const no = await go(replyWith(paid), false);
  assert.deepEqual([no.asked, no.sent.length, no.a.run('state.screen')], [1, 1, 'orders']); assert.doesNotMatch(no.a.view(), /not sure whether/);
  const review = { ...paid, status: 'cancelled', refund_status: 'needs_review' };
  for (const reply of [replyWith(review), replyWith(), () => Response.json({ error: 'x' }, { status: 500 }), () => { throw new Error('timed out'); }]) {
    const { a, key, asked, sent, key2 } = await go(reply, true);
    assert.deepEqual([asked, sent.length, key2, a.run('state.checkoutKey'), a.run('cartTotal()'), a.run('state.screen')], [0, 1, key, key, 2900, 'orders']);
    assert.match(a.view(), /not sure whether that payment went through/); assert.match(a.view(), /href="contact.html"/);
    a.ctx.ordersReply = replyWith(paid); await a.run('loadOrders()'); assert.doesNotMatch(a.view(), /not sure whether/); // Confirmed later.
  }
});
test('a tab open since before the payment learns which order it was from the other tab', async () => {
  for (const told of [true, false]) {
    const a = await atCheckout(), key = a.run('state.checkoutKey'); let asked = 0; a.ctx.confirm = () => (asked++, false);
    a.saved.delete('bb_checkout_key'); // The other tab paid, saw it confirmed and dropped the key and the order.
    if (told) a.run(`listeners.storage.forEach((f) => f({ key: 'bb_checkout_order', oldValue: '${key} order-1 a', newValue: null }))`);
    a.ctx.ordersReply = replyWith(paid); a.ctx.checkoutReply = () => Response.json({ error: 'paid', code: 'already_paid' }, { status: 409 });
    await payNow(a); assert.deepEqual([asked, a.pays().length, a.run('state.screen')], [told ? 1 : 0, 1, 'orders']);
  }
});
test('an order that changes while the student is elsewhere in the app says so, even without notifications', async () => {
  const a = app(); await settle(); const said = () => a.run(`$('toast').textContent`);
  const to = async (status, x = {}) => { a.run(`$('toast').textContent = ''`); a.ctx.ordersReply = replyWith({ ...paid, status, pickup_code: '4821', vendors: { name: 'Fixture Truck' }, ...x }); await a.run('loadOrders()'); return said(); };
  assert.equal(await to('placed'), '');
  assert.match(await to('confirmed'), /Fixture Truck confirmed your order/); assert.equal(await to('confirmed'), '');
  assert.match(await to('ready'), /ready.*4821.*Fixture Truck/i);
  await to('placed'); assert.match(await to('cancelled', { refund_status: 'pending' }), /cancelled.*My Orders/);
  await to('pending_payment'); assert.equal(await to('cancelled'), '', 'an unpaid checkout that ran out is not news');
});
test('a truck that closes or pauses during checkout turns Pay off, keeps the cart, and turns it back on', async () => {
  for (const [change, words] of [[{ is_open: false }, /closed right now/], [{ orders_paused: true }, /taking a break/]]) {
    const a = await atCheckout(), truck = { id: 'a', name: 'a', is_open: true, orders_paused: false };
    a.ctx.vendorOne = async () => ({ data: { ...truck, ...change } }); await a.run('refreshTruck()');
    assert.match(a.view(), words); assert.match(payBtn(a), /disabled/); assert.deepEqual([a.run('state.screen'), a.run('cartTotal()')], ['checkout', 2900]);
    a.ctx.vendorOne = async () => ({ data: truck }); await a.run('refreshTruck()');
    assert.match(payBtn(a), /Pay \$29\.00/); assert.doesNotMatch(payBtn(a), /disabled/);
  }
});
test('cancelling shows progress and a second tap neither asks nor sends again', async () => {
  const a = app({ search: '?paid=1' }); await settle(); a.ctx.ordersReply = replyWith(paid); await a.run('loadOrders()');
  const [slow, release] = later(), cancels = () => a.sent.filter((b) => b.action === 'student_cancel_order'); let asked = 0;
  a.ctx.confirm = () => (asked++, true); a.ctx.cancelReply = () => slow;
  const p = a.run(`studentCancel('order-1')`); await settle(); a.run(`studentCancel('order-1')`); await settle();
  assert.deepEqual([asked, cancels()], [1, [{ action: 'student_cancel_order', device_key: 'fixture-device-key', order_id: 'order-1' }]]);
  assert.match(a.view(), /disabled[^>]*>Cancelling…/);
  a.ctx.ordersReply = replyWith({ ...paid, status: 'cancelled', refund_status: 'succeeded' });
  release(Response.json({ ok: true, refunded: true, refund_status: 'succeeded' })); await p;
  assert.match(a.run(`$('toast').textContent`), /refund succeeded/); assert.doesNotMatch(a.view(), /Cancelling/); assert.match(a.view(), /Refund succeeded/);
});
test('a refused cancellation keeps its reason on screen when the truck has just confirmed', async () => {
  const a = app({ search: '?paid=1' }); await settle(); a.ctx.ordersReply = replyWith(paid); await a.run('loadOrders()');
  a.ctx.cancelReply = () => Response.json({ error: 'Order cannot be cancelled.' }, { status: 409 }); a.ctx.ordersReply = replyWith({ ...paid, status: 'confirmed' });
  await a.run(`studentCancel('order-1')`);
  assert.equal(a.run(`$('toast').textContent`), 'Order cannot be cancelled.'); assert.match(a.view(), /pill confirmed/);
});
test('a stalled cancellation ends by itself, never claims failure, and never blocks another order', async () => {
  const two = [{ ...paid, id: 'one' }, { ...paid, id: 'two' }];
  for (const lost of ['timeout', 'connection']) {
    const a = app({ search: '?paid=1' }); await settle(); a.ctx.ordersReply = replyWith(...two); await a.run('loadOrders()');
    const [slow, release] = later(); a.ctx.cancelReply = () => slow; const cancels = () => a.sent.filter((b) => b.action === 'student_cancel_order');
    const p = a.run(`studentCancel('one')`); await settle();
    a.ctx.cancelReply = async () => Response.json({ ok: true, refunded: true, refund_status: 'succeeded' }); a.run(`studentCancel('one')`); await a.run(`studentCancel('two')`);
    assert.deepEqual(cancels().map((b) => b.order_id), ['one', 'two']); assert.match(a.view(), /Cancelling…/);
    a.ctx.ordersReply = () => Response.json({ error: 'x' }, { status: 500 });
    if (lost === 'timeout') a.ctx.timers.find(([, ms]) => ms === 20000)[0](); else release(Promise.reject(new TypeError('Failed to fetch')));
    await p; assert.match(a.run(`$('toast').textContent`), /isn't confirmed yet/); assert.doesNotMatch(a.run(`$('toast').textContent`), /fail/i); assert.doesNotMatch(a.view(), /Cancelling…/);
    a.ctx.ordersReply = replyWith({ ...two[0], status: 'cancelled', refund_status: 'succeeded' }, two[1]); await a.run('loadOrders()');
    assert.match(a.run(`$('toast').textContent`), /was cancelled/); assert.match(a.view(), /Refund succeeded/);
  }
});
test('order notices tell two orders from one truck apart', async () => {
  const a = app(); await settle(); const said = () => a.run(`$('toast').textContent`), base = { ...paid, vendors: { name: 'Fixture Truck' }, order_items: [{ item_name_snapshot: 'Taco', quantity: 1, unit_price_cents: 1 }] };
  for (const status of ['confirmed', 'ready', 'cancelled']) for (const [x, want] of [[{ pickup_code: '4821' }, /4821/], [{ pickup_code: null }, /Taco/]]) {
    const show = async (s) => { a.ctx.ordersReply = replyWith({ ...base, ...x, status: s, refund_status: 'pending' }); await a.run('loadOrders()'); };
    await show('placed'); await show(status); assert.match(said(), want, status); assert.match(said(), /Fixture Truck/);
  }
});
test('a stale tab paying again never deletes a newer checkout key', async () => {
  const a = await atCheckout(); await payNow(a); const old = a.pays()[0].checkout_key, removed = [];
  a.saved.set('bb_checkout_key', 'newer-checkout-key'); const remove = a.ctx.localStorage.removeItem; a.ctx.localStorage.removeItem = (k) => { removed.push(k); remove(k); };
  a.ctx.ordersReply = replyWith(paid);
  a.ctx.checkoutReply = (b) => b.checkout_key === old ? Response.json({ error: 'paid', code: 'already_paid' }, { status: 409 }) : Response.json({ url: 'https://checkout.example/2', order_id: 'order-2' });
  await payNow(a);
  assert.equal(a.saved.get('bb_checkout_key'), 'newer-checkout-key'); assert.equal(removed.includes('bb_checkout_key'), false);
  assert.deepEqual(a.pays().map((b) => b.checkout_key), [old, old, 'newer-checkout-key']);
});
test('Back from Stripe: a payment at another truck with the same key does not count as paid here', async () => {
  for (const mine of ['unclear', 'paid']) {
    const a = await atCheckout(); await payNow(a); const key = a.pays()[0].checkout_key; let asked = 0; a.ctx.confirm = () => (asked++, false);
    const link = `${key} order-7 b`; a.saved.set('bb_checkout_order', link); // Another tab used the same key at truck b.
    a.run(`listeners.storage.forEach((f) => f({ key: 'bb_checkout_order', newValue: '${link}' }))`);
    a.ctx.ordersReply = replyWith({ ...paid, id: 'order-7' }, mine === 'paid' ? paid : { ...paid, status: 'cancelled', refund_status: 'needs_review' });
    a.ctx.on_pageshow({ persisted: true }); await settle(); await settle();
    if (mine === 'paid') { assert.deepEqual([a.run('state.screen'), a.run('state.cart.length')], ['orders', 0]); continue; } // Its own order still settles it.
    assert.deepEqual([a.run('state.screen'), a.run('cartTotal()')], ['checkout', 2900]); assert.doesNotMatch(a.run(`$('toast').textContent || ''`), /already paid/);
    a.ctx.checkoutReply = () => Response.json({ error: 'paid', code: 'already_paid' }, { status: 409 }); await payNow(a);
    assert.deepEqual([asked, a.pays().map((b) => b.checkout_key), a.run('cartTotal()'), a.run('state.unsureCheckout')], [0, [key, key], 2900, key + ' a']);
    assert.match(a.view(), /not sure whether that payment went through/);
  }
});
test('after a reload that lost the link to the order, the page stays not sure even beside a paid order', async () => {
  const a = app({ store: { bb_checkout_key: 'fixture-checkout-key' } }); a.ctx.ordersReply = replyWith({ ...paid, vendors: { name: 'a' } }); await atCheckout(a);
  let asked = 0; a.ctx.confirm = () => (asked++, true); a.ctx.checkoutReply = () => Response.json({ error: 'paid', code: 'already_paid' }, { status: 409 });
  await payNow(a); assert.deepEqual([asked, a.pays().length, a.saved.get('bb_checkout_key'), a.run('cartTotal()')], [0, 1, 'fixture-checkout-key', 2900]); assert.match(a.view(), /not sure whether/);
});

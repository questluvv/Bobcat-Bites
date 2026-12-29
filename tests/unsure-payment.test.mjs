import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const fn = (name) => html.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`))[0];

// The real placeOrder() and loadOrders() with a server that answers "already paid" for key k1.
function tab(orders, { yes = true, noOrder = false, also } = {}) {
  const store = new Map([['bb_device_key', 'device'], ['bb_checkout_key', 'k1']]);
  if (!noOrder) store.set('bb_checkout_order', 'k1 order-1 truck');
  const sent = [], asked = [], went = [], location = {};
  const ctx = vm.createContext({
    crypto: webcrypto, location, deviceKey: 'device', toast() {}, money: String, cartTotal: () => 1500, render() {}, notifyOrderChanges() {},
    console: { error() {} }, setTimeout: (f) => { const t = setTimeout(f, 20); return t; },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    $: () => ({ value: 'Fixture', focus() {} }), isOrderable: () => true, confirm: () => (asked.push(1), yes), go: (s) => went.push(s),
    state: { orders: [], truck: { id: 'truck' }, cart: [{ menu_item_id: 'item', modifier_ids: [], qty: 1 }], checkoutKey: 'k1' },
    api: async () => { if (orders === 'outage') throw new Error('outage'); if (orders === 'hangs') return new Promise(() => {}); return { orders }; },
    stripeApi: async (body) => {
      sent.push(body.checkout_key);
      if (body.checkout_key === 'k1' || body.checkout_key === also) throw Object.assign(new Error('paid'), { code: 'already_paid' });
      return { url: 'https://checkout.example/new', order_id: 'order-2' };
    },
  });
  vm.runInContext(fn('checkoutKey') + fn('loadOrders') + fn('placeOrder'), ctx);
  return { sent, asked, went, store, location, state: ctx.state, api: (f) => { ctx.api = f; }, run: (code) => vm.runInContext(code, ctx) };
}

const unsure = {
  'refund needs review': [{ id: 'order-1', status: 'cancelled', refund_status: 'needs_review' }],
  'cancelled, no payment known': [{ id: 'order-1', status: 'cancelled', refund_status: 'none' }],
  'still waiting for payment': [{ id: 'order-1', status: 'pending_payment', refund_status: 'none' }],
  'order not in the list': [{ id: 'order-9', status: 'placed', refund_status: 'none' }],
  'list fails': 'outage',
  'list never answers': 'hangs',
};
for (const [name, orders] of Object.entries(unsure)) test(`an unclear payment is never paid again: ${name}`, async () => {
  const t = tab(orders);
  await t.run('placeOrder()');
  assert.deepEqual([t.sent, t.asked.length, t.went, t.location.href], [['k1'], 0, ['orders'], undefined]);
  assert.deepEqual([t.store.get('bb_checkout_key'), t.state.unsureCheckout], ['k1', 'k1 truck']);
});

for (const o of [{ status: 'placed', refund_status: 'none' }, { status: 'picked_up', refund_status: 'none' },
  ...['pending', 'succeeded', 'failed'].map((refund_status) => ({ status: 'cancelled', refund_status }))])
  test(`a confirmed payment still asks before a second order: ${o.status} ${o.refund_status}`, async () => {
    const no = tab([{ id: 'order-1', ...o }], { yes: false }), yes = tab([{ id: 'order-1', ...o }]);
    await no.run('placeOrder()'); await yes.run('placeOrder()');
    assert.deepEqual([no.sent, no.asked.length, no.went, no.location.href], [['k1'], 1, ['orders'], undefined]);
    assert.deepEqual([yes.sent.length, yes.asked.length, yes.location.href], [2, 1, 'https://checkout.example/new']);
    assert.notEqual(yes.sent[1], 'k1');
  });

test('looking at My Orders does not forget an unclear checkout', async () => {
  const t = tab(unsure['refund needs review']);
  await t.run('loadOrders()');
  assert.deepEqual([t.store.get('bb_checkout_key'), t.store.get('bb_checkout_order')], ['k1', 'k1 order-1 truck']);
});

test('a tab learns from the storage event which order another tab paid', async () => {
  const t = tab([{ id: 'order-1', status: 'placed', refund_status: 'none' }], { noOrder: true, yes: false });
  const listener = html.match(/window\.addEventListener\("storage", (\(e\) => \{[\s\S]*?\n\})\);/)[1];
  t.run('let clearingAccess = false; globalThis.onStorage = ' + listener);
  t.run('onStorage({ key: "bb_checkout_order", oldValue: "k1 order-1 truck", newValue: null })');
  await t.run('placeOrder()');
  assert.deepEqual([t.asked.length, t.state.unsureCheckout, t.sent], [1, undefined, ['k1']]);
});

test('an old tab never replaces a newer checkout, even after a yes', async () => {
  const t = tab([{ id: 'order-1', status: 'placed', refund_status: 'none' }, { id: 'order-2', status: 'cancelled', refund_status: 'needs_review' }], { also: 'k2' });
  t.state.paidCheckout = 'k1 truck'; // This tab saw its own payment confirmed.
  t.store.set('bb_checkout_key', 'k2'); t.store.set('bb_checkout_order', 'k2 order-2 truck'); // Another tab's is unclear.
  await t.run('placeOrder()');
  assert.deepEqual([t.sent, t.asked.length, t.store.get('bb_checkout_key'), t.location.href], [['k1', 'k2'], 1, 'k2', undefined]);
  assert.equal(t.state.unsureCheckout, 'k2 truck');
});

test('a payment at another truck does not confirm this one', async () => {
  const t = tab([{ id: 'order-7', status: 'placed', refund_status: 'none' }]);
  t.store.set('bb_checkout_order', 'k1 order-7 other-truck');
  await t.run('placeOrder()');
  assert.deepEqual([t.sent, t.asked.length, t.state.unsureCheckout], [['k1'], 0, 'k1 truck']);
});

test('a list that answers after the limit clears the warning but pays for nothing', async () => {
  const t = tab('hangs'); let answer;
  t.api(() => new Promise((ok) => { answer = ok; }));
  await t.run('placeOrder()');
  assert.equal(t.state.unsureCheckout, 'k1 truck');
  answer({ orders: [{ id: 'order-1', status: 'placed', refund_status: 'none' }] });
  await new Promise((ok) => setTimeout(ok, 5));
  assert.deepEqual([t.state.paidCheckout, t.sent, t.asked.length], ['k1 truck', ['k1'], 0]);
});

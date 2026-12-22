import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { createHmac, webcrypto } from 'node:crypto';

const source = readFileSync(new URL('../supabase/functions/stripe/index.ts', import.meta.url), 'utf8');
function harness({ rpcError = null, claim = null, refund = null, fromResult = {}, fromResults = {} } = {}) {
  const calls = [], fetches = [];
  let handler;
  const db = {
    rpc: async (name, args) => { calls.push({ name, args }); return { error: rpcError, data: claim }; },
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
    createClient: () => db, Request, Response, URL, URLSearchParams, TextEncoder,
    crypto: webcrypto, console: { log() {}, error() {} },
    fetch: async (url, opts) => { fetches.push({ url, opts }); return Response.json(refund); },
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
test('pending refund is not reported as refunded and retries retain the same key', async () => {
  const h = harness({ fromResult: { data: { id: 'vendor-fixture' } }, claim: { id: 'order-fixture', total_cents: 1500, payment_intent_id: 'pi_fixture', refund_status: 'pending' },
    refund: { id: 're_fixture', status: 'pending', amount: 1500, currency: 'usd', payment_intent: 'pi_fixture' } });
  for (let i = 0; i < 2; i++) {
    const response = await h.post({ action: 'cancel_order', order_id: 'order-fixture' });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.refunded, false);
    assert.equal(data.refund_status, 'pending');
  }
  assert.equal(h.fetches.length, 2);
  assert.equal(h.fetches[0].opts.headers['Idempotency-Key'], 'refund_order-fixture');
  assert.equal(h.fetches[1].opts.headers['Idempotency-Key'], 'refund_order-fixture');
});
test('failed cancellation claim never calls Stripe', async () => {
  const h = harness({ fromResult: { data: { id: 'vendor-fixture' } }, rpcError: { message: 'not eligible' } });
  assert.equal((await h.post({ action: 'cancel_order', order_id: 'other-order' })).status, 409);
  assert.equal(h.fetches.length, 0);
});

test('only a provider-succeeded refund is reported as refunded', async () => {
  const h = harness({ fromResult: { data: { id: 'vendor-fixture' } }, claim: { id: 'order-fixture', total_cents: 1500, payment_intent_id: 'pi_fixture', refund_status: 'pending' },
    refund: { id: 're_fixture', status: 'succeeded', amount: 1500, currency: 'usd', payment_intent: 'pi_fixture' } });
  const response = await h.post({ action: 'cancel_order', order_id: 'order-fixture' });
  const data = await response.json();
  assert.equal(data.refunded, true);
  assert.equal(data.amount_cents, 1500);
});

test('refund webhook reads current provider state before recording an older event', async () => {
  const h = harness({ refund: { id: 're_fixture', metadata: { order_id: 'order-fixture' }, status: 'succeeded', amount: 1500, currency: 'usd', payment_intent: 'pi_fixture' } });
  const event = { id: 'evt_refund', type: 'refund.updated', data: { object: { id: 're_fixture', status: 'pending', metadata: { order_id: 'order-fixture' } } } };
  assert.equal((await h.webhook(event)).status, 200);
  assert.equal(h.fetches[0].opts.method, 'GET');
  assert.equal(h.calls[0].name, 'record_order_refund');
  assert.equal(h.calls[0].args.p_status, 'succeeded');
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

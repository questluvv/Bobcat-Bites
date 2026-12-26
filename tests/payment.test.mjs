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

const cancelFixture = { fromResult: { data: { id: 'vendor-fixture' } },
  claim: { id: 'order-fixture', total_cents: 1750, payment_intent_id: 'pi_fixture', refund_status: 'pending' } };
const alreadyRefunded = (refunds) => (url, opts) => {
  if (String(url).includes('/functions/v1/notify')) return Response.json({ ok: true });
  return opts.method === 'GET' ? Response.json({ data: refunds })
    : Response.json({ error: { code: 'charge_already_refunded', message: 'Charge has already been refunded.' } }, { status: 400 });
};
const notifies = (h) => h.fetches.filter(f => String(f.url).includes('/functions/v1/notify'));

test('a refund already made in the Stripe dashboard is found and recorded to the cent', async () => {
  const h = harness({ ...cancelFixture, outcome: 'succeeded', respond: alreadyRefunded([
    { id: 're_dashboard', status: 'succeeded', amount: 1750, currency: 'usd', payment_intent: 'pi_fixture' }]) });
  const response = await h.post({ action: 'cancel_order', order_id: 'order-fixture' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, refunded: true, refund_status: 'succeeded', amount_cents: 1750 });
  const recorded = h.calls.find(c => c.name === 'record_order_refund').args;
  assert.equal(recorded.p_refund_id, 're_dashboard');
  assert.equal(recorded.p_amount, 1750);
});
test('partial dashboard refunds are never recorded as a full refund, and the cause is logged', async () => {
  const logs = [];
  const h = harness({ ...cancelFixture, logs, respond: alreadyRefunded([
    { id: 're_a', status: 'succeeded', amount: 1000 }, { id: 're_b', status: 'succeeded', amount: 750 }]) });
  assert.equal((await h.post({ action: 'cancel_order', order_id: 'order-fixture' })).status, 502);
  assert.ok(!h.calls.some(c => c.name === 'record_order_refund'));
  assert.match(logs.join('\n'), /not as one full refund/);
});
test('the student is told the refund result once, and only when it changes', async () => {
  const refund = { id: 're_fixture', status: 'succeeded', amount: 1750, currency: 'usd', payment_intent: 'pi_fixture' };
  const changed = harness({ ...cancelFixture, refund, outcome: 'succeeded' });
  await changed.post({ action: 'cancel_order', order_id: 'order-fixture' });
  assert.equal(notifies(changed).length, 1);
  assert.equal(JSON.parse(notifies(changed)[0].opts.body).new_status, 'refund_succeeded');
  const repeat = harness({ ...cancelFixture, refund, outcome: null });
  await repeat.post({ action: 'cancel_order', order_id: 'order-fixture' });
  assert.equal(notifies(repeat).length, 0);
});
test('a failed student message never turns a completed refund into an error', async () => {
  const logs = [];
  const refund = { id: 're_fixture', status: 'succeeded', amount: 1750, currency: 'usd', payment_intent: 'pi_fixture' };
  const h = harness({ ...cancelFixture, logs, outcome: 'succeeded',
    respond: (url) => String(url).includes('/functions/v1/notify') ? new Response('no', { status: 403 }) : Response.json(refund) });
  const response = await h.post({ action: 'cancel_order', order_id: 'order-fixture' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).amount_cents, 1750);
  assert.match(logs.join('\n'), /notify returned 403/);
});
test('payment failures log the real cause without returning it to the caller', async () => {
  const logs = [];
  const h = harness({ logs, rpcError: { message: 'private database detail' } });
  const response = await h.webhook(paidEvent());
  assert.equal(response.status, 500);
  assert.match(logs.join('\n'), /private database detail/);
  assert.doesNotMatch(await response.text(), /private database detail/);
});
test('pickup is one tap and the shared-device control exists', () => {
  const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  assert.doesNotMatch(read('vendor_app.html'), /p_pickup_code|prompt\("Enter the pickup code/);
  assert.match(read('index.html'), /onclick="clearOrderAccess\(\)"/);
  assert.match(read('index.html'), /async function clearOrderAccess\(/);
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
  const store = new Map();
  const tab = (respond, yes) => {
    const sent = [], went = [], location = {};
    const ctx = vm.createContext({
      crypto: webcrypto, location, deviceKey: 'fixture-device-key', toast() {}, money: String, cartTotal: () => 1800,
      localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
      $: () => ({ value: 'Fixture', focus() {} }), isOrderable: () => true, confirm: () => yes, go: (s) => went.push(s),
      state: { truck: { id: 'vendor-fixture' }, cart: [{ menu_item_id: 'item-fixture', modifier_ids: [], qty: 1 }] },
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
});

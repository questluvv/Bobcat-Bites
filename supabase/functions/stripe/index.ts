// Bobcat Bites — Stripe Connect edge function
//
// Required secrets (Dashboard → Edge Functions → Secrets):
//   STRIPE_SECRET_KEY       sk_test_... to start, sk_live_... when ready
//   STRIPE_WEBHOOK_SECRET   whsec_... from the webhook endpoint pointing to
//                           https://<project>.supabase.co/functions/v1/stripe/webhook
//                           (events: checkout.session.completed, checkout.session.expired,
//                           checkout.session.async_payment_succeeded, refund.created,
//                           refund.updated, refund.failed)
//   NOTE: webhook endpoints are PER MODE. A live-mode endpoint receives nothing
//   while the key is sk_test_ — create a test-mode endpoint and use ITS whsec_.
// Optional:
//   PLATFORM_FEE_BPS         basis points taken per order (default 700 = 7%)
//   PLATFORM_FEE_FIXED_CENTS flat cents added on top (default 0)
//   APP_URL                  live origin students return to. NO trailing slash.
//
// ORDER LIFECYCLE (why 'pending_payment' exists):
//   create_checkout claims the order as 'pending_payment', one open checkout per
//   student and truck (claim_checkout), so a retry reuses its Stripe session. The vendor app only
//   queries placed/confirmed/ready, and the DB trigger only pushes the "new
//   order" alert on entry to 'placed'. So the truck learns about an order when
//   Stripe confirms payment — never when the student merely taps Pay and then
//   abandons checkout, which previously had vendors cooking unpaid food.

import { createClient } from "jsr:@supabase/supabase-js@2";

const STRIPE_KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
const FEE_BPS = parseInt(Deno.env.get("PLATFORM_FEE_BPS") ?? "700", 10);
const FEE_FIXED = parseInt(Deno.env.get("PLATFORM_FEE_FIXED_CENTS") ?? "0", 10);
// The fallback is where students are returned after paying. It used to name the
// GitHub Pages mirror, which is now retired — if APP_URL were ever unset, every
// payer would have been handed back to a dead host holding a live order.
const APP_URL = (Deno.env.get("APP_URL") ?? "https://bobcat-bites.com").replace(/\/+$/, "");

function computePlatformFeeCents(totalCents: number): { fee: number; safeBps: number; safeFixed: number } {
  const safeBps = Number.isFinite(FEE_BPS) && FEE_BPS > 0 && FEE_BPS <= 10000 ? FEE_BPS : 700;
  const safeFixed = Number.isFinite(FEE_FIXED) && FEE_FIXED >= 0 ? FEE_FIXED : 0;
  const raw = Math.round((totalCents * safeBps) / 10000) + safeFixed;
  const fee = Math.max(0, Math.min(totalCents, raw)); // clamp to [0, total]
  return { fee, safeBps, safeFixed };
}

const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// Pinned to the production origins. Defence in depth, not a boundary: CORS
// constrains browsers, not curl, so it never stands in for the auth checks below.
const ALLOWED_ORIGINS = new Set([
  "https://bobcat-bites.com",
  "https://www.bobcat-bites.com",
  // The Workers subdomain still serves the same app. Drop once it is retired.
  "https://bobcat-bites.questchester05.workers.dev",
]);
function corsFor(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://bobcat-bites.com",
    // Without Vary, a cache could hand one origin's response to another.
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  };
}

function form(params: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) =>
        typeof item === "object" ? form(item as Record<string, unknown>, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(item)));
    } else if (typeof v === "object") {
      form(v as Record<string, unknown>, key, out);
    } else out.append(key, String(v));
  }
  return out;
}
async function stripe(path: string, params?: Record<string, unknown>, method = "POST", idempotencyKey?: string) {
  const headers: Record<string, string> = {
    Authorization: "Bearer " + STRIPE_KEY,
    "Content-Type": "application/x-www-form-urlencoded",
  };
  // Stripe replays the original response for a repeated key rather than acting
  // twice — the difference between a double-tapped Decline and a double refund.
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch("https://api.stripe.com/v1/" + path, {
    method,
    headers,
    body: method === "GET" ? undefined : form(params ?? {}),
  });
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body?.error?.message || "Stripe error"), { code: body?.error?.code, status: res.status });
  return body;
}

type RefundOrder = { id: string; status: string; payment_intent_id: string; total_cents: number };

// The order's checkout session, or null when Stripe certainly has none.
async function findSession(order: { id: string; created_at: string; checkout_session_id: string | null }) {
  if (order.checkout_session_id) {
    const session = await stripe("checkout/sessions/" + order.checkout_session_id, undefined, "GET");
    if (session.metadata?.order_id !== order.id) throw new Error("Saved session belongs to another order");
    return session;
  }
  // The session names its order and was created moments after it.
  const at = Math.floor(Date.parse(order.created_at) / 1000);
  const list = await stripe(`checkout/sessions?limit=100&created[gte]=${at - 60}&created[lte]=${at + 600}`, undefined, "GET");
  const mine = list.data.filter((s: any) => s.metadata?.order_id === order.id);
  if (list.has_more || mine.length > 1) throw new Error("Can't be sure which checkout session is this order's; check Stripe by hand");
  return mine[0] ?? null;
}

// A cancelled order with no payment saved may still have been paid. Ask Stripe before
// deciding nothing is owed. Returns the order as the database now has it. Throws when it
// cannot tell; the order then stays needs_review, which a person sees and the scheduled
// check tries again.
async function findLostPayment(order: { id: string; created_at: string; checkout_session_id: string | null }) {
  let session = await findSession(order);
  if (!session) throw new Error("No checkout session found; check Stripe by hand");
  // Close a page that could still be paid. If that fails it may have just been paid.
  if (session.status === "open") session = await stripe("checkout/sessions/" + session.id + "/expire");
  const paid = session.payment_status === "paid" && session.payment_intent;
  if (!paid && session.status !== "expired") throw new Error("Payment is " + session.payment_status + " on a " + session.status + " session");
  const { data: accepted, error } = await admin.rpc("resolve_order_payment", {
    p_order_id: order.id, p_session_id: session.id, p_payment_intent: paid || null,
    p_amount: session.amount_total ?? null, p_currency: session.currency ?? null,
  });
  if (error) throw error;
  return accepted;
}

// What Stripe says happened to this payment. Only one refund for the whole order counts
// as "the refund"; partial or repeated refunds need a person. Newest comes first, and a
// failed refund matters only when nothing replaced it.
async function findRefund(order: RefundOrder) {
  const { data } = await stripe("refunds?limit=100&payment_intent=" + encodeURIComponent(order.payment_intent_id), undefined, "GET");
  if (!data.length) return { none: true };
  const isFull = (r: any) => r.amount === order.total_cents && r.currency === "usd";
  const active = data.filter((r: any) => r.status !== "failed" && r.status !== "canceled");
  if (active.length === 1 && isFull(active[0])) return { refund: active[0] };
  if (!active.length && isFull(data[0])) return { refund: data[0] };
  return { review: true };
}

// The one place a refund is made or recorded: cancel, retry, webhook and the scheduled
// check all come here. Stripe is always asked first, so a refund made by hand, or by a
// request whose answer was lost, is recorded instead of repeated.
async function settleRefund(order: RefundOrder, opts: { create?: boolean; eventId?: string } = {}) {
  let found: { none?: boolean; review?: boolean; refund?: any } = await findRefund(order);
  if (found.none && opts.create) {
    try {
      found = { refund: await stripe("refunds", {
        payment_intent: order.payment_intent_id, amount: order.total_cents, reverse_transfer: true,
        refund_application_fee: true, metadata: { order_id: order.id },
      }, "POST", "refund_" + order.id) };
    } catch (e) {
      // Someone may have refunded it by hand since we looked.
      found = await findRefund(order);
      if (found.none) throw e;
      console.error("[refund] found another refund for order", order.id, "-", (e as Error).message);
    }
  }
  if (!found.none) {
    const { refund } = found;
    if (!refund) console.error("[refund] order", order.id, "has partial or repeated refunds in Stripe; reconcile by hand");
    const { data: outcome, error } = await admin.rpc("record_order_refund", {
      p_order_id: order.id, p_refund_id: refund?.id ?? null, p_payment_intent: order.payment_intent_id,
      p_amount: refund?.amount ?? null, p_currency: refund?.currency ?? null, p_status: refund?.status ?? "needs_review",
      p_event_id: opts.eventId ?? null,
    });
    if (error) throw error;
    await notifyRefundOutcome(order.id, outcome);
    if (refund?.status === "succeeded" && order.status === "cancelled") await checkReversal(order);
  }
  // Read back rather than assume: a newer event may have been recorded meanwhile.
  const { data: now, error } = await admin.from("orders").select("refund_status").eq("id", order.id).single();
  if (error) throw error;
  return now.refund_status as string;
}

// Tells the operator about each problem at most once a day, for 30 days. After that it
// stays on the admin screen only. "check" (the schedule has stopped) is skipped: it is running.
async function alertRefundProblems(to: Record<string, unknown>) {
  const { data, error } = await admin.from("refund_problems").select("problem_key,amount_cents,since,alerted_at")
    .neq("problem_key", "check").order("since").limit(500);
  if (error) throw error;
  const day = 86400000, now = Date.now();
  const due = data.filter((p: any) => now - Date.parse(p.since) < 30 * day && !(now - Date.parse(p.alerted_at) < day));
  if (!due.length) return;
  const cents = due.reduce((sum: number, p: any) => sum + p.amount_cents, 0);
  const res = await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/notify", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-notify-secret": Deno.env.get("NOTIFY_SECRET") ?? "" },
    body: JSON.stringify({
      event: "admin_alert", customer_phone: to.customer_phone, admin_device_keys: to.admin_device_keys,
      message: `${due.length} refund problem(s), $${(cents / 100).toFixed(2)} total. Open the admin app and compare with Stripe.`,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error("notify returned " + res.status);
  const { error: markError } = await admin.from("refund_alerts")
    .upsert(due.map((p: any) => ({ problem_key: p.problem_key, alerted_at: new Date().toISOString() })), { onConflict: "problem_key" });
  if (markError) throw markError;
}

// Refunding a destination charge leaves the truck's transfer and our fee where they are
// unless asked otherwise. We always ask; a refund made by hand may not have.
async function checkReversal(order: RefundOrder) {
  try {
    const { latest_charge: charge } = await stripe("payment_intents/" + encodeURIComponent(order.payment_intent_id) +
      "?expand[]=latest_charge.transfer&expand[]=latest_charge.application_fee", undefined, "GET");
    const { transfer, application_fee: fee } = charge ?? {};
    const complete = !!transfer && transfer.amount_reversed === transfer.amount &&
      (fee ? fee.amount_refunded === fee.amount : !charge?.application_fee_amount);
    if (!complete) console.error("[refund] order", order.id, "refunded, but the transfer or fee was not fully returned");
    const { error } = await admin.from("orders")
      .update({ refund_reversal_status: complete ? "complete" : "needs_review" }).eq("id", order.id);
    if (error) throw error;
  } catch (e) {
    // The student's refund stands. The scheduled check looks again.
    console.error("[refund] could not check the transfer for order", order.id, "-", (e as Error)?.message ?? e);
  }
}

// record_order_refund returns the new status only when it changed, so a webhook
// and a direct response for the same refund cannot both message the student.
async function notifyRefundOutcome(orderId: string, outcome: unknown) {
  if (outcome !== "succeeded" && outcome !== "failed") return;
  try {
    const { data: order, error } = await admin.from("orders").select("students(phone)").eq("id", orderId).maybeSingle();
    if (error) throw error;
    const res = await fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-notify-secret": Deno.env.get("NOTIFY_SECRET") ?? "" },
      body: JSON.stringify({
        event: "status_change", order_id: orderId, new_status: "refund_" + outcome,
        customer_phone: (order as any)?.students?.phone ?? null,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error("notify returned " + res.status);
  } catch (e) {
    // The refund is already recorded and shows in My orders; never undo it here.
    console.error("[refund] student message failed for order", orderId, "-", (e as Error)?.message ?? e);
  }
}

async function verifyStripeSig(payload: string, header: string | null, toleranceSec = 300): Promise<boolean> {
  if (!header || !WEBHOOK_SECRET) return false;
  const parts = new Map(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = parts.get("t"), v1 = parts.get("v1");
  if (!t || !v1) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - parseInt(t, 10)) > toleranceSec) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${payload}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hex.length !== v1.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ v1.charCodeAt(i);
  return diff === 0;
}

// Take back an order nobody can pay any more. The session check matters: another
// request may have attached a payable session to this order since we read it.
async function cancelUnpaid(orderId: string, sessionId: string | null) {
  const now = new Date().toISOString();
  const q = admin.from("orders").update({ status: "cancelled", cancelled_at: now, updated_at: now })
    .eq("id", orderId).eq("status", "pending_payment");
  const { error } = await (sessionId ? q.eq("checkout_session_id", sessionId) : q.is("checkout_session_id", null));
  if (error) throw error;
}

// One order, one Stripe session. Stripe keeps the key for at least 24 hours and
// replays the first answer, so a lost response is safe to ask for again. A 409
// means another request holding the same key is still running.
async function openSession(orderId: string, params: Record<string, unknown>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await stripe("checkout/sessions", params, "POST", "checkout_" + orderId);
    } catch (e) {
      const status = (e as { status?: number }).status;
      // No status means the connection failed and the outcome is unknown.
      const retry = status === undefined || status === 409 || status === 429;
      if (!retry || attempt === 5) throw e;
      console.error("[checkout] retrying session for order", orderId, "-", (e as Error).message);
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
}

async function userFromReq(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  const anon = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } },
  });
  const { data: { user } } = await anon.auth.getUser();
  return user;
}

async function vendorForUser(userId: string) {
  const { data } = await admin.from("vendors").select("*").eq("owner_user_id", userId).maybeSingle();
  return data;
}

Deno.serve(async (req) => {
  // Per request so the echoed origin matches the caller; a module-level object
  // would be shared across concurrent requests.
  const CORS = corsFor(req);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const url = new URL(req.url);

  // ---- Stripe webhook (auth = signature, not JWT) ----
  if (url.pathname.endsWith("/webhook")) {
    const payload = await req.text();
    const sigOk = await verifyStripeSig(payload, req.headers.get("stripe-signature"));
    if (!sigOk) {
      // Logged loudly: a wrong/missing STRIPE_WEBHOOK_SECRET looks identical to
      // "Stripe never called" from the database side, and that ambiguity is
      // expensive to debug. This line disambiguates the two.
      console.error("[webhook] signature verification FAILED — check STRIPE_WEBHOOK_SECRET matches this endpoint's signing secret, and that the endpoint is in the same mode (test/live) as STRIPE_SECRET_KEY");
      return json({ error: "bad signature" }, 400);
    }
    try {
      const event = JSON.parse(payload);
      const session = event.data?.object;
      const orderId = session?.metadata?.order_id;
      const supported = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.expired"];
      if (orderId && supported.includes(event.type)) {
        // A completed session can still be unpaid for an asynchronous method.
        // Wait for async_payment_succeeded; never send unpaid food to a kitchen.
        if (event.type !== "checkout.session.expired" && session.payment_status !== "paid") {
          return json({ received: true });
        }
        const { error } = await admin.rpc("apply_checkout_event", {
          p_event_id: event.id, p_event_type: event.type, p_order_id: orderId,
          p_session_id: session.id, p_payment_intent: session.payment_intent ?? null,
          p_amount: session.amount_total ?? null, p_currency: session.currency ?? null,
          p_payment_status: session.payment_status ?? null,
        });
        if (error) throw error;
      }
      if (["refund.created", "refund.updated", "refund.failed"].includes(event.type)) {
        // Matched by payment, not metadata: refunds made in the Dashboard carry no
        // order_id. The event is only a prompt; current state is read from Stripe.
        const refund = await stripe("refunds/" + session.id, undefined, "GET");
        const { data: matches, error } = refund.payment_intent
          ? await admin.from("orders").select("id,status,payment_intent_id,total_cents").eq("payment_intent_id", refund.payment_intent)
          : { data: [], error: null };
        if (error) throw error;
        if (matches.length === 1) {
          await settleRefund(matches[0], { eventId: event.id });
        } else {
          console.error("[webhook] refund", refund.id, "matches", matches.length, "orders; saved for review");
          for (const o of matches) {
            const { error: flagError } = await admin.rpc("record_order_refund", {
              p_order_id: o.id, p_refund_id: null, p_payment_intent: refund.payment_intent,
              p_amount: null, p_currency: null, p_status: "needs_review",
            });
            if (flagError) throw flagError;
          }
          const { error: saveError } = await admin.from("payment_exceptions").upsert({
            event_id: event.id, refund_id: refund.id, payment_intent_id: refund.payment_intent ?? null,
            amount_cents: refund.amount, reason: matches.length ? "several orders" : "no order",
          }, { onConflict: "event_id" });
          if (saveError) throw saveError;
        }
      }
      return json({ received: true });
    } catch (e) {
      // Acknowledge only a committed transition/inbox record. Stripe retries 5xx.
      console.error("[webhook] processing failed; Stripe will retry:", (e as Error)?.message ?? e);
      return json({ error: "Webhook processing failed" }, 500);
    }
  }

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const action = body.action as string;

  try {
    // key_mode is the sk_ prefix, nothing more — no part of the secret is
    // exposed. It exists because the go-live swap has to move STRIPE_SECRET_KEY
    // and STRIPE_WEBHOOK_SECRET together: a live key with a test endpoint's
    // whsec_ takes the student's money and never promotes the order out of
    // 'pending_payment', so the truck never sees the ticket. Without this you
    // only learn which mode you are in by losing a real order. Read it right
    // after the swap — it must say "live" before a real card is used.
    if (action === "status") {
      return json({
        enabled: !!STRIPE_KEY,
        app_url: APP_URL,
        webhook_secret_set: !!WEBHOOK_SECRET,
        key_mode: STRIPE_KEY.startsWith("sk_live_") ? "live"
                : STRIPE_KEY.startsWith("sk_test_") ? "test"
                : STRIPE_KEY ? "unknown" : null,
      });
    }
    if (!STRIPE_KEY) return json({ error: "Card payments aren't set up yet" }, 400);

    // ---- vendor: create/resume Stripe Express onboarding ----
    if (action === "vendor_onboard") {
      const user = await userFromReq(req);
      if (!user) return json({ error: "Log in first" }, 401);
      const vendor = await vendorForUser(user.id);
      if (!vendor) return json({ error: "No truck registered" }, 400);
      let acct = vendor.payout_account_id;
      if (!acct) {
        const account = await stripe("accounts", {
          type: "express",
          email: vendor.contact_email ?? user.email,
          capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
          business_profile: { name: vendor.name },
        });
        acct = account.id;
        const { error } = await admin.from("vendors").update({ payout_account_id: acct, updated_at: new Date().toISOString() }).eq("id", vendor.id);
        if (error) throw new Error("Couldn't save payout account: " + error.message);
      }
      const link = await stripe("account_links", {
        account: acct,
        type: "account_onboarding",
        refresh_url: APP_URL + "/vendor_app.html",
        return_url: APP_URL + "/vendor_app.html",
      });
      return json({ url: link.url });
    }

    // ---- vendor: payout status for the My Truck card ----
    if (action === "vendor_payout_status") {
      const user = await userFromReq(req);
      if (!user) return json({ error: "Log in first" }, 401);
      const vendor = await vendorForUser(user.id);
      if (!vendor?.payout_account_id) return json({ connected: false });
      const account = await stripe("accounts/" + vendor.payout_account_id, undefined, "GET");
      return json({
        connected: true,
        charges_enabled: account.charges_enabled,
        details_submitted: account.details_submitted,
        payouts_enabled: account.payouts_enabled,
        transfers: account.capabilities?.transfers ?? "unknown",
        requirements_due: account.requirements?.currently_due ?? [],
      });
    }

    // Both actors claim cancellation under a database row lock before refunding.
    // A failed transport leaves a durable pending refund, retriable with one key.
    if (action === "cancel_order" || action === "student_cancel_order") {
      const orderId = body.order_id;
      if (typeof orderId !== "string") return json({ error: "Missing order_id" }, 400);
      let vendorId: string | null = null, studentId: string | null = null;
      if (action === "cancel_order") {
        const user = await userFromReq(req);
        if (!user) return json({ error: "Log in first" }, 401);
        const vendor = await vendorForUser(user.id);
        if (!vendor) return json({ error: "No truck registered" }, 403);
        vendorId = vendor.id;
      } else {
        if (typeof body.device_key !== "string" || body.device_key.length < 16) return json({ error: "Missing order details" }, 400);
        const { data: student, error } = await admin.from("students").select("id").eq("device_key", body.device_key).maybeSingle();
        if (error) throw error;
        if (!student) return json({ error: "Order not found" }, 404);
        studentId = student.id;
      }
      const { data: order, error: claimError } = await admin.rpc("claim_order_cancellation", {
        p_order_id: orderId, p_vendor_id: vendorId, p_student_id: studentId,
      });
      if (claimError) console.error("[cancel] claim rejected for order", orderId, "-", claimError.message);
      if (claimError) return json({ error: "Order cannot be cancelled. Refresh to check its status." }, 409);
      if (!order.payment_intent_id && order.refund_status === "needs_review") {
        try {
          Object.assign(order, await findLostPayment(order));
        } catch (e) {
          console.error("[refund] payment unknown for cancelled order", order.id, "-", (e as Error)?.message ?? e);
        }
      }
      let refundStatus = order.refund_status;
      if (!order.payment_intent_id) return json({ ok: true, refunded: false, refund_status: refundStatus, amount_cents: 0 });
      try {
        // Only a pending refund may be created. The other states just look again.
        if (refundStatus !== "succeeded") refundStatus = await settleRefund(order, { create: refundStatus === "pending" });
      } catch (e) {
        console.error("[refund] not confirmed for order", order.id, "-", (e as Error)?.message ?? e);
        return json({ error: "Order cancelled. Refund is not confirmed; check Orders or contact support.", code: "refund_pending" }, 502);
      }
      const refunded = refundStatus === "succeeded";
      return json({ ok: true, refunded, refund_status: refundStatus, amount_cents: refunded ? order.total_cents : 0 });
    }

    // ---- scheduled: finish refunds that stalled (check_old_refunds in the database) ----
    if (action === "recover_refunds") {
      const secret = Deno.env.get("NOTIFY_SECRET");
      if (!secret || req.headers.get("x-notify-secret") !== secret) return json({ error: "forbidden" }, 403);
      const { data: due, error } = await admin.rpc("claim_refund_recovery", {});
      if (error) throw error;
      let failed = 0;
      for (const o of due) {
        try {
          if (!o.payment_intent_id) Object.assign(o, await findLostPayment(o));
          if (o.payment_intent_id) await settleRefund(o, { create: o.refund_status === "pending" });
        } catch (e) {
          failed++; // One bad order must not stop the rest. Its next try is already booked.
          console.error("[refund] recovery failed for order", o.id, "-", (e as Error)?.message ?? e);
        }
      }
      try {
        await alertRefundProblems(body);
      } catch (e) {
        console.error("[refund] alert failed -", (e as Error)?.message ?? e);
        return json({ error: "Refunds checked, but the alert was not delivered" }, 502);
      }
      // Reaching here is what "completed" means. An alert nobody could receive does not count.
      const { error: doneError } = await admin.from("refund_check_config").update({ last_ok_at: new Date().toISOString() }).eq("only_row", true);
      if (doneError) throw doneError;
      return json({ ok: true, checked: due.length, failed });
    }

    // ---- student: paid checkout ----
    if (action === "create_checkout") {
      const { device_key, student_name, phone, vendor_id, items, checkout_key } = body as {
        device_key: string; student_name: string; phone?: string; vendor_id: string; checkout_key?: string;
        items: { menu_item_id: string; variant_id?: string; modifier_ids?: string[]; quantity: number }[];
      };
      if (typeof device_key !== "string" || device_key.length < 16 || device_key.length > 200 || typeof student_name !== "string" || !student_name.trim() || student_name.length > 100 || (phone != null && (typeof phone !== "string" || phone.length > 32)) || typeof vendor_id !== "string" || !items?.length) return json({ error: "Missing order details" }, 400);
      // Optional so an app page cached before this existed can still order.
      if (checkout_key != null && (typeof checkout_key !== "string" || !/^[\w-]{16,100}$/.test(checkout_key))) return json({ error: "Missing order details" }, 400);
      // Bound the array: every element becomes a row insert, so an unbounded
      // list is a cheap way to make one request do unbounded database work.
      if (!Array.isArray(items) || items.length > 20) return json({ error: "1-20 items per order" }, 400);

      if (items.some((i) => !i || typeof i.menu_item_id !== "string" ||
        !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 20 ||
        (i.variant_id != null && typeof i.variant_id !== "string") ||
        (i.modifier_ids != null && (!Array.isArray(i.modifier_ids) || i.modifier_ids.length > 4 ||
          i.modifier_ids.some((id) => typeof id !== "string") || new Set(i.modifier_ids).size !== i.modifier_ids.length)))) {
        return json({ error: "Invalid menu choices or quantity" }, 400);
      }
      const { data: vendor } = await admin.from("vendors").select("*").eq("id", vendor_id).maybeSingle();
      if (!vendor || vendor.status !== "approved") return json({ error: "Truck not available" }, 400);
      if (!vendor.is_open || vendor.orders_paused) return json({ error: "This truck isn't accepting orders right now" }, 400);
      if (!vendor.payout_account_id) return json({ error: "This truck isn't set up for card payments yet", code: "no_card_payments" }, 400);

      // Load every referenced item, scoped to this vendor and available.
      const ids = [...new Set(items.map((i) => i.menu_item_id))];
      const { data: menu } = await admin.from("menu_items")
        .select("id,name,price_cents").eq("vendor_id", vendor_id).eq("is_available", true).in("id", ids);
      if (!menu || menu.length !== ids.length) return json({ error: "Some items are no longer available" }, 400);

      // Variants and modifiers for exactly those items. Filtering by
      // menu_item_id IN (this vendor's items) means a variant or modifier from
      // another item — or another truck — is never loaded, so a foreign id sent
      // by the client cannot match anything in the checks below.
      const { data: variants, error: variantsError } = await admin.from("menu_item_variants")
        .select("id,menu_item_id,label,price_cents,allows_modifiers").in("menu_item_id", ids);
      const { data: modifiers, error: modifiersError } = await admin.from("menu_item_modifiers")
        .select("id,menu_item_id,label,price_cents,kind").in("menu_item_id", ids);
      if (variantsError || modifiersError) throw new Error("Menu choices unavailable");
      const variantsByItem = new Map<string, any[]>();
      for (const v of variants ?? []) {
        const arr = variantsByItem.get(v.menu_item_id) ?? [];
        arr.push(v); variantsByItem.set(v.menu_item_id, arr);
      }

      // Recompute every price here. The client sends only choices — which item,
      // which size, which toppings — and a display price it does NOT get to
      // decide. This is the single source of truth for what the card is charged.
      let total = 0;
      const lines: { name: string; unit: number; qty: number; item_id: string }[] = [];
      for (const i of items) {
        const m = menu.find((x) => x.id === i.menu_item_id);
        if (!m) return json({ error: "Some items are no longer available" }, 400);
        const qty = i.quantity;

        const itemVariants = variantsByItem.get(m.id) ?? [];
        let variant: any = null;
        if (i.variant_id) {
          variant = itemVariants.find((v) => v.id === i.variant_id) ?? null;
          if (!variant) return json({ error: "That size isn't available for this item." }, 400);
        } else if (itemVariants.length > 0) {
          // Sold by size, but none was chosen. Refuse rather than guess —
          // guessing would charge a whole-pie price for a slice, or the reverse.
          return json({ error: "Choose a size for " + m.name + "." }, 400);
        }

        // Some sizes can't be customised (a slice is "not customizable"). Refuse
        // toppings on them rather than silently charging for something the
        // kitchen won't make.
        if ((i.modifier_ids?.length ?? 0) > 0 && variant && variant.allows_modifiers === false) {
          return json({ error: "That size can't have toppings added." }, 400);
        }

        let unit = variant ? variant.price_cents : m.price_cents;
        const chosenMods: any[] = [];
        for (const mid of i.modifier_ids ?? []) {
          const mod = (modifiers ?? []).find((x) => x.id === mid && x.menu_item_id === m.id);
          if (!mod) return json({ error: "One of the add-ons isn't available for this item." }, 400);
          chosenMods.push(mod);
          unit += mod.price_cents;
        }
        // A sauce (e.g. the free white-sauce swap) is not a topping and does not
        // count toward the cap. Everything else does.
        const sauces = chosenMods.filter((x) => x.kind === "sauce");
        const toppings = chosenMods.filter((x) => x.kind !== "sauce");
        if (sauces.length > 1) return json({ error: "Choose one sauce." }, 400);
        // Daily Dough caps a pizza at three toppings. Enforce it here too, not
        // just in the app, so a crafted request can't stack fifteen.
        if (toppings.length > 3) return json({ error: "Up to 3 toppings per pizza." }, 400);

        // The kitchen ticket and the receipt both read this label, so it has to
        // describe the whole choice even if the menu changes afterwards. Sauce
        // sits with the size (it modifies the base); toppings follow the "+".
        const label = m.name
          + (variant ? " (" + variant.label + (sauces.length ? ", " + sauces.map((x) => x.label).join(", ") : "") + ")" : "")
          + (toppings.length ? " + " + toppings.map((x) => x.label).join(", ") : "");

        total += unit * qty;
        lines.push({ name: label, unit, qty, item_id: m.id });
      }

      if (!Number.isSafeInteger(total) || total < 50 || total > 100000) return json({ error: "Order total must be between $0.50 and $1,000" }, 400);

      // Upsert, so two first-ever taps at once cannot collide creating the student.
      // A blank phone is left out rather than erasing the saved one.
      const { data: student, error: studentError } = await admin.from("students").upsert({
        device_key, full_name: student_name.trim(), ...(phone?.trim() ? { phone: phone.trim() } : {}),
      }, { onConflict: "device_key" }).select("id").single();
      if (studentError) throw studentError;

      // The same cart in a different order is still the same cart.
      const sortKey = (ln: { item_id: string; name: string }) => ln.item_id + "|" + ln.name;
      lines.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));

      const { fee, safeBps, safeFixed } = computePlatformFeeCents(total);
      console.log("[fee_debug] " + JSON.stringify({
        total_cents: total,
        raw_FEE_BPS: FEE_BPS,
        raw_FEE_FIXED_CENTS: FEE_FIXED,
        used_bps: safeBps,
        used_fixed_cents: safeFixed,
        computed_fee_cents: fee,
        computed_fee_dollars: (fee / 100).toFixed(2),
        expected_7pct_cents: Math.round(total * 0.07),
        expected_7pct_dollars: (Math.round(total * 0.07) / 100).toFixed(2),
      }));
      const params = {
        mode: "payment",
        payment_method_types: ["card"],
        line_items: lines.map((ln) => ({
          quantity: ln.qty,
          price_data: { currency: "usd", unit_amount: ln.unit, product_data: { name: ln.name } },
        })),
        payment_intent_data: { application_fee_amount: fee, transfer_data: { destination: vendor.payout_account_id } },
        success_url: APP_URL + "/index.html?paid=1",
        cancel_url: APP_URL + "/index.html?pay_cancelled=1",
      };
      const claim = {
        p_student_id: student.id, p_vendor_id: vendor_id, p_checkout_key: checkout_key ?? null,
        // Everything sent to Stripe. Any difference from the open checkout means a new order.
        p_params: JSON.stringify(params),
        // The order starts as 'pending_payment', which keeps it out of the vendor's
        // queue and off their alerts until the webhook confirms Stripe took the money.
        p_total_cents: total, p_pickup_code: String(Math.floor(1000 + Math.random() * 9000)),
        p_lines: lines.map((ln) => ({
          menu_item_id: ln.item_id, item_name_snapshot: ln.name, unit_price_cents: ln.unit, quantity: ln.qty,
        })),
      };
      const alreadyPaid = () => json({ error: "You already paid for this order. Check Orders.", code: "already_paid" }, 409);

      // Each pass either answers or clears one stale checkout out of the way. The
      // limit only matters if tabs keep replacing each other's carts.
      for (let pass = 0; pass < 5; pass++) {
        const { data: claimed, error: claimError } = await admin.rpc("claim_checkout", claim);
        if (claimError) throw claimError;
        const { outcome, order } = claimed;
        if (outcome === "paid") return alreadyPaid();

        if (!order.checkout_session_id) {
          // New, or an earlier request died before saving its session. Asking again with the
          // order's own parameters returns that same session, so it can be used or closed.
          let session;
          try {
            session = await openSession(order.id, {
              ...JSON.parse(order.checkout_params), metadata: { order_id: order.id },
              // From the order, not the clock, so a retry sends identical parameters.
              // Stripe's minimum is 30 minutes; the extra 5 leave room for a retry.
              expires_at: Math.floor(Date.parse(order.created_at) / 1000) + 2100,
            });
          } catch (e) {
            const status = (e as { status?: number }).status, msg = (e as Error).message;
            console.error("[checkout] no session for order", order.id, "-", msg);
            // Another request is still opening this same session; leave its order alone.
            if (status === 409) return json({ error: "Your payment page is still opening. Try again in a moment." }, 409);
            // Stripe may have done the work. Keep the order, so the next tap finds out.
            if (status === undefined || status === 429) throw e;
            // Stripe repeats this same error for this order, even if it did make a session.
            session = await findSession(order);
            if (!session) {
              // Take the order back, or the student keeps seeing a ghost order.
              await cancelUnpaid(order.id, null);
              if (outcome !== "new") continue; // An old order that can't be opened any more.
              // A truck whose Connect account has no transfers capability is not a
              // server fault and the student can do nothing about it, so it must not
              // surface as the generic "something went wrong". This is the same
              // situation as having no payout account at all — onboarding is simply
              // unfinished — so it returns the same code the app already handles.
              if (/capabilit|transfers|charges_enabled|not.*activated/i.test(msg)) {
                return json({
                  error: "This truck hasn't finished setting up card payments yet — check back soon.",
                  code: "no_card_payments",
                }, 400);
              }
              throw e;
            }
          }
          // Save the session even if the order was cancelled meanwhile, so Stripe's
          // later events for it still match. Only a live order is sent to payment.
          const { data: bound, error: bindError } = await admin.from("orders")
            .update({ checkout_session_id: session.id }).eq("id", order.id).select("status").single();
          if (bindError) throw bindError; // Do not redirect until the binding is durable.
          if (bound.status === "cancelled") {
            try {
              await stripe("checkout/sessions/" + session.id + "/expire");
            } catch (e) {
              // Usually already closed by the request that replaced this cart.
              console.error("[checkout] could not expire session for order", order.id, "-", (e as Error).message);
            }
            return json({ error: "This checkout was replaced by a newer one. Try again." }, 409);
          }
          order.checkout_session_id = session.id;
        }

        const path = "checkout/sessions/" + order.checkout_session_id;
        let open = await stripe(path, undefined, "GET");
        if (outcome === "replace" && open.status === "open") {
          try {
            open = await stripe(path + "/expire");
          } catch (e) {
            // Most likely paid or expired a moment ago; the fresh read decides.
            console.error("[checkout] could not expire session for order", order.id, "-", (e as Error).message);
            open = await stripe(path, undefined, "GET");
          }
        }
        if (open.status === "complete") {
          // Paid, but the webhook has not landed. Free the slot so a deliberate
          // second order works; the webhook still places this one.
          const { error } = await admin.from("orders").update({ checkout_open: false }).eq("id", order.id);
          if (error) throw error;
          if (!checkout_key) return alreadyPaid();
          continue;
        }
        if (open.status === "expired") { await cancelUnpaid(order.id, open.id); continue; }
        if (outcome === "replace") throw new Error("Previous checkout is still open");
        // This tab's key may not be the one that opened this checkout. Tie it before handing
        // the page over, so after payment this key is recognized as paid too.
        if (checkout_key) {
          const { error } = await admin.from("checkout_keys").upsert(
            { student_id: student.id, vendor_id, checkout_key, order_id: order.id }, { onConflict: "student_id,vendor_id,checkout_key" });
          if (error) throw error;
        }
        return json({ url: open.url, order_id: order.id, pickup_code: order.pickup_code });
      }
      return json({ error: "Your cart is open in another tab. Close it and try again." }, 409);
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    // Deliberate refusals above are returned via json() and keep their wording.
    // Anything reaching here is unexpected — Stripe or Postgres text, which can
    // name internals — so it is logged and the caller gets something generic.
    console.error("[stripe] unhandled:", (e as Error).message);
    return json({ error: "Something went wrong. Try again in a moment." }, 400);
  }
});


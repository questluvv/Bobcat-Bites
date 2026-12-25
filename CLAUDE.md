# Bobcat Bites: agent rules

Food-truck pre-order PWA for UC Merced. Frontend is vanilla JS (student app, vendor_app.html, admin_app.html) served from Cloudflare Worker at bobcat-bites.com. Backend is Supabase project gqwihtfjmxqxkzssnsrk with edge functions api, stripe, notify. Payments are Stripe Connect Express, about 7% platform fee.

## Ground truth
- Test and verify only on https://bobcat-bites.com. Never questluvv.github.io, which is a retired, CORS-blocked mirror.
- Vendor payouts use Stripe-hosted Connect onboarding. Never build bank, SSN, or EIN input fields.
- Trucks are matched to logins by vendors.owner_user_id. A truck with no owner cannot run vendor_onboard.
- Platform secrets are per-platform: STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET. Webhook endpoints are mode-specific, so a key swap must come with a matching webhook secret.
- Stripe was in live mode as of 2026-08-23. Treat any money path as real.

## Hard rules
1. Never echo, log, commit, or paste secret values (keys, webhook secrets, PINs, VAPID private keys, service tokens). Refer to them by name only.
2. Never change live state without an explicit yes from Quest in this session: secrets, Stripe config, DB writes, edge function deploys, or pushes to main.
3. Never commit to main. Branch per task: claude/<task> or codex/<task>. One PR per task, one commit per task.
4. No silent catches. Every catch must log the error. This has caused two misdiagnoses already.
5. "Looks right when read" is not verification. Record the command, query, or page load and its output.
6. Money paths (fee, payout, refund, webhook) need a test that records exact cents values.
7. Never delete order or payment rows. Cancel instead, and only when payment_intent_id is null.

## Known open items (check before assuming)
- Twilio was on trial and returned 572002 as of 2026-08-23. SMS to real students stays blocked until the account is upgraded.
- notify trial fallback only matches 572006. Real errors seen were 572002 and 0, so the fallback is dead code.
- The vendor payout card hides silently when stripe status returns enabled:false. Its catch needs a console.warn.
- Admin app on production is unverified.
- NOTIFY_SECRET was exposed in a session transcript. Rotation is pending.
- VAPID private key has a hardcoded fallback in notify source.
- Schema, RLS, and triggers are not in git. supabase/ has only functions.

## Coordination
- Before editing a file, check for a claim at claims/<resource>.lock. Create one and remove it when done.
- At the end of a session, write handoffs/<YYYY-MM-DD>-<agent>-<task>.md: what changed, what was verified and how, what wasn't, next step, and anything needing Quest.
- Read the latest handoff for a resource before touching it.

## Commands
- Read-only Supabase checks are fine. Use execute_sql with SELECT only unless Quest approves a write.
- Before any deploy, confirm the function version and run a probe.

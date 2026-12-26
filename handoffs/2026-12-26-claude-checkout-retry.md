# Stop double charges on checkout retries (2026-12-26, claude)

Branch claude/checkout-retry, started from claude/order-safety-fixes at
99b4a06afc3e321e238e9fdc57400b4bbd605975 and now includes it up to 802fffa431a6ebf8a19352ad9e289c00d5fb8dcd.
Not merged or deployed. No live database, Stripe or Supabase change. Merge only after claude/order-safety-fixes.

## The problem, reproduced
Every tap on Pay created a new order and a new Stripe session. Against the old function on a local
PostgreSQL, ten simultaneous 1800-cent taps returned ten different payment pages.

## What changed
- `supabase/migrations/20261226090000_checkout_attempts.sql`: `claim_checkout` creates the order and its items
  together, under a lock on the student. A unique index allows one open checkout per student and truck.
- `supabase/functions/stripe/index.ts`: reuses the open session, sends a Stripe idempotency key per order,
  retries lost connections with it, and closes the old session before a changed cart gets a new one.
- `index.html`: tabs share one checkout key until payment. After payment, a leftover tab is asked before paying again.

## Behavior to know
- One device can hold one unpaid checkout per truck. Paying for a different cart closes the earlier payment page.
- Sessions now last 35 minutes from the order, not 30, so a late retry still meets Stripe's 30-minute minimum.
- An app page cached from before this change sends no key. It still cannot open two unpaid checkouts, but a
  leftover old tab can start a second order after the first is paid.
- Two different devices are two students to the server, so they are not linked.

## Verified
- `npm test`: 25 pass, 0 fail.
- `npm run test:db` on disposable local PostgreSQL 16.16 with a simulated Stripe: 41 pass, 0 fail
  (17 for checkout, 24 for refunds).
- All 12 migrations and tests/order-boundaries.sql pass in PGlite.
- Stripe's error-handling docs: v1 keys are kept at least 24 hours, replay the first saved response, and refuse
  changed parameters. A 409 can mean the key is in use.

## Not verified
- Real Stripe test mode, Deno type check, real Supabase, a real phone. No browser was opened.

## Next
Codex reviews the exact commit. Rehearse with the payment fixes: migration first, then the stripe function, then the page.

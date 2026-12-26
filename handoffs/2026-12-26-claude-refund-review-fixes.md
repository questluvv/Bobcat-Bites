# Fixes for Codex's payment review (2026-12-26, claude)

Branch claude/order-safety-fixes, commits on top of 99b4a06afc3e321e238e9fdc57400b4bbd605975.
Not merged or deployed. No live database, Stripe or Supabase change. The two December migrations are still
unapplied, so both were edited in place.

## Fixed
1. A refund that succeeded and is later rejected by the bank is recorded as failed. An older success cannot undo it.
2. Refund events are matched by payment, not metadata. Refunds on active orders and partial refunds become
   `needs_review`. Refunds matching no order or several go to `payment_exceptions`.
3. Stalled refunds: a "Refunds not finished" list with a retry button in the vendor app, and `check_old_refunds()`
   every 15 minutes, which retries through the stripe function and alerts the operator.
4. Stripe is asked for existing refunds before one is made, the amount is sent explicitly, and a partial refund is
   never topped up.
5. `refund_reversal_status` flags a refund that did not also return the truck's transfer and our fee.
6. Clearing access removes the key first and restarts other tabs.
7. A student page no longer removes or replaces a truck's alert subscription in the same browser.
8. Failed loads keep the last orders and say they are old. Failed lookups are errors, not "never paid".
9. The cancellation message says the refund is not confirmed yet.
10. Draining open checkouts and reloading the truck's app are release gates in docs/restart/deployment.md.
11. A paid order whose payment was never saved (found by the moderator). Cancelling now asks Stripe for the
    checkout session, by saved id or by the `order_id` on sessions created around that time. Paid: refunded in full.
    Confirmed unpaid: cancelled with no refund and no message. Unknown: `needs_review`, an operator alert, and
    another look every 15 minutes. A payment that lands after a cancellation is saved and refunded too.

## Verified
- Codex's findings 1, 2, 4 and 5 failed in new tests first. For 3, the server retry already worked; the scheduled
  check and lost-answer cases failed first.
- `npm test`: 24 pass, 0 fail. `npm run test:db` on local PostgreSQL 16.16 with a simulated Stripe: 24 pass, 0 fail.
- Exact cents: 1750 charge, 123 fee, 1627 to the truck. A full refund returns 1750, 1750 of transfer and 123 of fee.
- All 11 migrations and tests/order-boundaries.sql pass in PGlite.
- Seven refund tests that relied on mocks were replaced by the database tests.

## Not verified
Real Stripe test mode, Deno type check, real Supabase, pg_cron (the test database has none), and the new vendor
refund list on a real screen.

## Needs a person at release
- Set the placeholders in `check_old_refunds()` by hand, the same values `alert_stuck_payments` uses.
- Add refund.created, refund.updated and refund.failed to the live Stripe webhook.
- Past cancelled orders with no payment id need a one-time check against Stripe. The migration cannot tell a lost
  payment from an abandoned checkout.
- A failed refund cannot be resent automatically. Stripe says to pay the student another way.

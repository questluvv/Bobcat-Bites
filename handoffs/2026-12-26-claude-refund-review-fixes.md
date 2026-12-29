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

## Second review (Codex on 802fffa)
- A1: the scheduled check calls only the address in `refund_check_config.functions_url`. It is empty until set by
  hand for each project. While empty nothing is called and `refund_problems` says the check is not set up.
- A2: each try books the next one first (15 minutes, doubling, at most a day), so failing refunds cannot block others.
- A3: the database now makes one call, to the stripe function, which does the work, sends the alert and then records
  `last_ok_at`. notify answers 502 when nobody was reached. If the check has not finished for an hour, or an alert
  could not be delivered, that shows in `refund_problems`, and the admin app lists those on its first screen.
- A4: a truck share or fee still unchecked after an hour is a problem.
- A5: only the payment the database returns is refunded. A session naming another order, more than one match, or an
  incomplete Stripe search decides nothing and leaves `needs_review`.
- A6: one alert per problem per day, for 30 days. The problem itself stays listed until it is solved.
- A7: signing out or changing account empties the vendor app's orders, refunds and menu; late answers are dropped;
  a refund list that did not refresh says so.
- A8: the in-memory key, cart and shown orders are gone before the first wait.
- A late paid event for a cancelled order with no saved session marks it `needs_review`; the check then looks the
  payment up and refunds it.

Known limits, left on purpose: recovery still uses NOTIFY_SECRET rather than its own credential; payment_exceptions
counts Stripe events, not distinct refunds; the vendor app's own refund list shows the latest 20 from 30 days (the admin
list has no age limit; it shows 200 and the total); already open old pages keep old code until reloaded; `last_ok_at` shows
that the check stopped but not why, so read the function logs; a vendor claiming an alert subscription in the moment
between a student page's check and its unsubscribe could still lose it.

## Final check (Codex on 8c7ac07)
- Old problems can no longer hide new ones. The view sorts and ages problems before any limit: a stopped check first,
  then those due an alert, then the rest, newest first. The admin app also shows the total.
- The vendor app's profile and menu loaders drop answers that arrive after another account signs in or out.

## Run the tests
Needs a disposable PostgreSQL on this computer (a new, empty database) and PGHOST, PGPORT, PGUSER, PGPASSWORD,
PGDATABASE set. PGHOST must be localhost or 127.0.0.1.

    npm test
    npm install --no-save pg@8
    psql -v ON_ERROR_STOP=1 -f tests/db-bootstrap.sql
    for f in supabase/migrations/*.sql; do psql -v ON_ERROR_STOP=1 -f "$f"; done
    psql -v ON_ERROR_STOP=1 -f tests/order-boundaries.sql
    npm run test:db

## Verified
- Codex's findings 1, 2, 4 and 5 failed in new tests first. For 3, the server retry already worked; the scheduled
  check and lost-answer cases failed first.
- `npm test`: 29 pass, 0 fail. `npm run test:db` on local PostgreSQL 16.16 with a simulated Stripe: 34 pass, 0 fail.
- Second review: against the old code (with empty versions of the new columns and tables, so tests fail on behavior and
  not on missing names) every new test failed. The browser-permission test failed only because its function was missing.
- Exact cents: 1750 charge, 123 fee, 1627 to the truck. A full refund returns 1750, 1750 of transfer and 123 of fee.
- All 11 migrations and tests/order-boundaries.sql pass in PGlite.
- Seven refund tests that relied on mocks were replaced by the database tests.

## Not verified
Real Stripe test mode, Deno type check, real Supabase, pg_cron (the test database has none), and the new vendor
refund list on a real screen.

## Needs a person at release
- Set the placeholders in `check_old_refunds()` by hand, the same values `alert_stuck_payments` uses, and set
  `refund_check_config.functions_url` for that project.
- Three older database functions still name the live project. Replace that address before applying the baseline to a
  test copy (see docs/restart/deployment.md).
- Add refund.created, refund.updated and refund.failed to the live Stripe webhook.
- Past cancelled orders with no payment id need a one-time check against Stripe. The migration cannot tell a lost
  payment from an abandoned checkout.
- A failed refund cannot be resent automatically. Stripe says to pay the student another way.

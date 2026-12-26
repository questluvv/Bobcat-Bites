# Stop double charges on checkout retries (2026-12-26, claude)

Branch claude/checkout-retry, started from claude/order-safety-fixes at
99b4a06afc3e321e238e9fdc57400b4bbd605975 and now includes it up to e77cd4927acab9140d50c8f958b7e076d9105588.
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

## Second review (Codex on 0309751)
- B1: a new `checkout_keys` table ties every key that was handed a payment page to that order. K1 and K2 share one
  1800-cent session, it is paid, and both are told `already_paid`: 1800 cents charged, one session ever made.
- B2: the order keeps the exact request sent to Stripe. An order with no saved session repeats that request first, gets
  the same session back and closes it before a changed cart opens another. If Stripe answered with an error, the
  session is searched for by order. If the search is not certain, nothing new is opened.
- B3: the return address from Stripe no longer clears the checkout key. The key is cleared when the server lists that
  checkout's own order as no longer waiting for payment, and only if it is still the same key.
- B4: the saved device key is read again right before checkout. If it changed, the page reloads instead.
- B5: an order whose request never reached Stripe and is now too old to open is replaced on the same tap.

Known limits, left on purpose:
- While Stripe cannot be reached, or an errored order cannot be searched with certainty (over 100 sessions on the
  platform in those 11 minutes), that student cannot check out at that truck. This is deliberate: waiting is safer than
  a second payable page.
- If tab 1's cart was replaced by tab 2's different cart and tab 2 paid, tab 1 can still buy its own cart.
- A request that is still running when its cart is replaced may return a payment page that is already closed.
- Pages cached before this change send no key, as described above.

## Final check (Codex on a022fd5): a payment landing in the middle of a retry
- Reproduced: K2's order read as unpaid, the webhook committed, the next read found nothing open, and a second
  1800-cent order was made. `claim_checkout` now reads and locks the key's order in one step, then the open order.
- A key moves to another order only if its order was cancelled and never paid. Retrying the key of an order that was
  paid and then cancelled asks before paying again.
- Found while checking the other gaps: a slow request could tie its key back to an old order after the key's newer
  order was paid. `tie_checkout_key` now does that step under the same locks, and nothing else can write the table.
- How the test forces the order: it adds a pause to a copy of the installed function between every pair of statements.
  The pause waits on a lock the test holds. Once PostgreSQL reports the retry waiting there, a second connection runs
  the payment, expiry or cancellation, either whole or begun earlier and committed at that point, and only then is
  the retry released. Every gap is tried with all three events. The original function is put back afterwards.

## Run the tests
The same commands as in handoffs/2026-12-26-claude-refund-review-fixes.md, on this branch. They run both suites.

## Verified
- `npm test`: 31 pass, 0 fail.
- `npm run test:db` on disposable local PostgreSQL 16.16 with a simulated Stripe: 58 pass, 0 fail
  (24 for checkout, 34 for refunds). The four new checkout tests and the two browser tests for B3 and B4 failed on the
  code before this round.
- All 12 migrations and tests/order-boundaries.sql pass in PGlite.
- Stripe's error-handling docs: v1 keys are kept at least 24 hours, replay the first saved response, and refuse
  changed parameters. A 409 can mean the key is in use.

## Not verified
- Real Stripe test mode, Deno type check, real Supabase, a real phone. No browser was opened.

## Next
Codex reviews the exact commit. Rehearse with the payment fixes: migration first, then the stripe function, then the page.

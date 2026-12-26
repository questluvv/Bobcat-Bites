# Review of fix/credential-file-protection-livebase (2026-12-25, claude)

Nothing changed: no code edits, PR or deploy. Verdict: right approach, not ready to merge.

## Must fix
1. `supabase/functions/stripe/index.ts:307`: the refund catch dropped main's "already been refunded" handling.
   Probe with a mocked Stripe error: returns 502, `record_order_refund` never called, order stays `pending`.
2. `claim_order_cancellation` sets `cancelled` before the refund runs, which fires the student message.
   It can say "not confirmed yet" for a refund that then succeeds, and nothing is sent on success.
3. `stripe/index.ts:190` and `:307` are bare `catch {}` with a fixed message, so the cause is lost (CLAUDE.md rule 4).
   Probe: a database error in the webhook returns 500, and the error text is not logged.
4. `vendor_app.html:562` prompts for a pickup code that `:668` already shows the vendor. Quest to decide.
5. `index.html:1128` tells students to clear their order access, but there is no control for it.

## Minor
- The notify subscribe route still deletes by endpoint alone; docs/restart/health.md says that is scoped to device_key.
- ETA is no longer recorded in the order timeline.

## Release notes
- The migration revokes direct order updates, so the current vendor app stops working until the new one is live.
- Stripe live webhook sends only checkout.session.completed and .expired. The branch also expects
  checkout.session.async_payment_succeeded and refund.created/updated/failed.
- Live migration versions differ from repo filenames; do not run a blanket `db push`.

## Verified
- `npm test`: 18/18 locally. GitHub regression run on edeb198: success (includes the SQL suite).

## Not verified
- Staging, real Stripe test mode, the new vendor app on a phone.

# Update: fixes made on claude/order-safety-fixes

One local commit on top of edeb198. Not pushed, merged or deployed. Quest chose one-tap pickup.
All five "Must fix" items are done, plus the ETA note. The subscribe-route item is still open.

## Verified
- `npm test`: 24/24, including exact cents for a 1750 dashboard refund and a 1000 + 750 partial case.
- All migrations and tests/order-boundaries.sql pass in PGlite (in-process Postgres, local scratch).

## Not verified
- Any browser or phone, real Stripe test mode, or a real student message.

## Release notes
- The stripe function now needs NOTIFY_SECRET. It is a project-wide function secret, so it should already be available.
- record_order_refund now returns text, and vendor_transition_order has no pickup code argument.

## Next step
- Push and open the PR, then rehearse in a staging project.
- Local commit: 7daac3f on claude/order-safety-fixes.

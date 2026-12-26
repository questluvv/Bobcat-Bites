# Release gates, deployment and recovery runbook

Status: review branch only. No production deploy, live database migration, charge, refund or secret change is authorized by this runbook itself. Prepare and review staging evidence first; live access and consequential operating decisions require the responsible operator. Existing paid orders remain obligations even while new ordering is paused.

## Explicit paid-pilot blockers

- [ ] Verify live schema, view/function privileges, RLS, column grants and active edge-function revisions against source; resolve any unexpected drift. Prove customer/customer, vendor/vendor and admin isolation with synthetic accounts.
- [ ] Node and disposable PostgreSQL regression suites pass; Deno check and real Supabase staging integration pass. Exercise races with parallel requests: checkout duplication, accept vs cancel, pickup vs cancel, duplicate pickup, webhook replay/out-of-order, and lost provider response.
- [ ] Close transactional checkout/idempotency and recovery gaps (H07/H09); new checkout must survive a lost response without a second payable attempt.
- [ ] Reconcile all pre-existing pending payments, paid orders, cancelled/refund obligations and vendor balances against provider evidence; no unexplained money differences. Resolve legacy sessions without checkout_session_id before switching webhook logic.
- [ ] Check past cancelled orders that have no `payment_intent_id` against Stripe, by the `order_id` on each checkout session. Older code could cancel a paid order without a refund when saving the payment had failed. The migration cannot tell these from abandoned checkouts, so it does not flag them.
- [ ] Drain open checkouts: with new checkout paused, wait until no order is `pending_payment` without a `checkout_session_id` and every open Stripe session is paid or expired. A payment made on a page opened before the migration has no session on its order, so the new webhook refuses it.
- [ ] The truck reloads and is verified on the new vendor app before checkout reopens: a person at the truck reloads, then confirms, marks ready and picks up one synthetic order. Old tabs cannot move orders after the migration, and may misreport a cancellation.
- [ ] `check_old_refunds()` has its placeholders set by hand (the same values `alert_stuck_payments` uses), `refund_check_config.functions_url` is set to THIS project, its schedule exists in `cron.job`, and one synthetic stalled refund was recovered by it. The admin app shows no "scheduled refund check" problem an hour later. The Stripe webhook sends refund.created, refund.updated and refund.failed.
- [ ] On a test copy, the three older database functions (`notify_new_order`, `notify_status_change`, `alert_stuck_payments`) still name the live project. Replace that address in the baseline before applying it there. They are not redefined in a migration because that would overwrite their live secret with a placeholder.
- [ ] Durable notification outbox, retries/dead-letter, last-updated/offline state and staffed missed-order escalation proven. Confirm SMS consent/opt-out and actual provider/carrier delivery evidence; queued is not delivered.
- [ ] Refund worker/reconciliation queue owned and tested, including pending→succeeded, failed/needs-action, webhook failure and manually/partially refunded cases. Do not issue new refund attempts blindly after provider idempotency retention expires.
- [ ] Backups and restoration rehearsed in an isolated environment, including external payment reconciliation after point-in-time recovery. Proposed RPO 15 minutes and RTO 2 hours require operator approval and a plan supporting them; they are not current guarantees.
- [ ] Individual administrator access, vendor verification/session controls, retention/deletion workflow and accurate disclosures validated.
- [ ] Named support/incident operator and backup present for each window; committed vendors sign off on service hours/location/menu/capacity/cancellations/no-shows/fees/payout liability; full payable total and realistic ETA shown.
- [ ] Accessible mobile and weak-network walkthroughs pass; cart/attempt preserved, no “uncharged” claim inferred from elapsed time or URL, no private data cached.

If any box is open, use synthetic rehearsal rather than public paid ordering. Broader promotion additionally requires observed dependable fulfillment, vendor willingness to continue and measured contribution margin.

## Read-only evidence request

Use dashboards or least-privileged access; do not put secrets/customer rows in chat, commits, screenshots or tickets. Capture only sanitized counts, config names, revision IDs and pass/fail evidence:

- Hosting: active domain, redirects, Workers deployment SHA, Pages/Netlify status, headers/CSP, service-worker revision/cache behavior, rollback target.
- Supabase: deployed migration list and schema diff; table/view owners, role/table/column/default grants, RLS policies, security-definer search paths/execute privileges, function versions and JWT gateway configuration. Stripe webhook and guest API need appropriate gateway exceptions while each handler still validates identity/signature itself.
- Stripe: mode consistency and webhook event subscriptions/signing-secret presence (not values); pending sessions, webhook delivery failures/age, payment/refund/transfer/payout exceptions, Connect charges/payout/transfers capabilities and requirements. Existence of payout_account_id alone is not readiness.
- Notifications/operations: delivery status, subscription failures, opt-outs, outbox/dead-letter counts, monitoring alert route/coverage, backup/PITR availability and last restore drill. Historical source notes about incomplete A2P are not current confirmation.
- Privacy: processors/subprocessors, retained fields and logs, access/deletion request handling, retention/legal requirements and vendor data sharing agreements.

## Staging validation

1. Provision disposable Supabase and Stripe test-mode resources. Disable real SMS/push and use controlled test subscriptions; no production customer export. Pin dependency/runtime versions and record deployment SHAs.
2. For the portable SQL fixture only: `psql -v ON_ERROR_STOP=1 -f tests/db-bootstrap.sql`, apply migrations in order, then `psql -v ON_ERROR_STOP=1 -f tests/order-boundaries.sql`. Bootstrap creates fake auth roles/users and a no-network net.http_post stub. NEVER run bootstrap on a live Supabase project. CI uses PostgreSQL 16 and synthetic data.
3. For a real staging Supabase restore, review baseline placeholders and extension requirements; provision notification secrets outside Git through the approved secrets mechanism. Do not apply the historical baseline over the existing production database or assume its comments prove current state. Move trigger secrets to restricted secret storage as follow-up; do not copy literal secrets into reviewed SQL.
4. Apply new additive migrations, deploy all three edge functions and compatible vendor/student UI together in staging. Functions fail closed if schema missing. Test approved/suspended vendor, foreign order, invalid option/quantity, unavailable item, declined payment, unpaid completion, replay/out-of-order/failed webhook, delayed payment, refund pending/failed/success, wrong/duplicate pickup, background alerts, blocked notifications and weak connection.
5. Verify provider totals/fees/transfers/refunds with actual test events; verify bank payout behavior separately when authorized. Test receipt email configuration rather than promise it from source alone.
6. Run `npm test`; run Deno type checks against pinned imports in the edge environment. Record SQL/staging and restore results separately from mocked Node results.

## Production rollout proposal (not executed)

1. Choose a low-traffic maintenance window with operator/vendor acknowledgement. Pause NEW checkouts server-side and close/pause vendors. Keep webhooks, order status, support, fulfillment and refunds running for existing obligations. A UI-only closed banner is insufficient.
2. Capture deployed revisions, restricted schema/grants snapshot and verified backup/PITR point. Reconcile/finish or explicitly map all legacy in-flight sessions; do not set checkout_session_id from an unverified browser claim. Do not blanket-cancel uncertain payments.
3. Review and apply ONLY the new migrations after checking schema compatibility. Historical cancelled paid rows become needs_review, not assumed refunded. Existing pending orders without session binding are intentionally rejected for reconciliation. Securely configure provider subscriptions for checkout completed/expired/async success and refund created/updated/failed in matching mode.
4. Deploy compatible edge functions, then vendor/student assets. Clear/update service-worker shell and verify loaded revision. Existing old vendor tabs must refresh because direct order writes now fail. Database permissions must remain restrictive even if a client is stale.
5. Verify live domain/version/headers, gateway behavior, restricted view/RPC access and monitor alert delivery. Open only committed pilot vendors with a low cap after approved controlled transaction/reconciliation. An authorized minimal real payment/refund/payout exercise is a separate consequential decision; test-mode success does not establish bank settlement.
6. Monitor webhook errors, old pending-payment age, refund pending/failed age, unaccepted paid orders, vendor polling freshness and payout exceptions. Operator owns every exception before service closes. Record release decision and known limits.

## Rollback and incident handling

Stop NEW checkout on privacy/money/systemic fulfillment failure; maintain current-order processing and payment/refund webhooks. Roll back compatible application/function revisions only after checking schema compatibility. Keep additive schema and restricted grants; do not re-enable arbitrary browser order writes to make an old UI work. If necessary use a minimal maintenance client while operator resolves paid orders.

Never restore a pre-payment database snapshot and resume ordering blindly: provider money can be newer than restored rows. Restore into isolation, reconcile provider sessions/intents/refunds/transfers since recovery point, reconstruct verified obligations/audit and confirm vendor queues before cutover. Keep a sanitized incident timeline with impact counts, action owner, customer communication and follow-up. Rotate any confirmed exposed credentials through provider tools; never copy their values into incident reports.

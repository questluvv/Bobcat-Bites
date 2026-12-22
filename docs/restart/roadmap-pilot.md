# Thirty-day restart and campus pilot

Planning window: December 22, 2026 through January 20, 2027 (30 calendar days inclusive). Spring instruction starts Tuesday January 19, so there are only two instructional days in this window. January 21 is a useful third service day outside it. Holidays/vendor vacations may reduce workdays. Do not mistake winter-break demand for a semester baseline.

Calendar source: [UC Merced 2026–2027 academic calendar](https://registrar.ucmerced.edu/schedules/academic-calendar/academic-calendar-2026-2027). Spring recess March 22–25 and March 26 holiday should be excluded or separately tagged in retention comparisons.

| Dates | Engineering / operations | Student/vendor validation | Deliverable and gate |
|---|---|---|---|
| Dec 22–28 | Complete source health report and first fixes; obtain read-only deployment/schema/payment exception evidence; run synthetic SQL suite in disposable DB; inventory active publishers | Founder reconfirms 2–3 willing vendors, decision-maker, staffing and January service schedule; 5 student problem interviews about actual meals/fees | Reviewed branch, evidence register, named payment/support owner; no public paid relaunch |
| Dec 29–Jan 4 | Implement transactional checkout attempt/idempotency and order recovery; verify role separation/admin identity; define retention and support policies | Observe or remotely walk through each vendor's current order/payment flow; verify item options, capacity, realistic prep and net payout expectations | Lost-response, duplicate-request, cross-user/vendor tests; written vendor workflow and economics agreement |
| Jan 5–11 | Reconciliation job, pending-refund queue, durable notification outbox; restore/rollback rehearsal and alerts; service-window checks | Rehearse synthetic orders with vendor device asleep/offline, sold-out item, refund pending and wrong pickup code | All P0 acceptance evidence recorded, or keep checkout closed; restore and alert owner signs off |
| Jan 12–18 | Fix rehearsal defects, accessible weak-network checkout/status, full price display, ETA/capacity ranges | 8–12 student usability walkthroughs, including screen-reader/older phone/international student; two vendor lunch rehearsals at realistic workload | Every invited vendor confirms hours/location/menu/prices/support/payout policy; no blocking confusion in payment/acceptance/pickup |
| Jan 19–20 | If gates pass, supervised limited paid service; reconcile daily; make only low-risk fixes between services | 2 committed vendors, 20–40 invited students, one overlapping lunch window; operator on call and at pickup area | Observe actual fulfillment, refunds and vendor workload; pause at first serious privacy/payment issue; no campus-wide promotion |
| Jan 21–Feb 18 follow-up | Continue controlled services and monitor cohorts; resolve evidence gaps before raising cap | Interview first and second-order students; vendor weekly continuation conversation at real commission | Evaluate 14/28-day repeat and margin; no claim of 28-day retention within initial 30 days |

## Pilot design

Vendor names are not yet confirmed in this review. Do not present previously contacted trucks or historical menu seeds as committed partners. Start with two signed-up operators; a third is a reserve after successful rehearsals. Prefer a compact pickup area and overlapping service times, subject to campus authorization and each vendor's confirmed location.

Founder/product lead owns vendor commitment, campus permission, menu/support policies and weekly decision. Engineer owns releases, test evidence, rollback and incident response. Each vendor designates a primary and backup order-device operator. One named support operator owns unaccepted orders, payment/refund exceptions and escalation during every pilot window; substitute must be named before opening.

Use a proposed initial cap of five active orders per vendor and a 30-minute vendor-set pause option; these are hypotheses for rehearsal, not implemented capacity limits or measured kitchen capability. Lower the cap whenever observed service falls behind. Keep walk-up ordering available. Do not require app installation or SMS to retrieve a paid order.

Agree in writing: item inventory/options/hours; commission and processing/refund/chargeback liability; who sets tax and prices; expected payout schedule versus bank availability; cancellation/decline/full-refund rules; support contacts; device connectivity; no-show grace (proposed 15 minutes after ready notice, subject to vendor food-safety policy); no auto-marking uncollected meals as successful pickups. Publish the agreed rules before taking money.

Before opening, perform one synthetic acceptance, delay, ready, code mismatch/correct collection, duplicate collection rejection, decline/refund, temporary pause, sold-out and connection-loss rehearsal per vendor. Then use provider test transactions for payment/refund/transfer/payout scenarios; distinguish them from actual bank payout confirmation.

Proposed service protocol: customer sees payment received/awaiting acceptance; vendor accepts with ETA range; student sees actual ready update; vendor enters student's code to complete one pickup. At a hypothetical two-minute unaccepted threshold, alert the staffed operator; at five minutes, pause new orders and contact vendor; cancel/refund unresolved tickets under published policy. Tune thresholds after rehearsal. Escalation automation is a backlog item, not present functionality.

Stop immediately for unauthorized data access, unexplained extra charge, payment/order mismatch, systemic missed tickets or inability to reconcile/refund. Keep operator on outstanding orders; do not simply close the page or restore a stale database. Pause new checkout, preserve minimal incident evidence and follow the deployment runbook.

After each service, compare expected and actual totals/refunds/transfers, review missed/late/wrong pickups and staff interruptions, and interview at least two students and each vendor. Continue only when all money discrepancies are explained, no critical privacy issue is open, and vendors can fulfill without constant founder intervention. Increasing volume requires an explicit weekly review of the measurement table, not a calendar deadline.

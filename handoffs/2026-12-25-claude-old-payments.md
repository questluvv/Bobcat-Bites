# Old payment check (2026-12-25, claude)

## What changed (live)
- Order cc61642a (1750 cents) set from `ready` to `picked_up`, with one status event. Quest approved.
  The food was collected on Sept 6; the vendor forgot to mark it.

## Verified (live Stripe, read-only: charges, refunds, webhook endpoints)
- 3 live charges ever, all Quest's own: 475 (picked up), 825 (refunded 825, succeeded), 1750 (picked up).
- 15 cancelled Quest's Shake orders (11885 cents) are not from this live account. Quest confirmed they were test runs.
- bobcat-bites.com student, vendor and admin pages match main, apart from a script Cloudflare injects.

## Decided
- Daily Dough stays live and is the only live truck.

## Not verified
- A real new-order alert reaching Daily Dough's phone.

## Needs Quest
- Call Daily Dough to get the vendor app open and alerts enabled.

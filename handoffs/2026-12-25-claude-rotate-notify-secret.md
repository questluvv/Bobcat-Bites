# Rotate NOTIFY_SECRET (2026-12-25, claude)

## What changed (live)
- `NOTIFY_SECRET` edge function secret replaced by Quest in the Supabase dashboard.
- The matching literal was replaced in `notify_status_change`, `notify_new_order` and
  `alert_stuck_payments`, in one transaction. Nothing else in those functions changed.
- The new value was generated in Vault as `notify_secret_new`; that staging copy was then deleted.
- No edge function was deployed. No secret value was printed in the session.

## Verified (POST /notify, event `config_check`, sent with pg_net)
- Before: old value -> 200 (request 330).
- After the dashboard save: new value -> 200 (331), old value -> 403 (332).
- After the database switch: value read from each of the three functions -> 200 (333, 334, 335).
- Both notify triggers enabled. No orders created or updated in the preceding 3 hours; no other 403s.

## Not verified
- A real order alert arriving on a device. `config_check` proves authentication only.

## Next step
- The value is still a literal in the three function bodies, so dumping their source exposes it.
  Mask it when reading them. Moving it to Vault is a separate task.
- CLAUDE.md still lists this rotation as pending.

## Needs Quest
- Nothing for the rotation itself.

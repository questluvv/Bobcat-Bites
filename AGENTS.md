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
Last checked 2026-12-25.
- Twilio was on trial and returned 572002 as of 2026-08-23. SMS to real students stays blocked until the account is upgraded.
- Admin app: the live page matches main, but its features are untested on production.
- NOTIFY_SECRET was rotated on 2026-12-25. Its value still sits inside three database functions (notify_status_change, notify_new_order, alert_stuck_payments), so mask it whenever you read their source.
- Checkout retries or a second tab can create two payable orders. Not fixed yet.
- Payment and refund fixes are on claude/order-safety-fixes. Not merged or deployed.
- Live migration versions differ from the filenames in supabase/migrations. Never run a blanket db push.
- Daily Dough Pizza is the only live truck and stays live (Quest, 2026-12-25).

## Coordination
Claude and Codex work at the same time, each in its own folder (a git worktree of the same repo):

| Folder | Used by |
|---|---|
| Bobcat-Bites-claude | Claude |
| Bobcat-Bites-codex | Codex |
| Bobcat-Bites-ws | The shared hub: task board and claims. Do not write code here. |

- **Stay in your own folder.** Never edit files or switch branches in the other agent's folder.
- **Task board:** `../Bobcat-Bites-ws/TASKS.md`. Read it first. Only take a task assigned to you, and update its status when you start, get blocked and finish. It is local and not in git.
- **Claims:** before editing a file, check `../Bobcat-Bites-ws/claims/` for a lock that covers it. If there is one, stop and tell Quest. Otherwise create `<task>.lock` there with your name, branch, the files and the UTC time. Remove only your own lock, when you are done. A `claims/` folder in your own worktree does not count, because the other agent can't see it.
- **Start a task:** `git fetch origin`, then `git switch -c <claude|codex>/<task> origin/main`.
- **Live changes:** one agent at a time, claimed as `live.lock`, and only with Quest's yes (hard rule 2).
- **Review:** the other agent reviews each PR before Quest merges it. Reviewers comment; they do not push to the branch.
- **Handoff:** at the end of a session, write handoffs/<YYYY-MM-DD>-<agent>-<task>.md on your branch: what changed, what was verified and how, what wasn't, next step, and anything needing Quest. Name it on the task board. To read one on the other agent's branch: `git show <branch>:handoffs/<file>`.
- Read the latest handoff for a resource before touching it.
- The repo is public. Keep customer details and private business notes out of every tracked file.

## Commands
- Read-only Supabase checks are fine. Use execute_sql with SELECT only unless Quest approves a write.
- Before any deploy, confirm the function version and run a probe.

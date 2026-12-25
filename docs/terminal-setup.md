# Terminal workspace setup (Bobcat Bites)

Goal: one terminal session, opened from the repo folder, that already knows the project rules, can read live Supabase state, and works on a branch per task.

Run these steps on your PC. Nothing here stores secrets. Keys stay in your environment or your Supabase and Stripe dashboards.

## 1. Install the tools

- **Node.js 18 or newer** (https://nodejs.org), needed for Claude Code.
- **Git** (https://git-scm.com).
- **Claude Code:** `npm install -g @anthropic-ai/claude-code`

Check: `node -v`, `git --version`, `claude --version`.

## 2. Get the repo

```
git clone https://github.com/questluvv/bobcat-bites
cd bobcat-bites
git fetch origin
git checkout claude/add-claude-md
```

Once the `claude/add-claude-md` PR is merged, run `git checkout main && git pull` instead.

## 3. Start a session

From the repo folder, run `claude`. It reads `CLAUDE.md` automatically. Confirm it loaded by asking: "What are the hard rules for this repo?" The answer should list the seven rules.

## 4. Connect Supabase (read-only)

The repo's `.mcp.json` already names the `supabase` and `stripe` servers. Log in when Claude Code prompts you. Use read-only queries unless you approve a write, the same rule the chat sessions follow.

## 5. Work on a task

1. `git checkout main && git pull`
2. `git checkout -b claude/<task>`
3. Claim the file you're editing: create `claims/<resource>.lock` with your name, branch, and UTC time. Delete it when you finish.
4. Make the change. Verify it on https://bobcat-bites.com, not github.io. Record the command or page load you used.
5. Commit with a clear message, push the branch, and open a PR. Don't push to `main`.
6. Write `handoffs/<YYYY-MM-DD>-<agent>-<task>.md` before you close the session.

## 6. Things that still need you

- Anything that changes live state (secrets, Stripe, database writes, deploys) needs your yes in the session.
- Twilio upgrade, `NOTIFY_SECRET` rotation, and the VAPID key move are on the open list in `CLAUDE.md`.

## Troubleshooting

- **`claude: command not found`:** reopen the terminal, or check that npm's global bin folder is on your PATH.
- **Claude doesn't mention the rules:** confirm you started `claude` from the repo root, not a subfolder.
- **Push rejected:** you're probably on `main`. Create a `claude/<task>` branch first.

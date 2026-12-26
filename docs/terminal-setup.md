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

From the repo folder, run `claude`. It reads `CLAUDE.md`, which loads the shared rules in `AGENTS.md`. Confirm it loaded by asking: "What are the hard rules for this repo?" The answer should list the seven rules.

## 4. Connect Supabase (read-only)

The repo's `.mcp.json` already names the `supabase` and `stripe` servers. Log in when Claude Code prompts you. Use read-only queries unless you approve a write, the same rule the chat sessions follow.

## 5. Run Claude and Codex together

Each agent has its own folder next to the hub. Open two terminals:

```
cd ../Bobcat-Bites-claude
claude --add-dir ../Bobcat-Bites-ws
```

```
cd ../Bobcat-Bites-codex
codex --add-dir ../Bobcat-Bites-ws
```

`--add-dir` lets each one update the shared task board and claims in the hub. Codex may ask before each commit, because it protects git data by default. That is expected.

Install Codex with `npm install -g @openai/codex`.

To create the folders on a new computer, run this from the hub folder:

```
git worktree add --detach ../Bobcat-Bites-claude origin/main
git worktree add --detach ../Bobcat-Bites-codex origin/main
```

## 6. Work on a task

1. Write the task in `TASKS.md` in the hub and assign it to one agent.
2. Tell that agent: "Read AGENTS.md and the task board, then do your next task."
3. It claims the files, makes a branch, does the work, opens a PR and writes a handoff.
4. Ask the other agent to review the PR.
5. You merge.

Anything that changes live state (secrets, Stripe, database writes, deploys) needs your yes in the session.

## Troubleshooting

- **`claude: command not found`:** reopen the terminal, or check that npm's global bin folder is on your PATH.
- **Claude doesn't mention the rules:** confirm you started `claude` from the repo root, not a subfolder.
- **Push rejected:** you're probably on `main`. Create a task branch first.

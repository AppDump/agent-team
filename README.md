# Agent Chat

A local chat app for talking to your Claude Code agent team. Every agent in a project's `.claude/agents/` folder gets its own channel, plus a **Scrum Master** channel for the main session. Drop a task in, and the agents work on it on your machine, using your Claude subscription. No API key needed.

![Channels: Scrum Master, BA, Developer, QA](docs/screenshot.png)

## How it works

- Sending a message runs `claude -p` in the project folder for that channel, with `--agent <name>` for agent channels.
- Each channel keeps its own conversation (`--session-id` / `--resume`), so agents remember earlier messages. **New conversation** starts fresh.
- While an agent works, its steps (files read, commands run, handoffs to other agents) stream in as a collapsible activity list.
- Messages you send while an agent is busy are queued and run in order.
- `/command` messages are expanded from the project's `.claude/commands/` (e.g. `/standup`, `/standup auto`).

## Agents work independently, and you're told when they need you

By default, runs use `permissionMode: "bypassPermissions"`: once you give a task, nothing stops to ask. Two things keep you in the loop:

1. **The guard** (`bin/guard.mjs`, added to every run as a PreToolUse hook) stops risky actions: pushing to main/master, force pushes, merges, rebases, hard resets, recursive deletes, `.env` files, git hooks, `alembic downgrade`, dropping tables, publishing packages, plus any patterns you add per project. You get a **Needs your permission** card with an **Allow once** button. Click it, and the agent retries exactly that action. Approvals are single-use and expire after 30 minutes.
2. **Attention cards.** Agents are told (`prompts/unattended.md`) to post a card for anything else they can't do alone, like missing access or a decision only you can make, and to keep working on everything else in the meantime.

The guard matches patterns, so it isn't a sandbox. Keep the git pre-push hook in each repo as the last line of defense for `main`.

## Setup

Requires Node 18+ and Claude Code (logged in with `claude`).

```powershell
cd D:\Development\agent-chat
copy config.example.json config.json   # first run does this for you
notepad config.json                    # set your project paths
.\start.cmd                            # or: npm start
```

Then open http://127.0.0.1:4317. You can also add projects from the **+** button in the app.

### config.json

```json
{
  "port": 4317,
  "claudeCommand": "claude",
  "permissionMode": "bypassPermissions",
  "extraArgs": [],
  "projects": [
    {
      "name": "Trinote",
      "path": "D:\\Development\\trinote2.0",
      "permissionMode": "bypassPermissions",
      "guard": { "extraBlocked": ["165-227-122-65\\.sslip\\.io"] }
    }
  ]
}
```

| Key | Meaning |
|---|---|
| `permissionMode` | `bypassPermissions` (fully independent), `auto`, `acceptEdits`, or `default`. Can be set per project. |
| `extraArgs` | Extra `claude` flags, e.g. `["--model", "sonnet"]`. |
| `guard.extraBlocked` | Regex patterns this project's agents must never run without approval (staging URLs, production hosts…). |

## Posting into the chat from scripts or agents

```bash
node "$AGENT_CHAT_NOTIFY" --kind attention --title "JV-031 needs you" --text "Include archived clients? (a) yes (b) no"
```

Inside a run, `AGENT_CHAT_NOTIFY`, `AGENT_CHAT_PROJECT` and `AGENT_CHAT_CHANNEL` are set for you. From anywhere else, use `node D:/Development/agent-chat/bin/notify.mjs --project trinote ...`. Kinds: `info`, `good`, `attention`.

## Security

- Listens on `127.0.0.1` only.
- Every write request needs the `X-Agent-Chat: 1` header, and foreign `Origin`/`Host` headers are rejected, so other websites in your browser can't drive your agents.
- Agent output is rendered as Markdown with raw HTML shown as text.
- Chat history lives in `data/` (git-ignored). `config.json` is git-ignored too, since it holds your local paths.

## Tests

```
npm test
```

## Layout

```
server.js             HTTP server, API, live updates (SSE)
lib/runner.js         Runs claude -p per channel, parses stream-json, queues, stop
lib/guard-rules.js    What needs approval
lib/projects.js       Config, channel discovery, /command expansion
lib/store.js          JSONL chat history, sessions, approvals
bin/guard.mjs         PreToolUse hook
bin/notify.mjs        Post a card from a script
prompts/unattended.md Instructions added to every run
public/               The web UI (no build step)
```

# Agent Chat

A local chat app for talking to your Claude Code agent team. Every project you add gets a **Scrum Master** channel (drop tasks, run `/standup`) plus a channel per agent: **BA**, **Developer**, **QA**. The agents work on your machine, using your Claude subscription. No API key needed.

## The team lives here, not in your repos

`team/` is a Claude Code plugin (agents + `/standup`) that Agent Chat loads into every run with `--plugin-dir`. Nothing is added to the projects you point it at:

| Where | What |
|---|---|
| `team/agents/` | BA, Developer, QA. They use the project's own skills when present (BMAD, review skills…) |
| `team/commands/standup.md` | The Scrum Master's daily standup and workflow |
| `data/<project>/team/` | That project's board, stories, QA reports and standup logs (git-ignored) |
| `data/<project>/notes.md` | Project rules for the agents: ID style, conventions, URLs to avoid (git-ignored) |

A project's own `.claude/agents` show up as extra channels too.

To install the git pre-push guard in a repo (local only, never committed):

```
node bin/install-git-guard.mjs "D:\Development\my-repo"
```

Read-aloud standups: create an empty `voice.on` file in `data/<project>/team/` (Windows).

![A team channel, with the team's tasks beside it](docs/screenshot.png)

## Chats and boards

The left menu has two places:

- **Chats**: team channels on top, direct messages to agents below. Beside a team's chat, **What the team is doing** lists the task that's running with the agent's to-do list, your follow-ups in order, anything running at the same time, and the board's tasks in progress. The arrows collapse it.
- **Boards**: one board per project. Drag cards between statuses, switch between **Cards** and **List**, and plan tasks into sprints. Open a card for its notes and branch.

Boards are the Markdown files the agents already keep (`data/<team>/team/board.md`, and `team/boards/<name>.md` for extra ones), so a card moves on your screen as soon as an agent edits the file, and your moves are written straight back. Sprints you add, and who last moved each card, are kept next to the board in `<board>.meta.json`. Headings like `## Sprint 2` in a board count as sprints too.

- **New team channel** (**+** beside Team channels) creates a team, its channel and a board with the same name. The project folder is optional and can be chosen later under **More options, Project folder**.
- **Add a new agent** in that window introduces an agent. It works straight away from a short starter prompt while HR writes the full one, and it's offered for every team you create after that. The library is in `data/_library/`.
- **New board** (**+** beside Boards) adds another project to a team you already have.
- **Board settings** decommissions a board. *Archive* makes it read-only and can be undone. *Delete* is permanent, and deleting a team's last board is the only way to delete the team. Your code folders are never touched.

## How it works

- Sending a message runs `claude -p` in the project folder for that channel, with `--agent <name>` for agent channels.
- Each channel keeps its own conversation (`--session-id` / `--resume`), so agents remember earlier messages. **New conversation** starts fresh.
- While an agent works, its steps (files read, commands run, handoffs to other agents) stream in as a collapsible activity list.
- Messages you send while an agent is busy are queued and run in order.
- `/command` messages are expanded from the project's `.claude/commands/` (e.g. `/standup`, `/standup auto`).

## HR: hiring agents and creating teams

**HR** sits under *Company* in the sidebar. Ask it in plain words:

- "Hire a UX designer for Trinote": HR reads the project, writes the agent's instructions using the skills that exist, and adds it to that team only. It gets its own chat, and the Scrum Master can hand it work (`crew:<name>`).
- "Create a team for C:\\Work\\intelliforia": the new team gets a channel, Scrum Master, BA, Developer and QA, project notes, and the push guard if it's a git repo.
- "Retire the UX designer": the agent is removed from the team, and its definition is kept in `data/<team>/crew/retired/`.

HR works through `bin/hr.mjs` (roster, hire, retire, create-team, notes), which validates every change. Hired agents live in `data/<team>/crew/` (a small Claude Code plugin per team), never in your repos.

## Attaching files

Click 📎, drag files onto the chat, or paste a screenshot. Files are saved in the project's team folder and prepared for the agents:

| File | What the agent gets |
|---|---|
| PDF, images, text | The file itself (Claude Code reads these directly) |
| Word (.docx), Excel (.xlsx) | A Markdown copy, plus the original for calculations (needs Python with `python-docx` / `openpyxl`) |
| Video | Still frames every few seconds, with timestamps in the file names, plus an audio transcript (needs `ffmpeg`) |
| Audio | A transcript |

Transcripts are made locally with [faster-whisper](https://github.com/SYSTRAN/faster-whisper) (`pip install faster-whisper`), so recordings never leave your machine. Set `AGENT_CHAT_WHISPER_MODEL=small` for better accuracy. `"python"` in config.json picks the Python to use.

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

Then open http://127.0.0.1:4317. You can also create teams from the **+** beside Team channels in the app.

### config.json

```json
{
  "port": 4317,
  "claudeCommand": "claude",
  "permissionMode": "bypassPermissions",
  "extraArgs": [],
  "projects": [
    {
      "name": "My Project",
      "path": "C:\\path\\to\\your\\project",
      "permissionMode": "bypassPermissions",
      "guard": { "extraBlocked": ["staging\\.example\\.com"] }
    }
  ]
}
```

| Key | Meaning |
|---|---|
| `permissionMode` | `bypassPermissions` (fully independent), `auto`, `acceptEdits`, or `default`. Can be set per project. |
| `extraArgs` | Extra `claude` flags, e.g. `["--model", "sonnet"]`. |
| `guard.extraBlocked` | Regex patterns this project's agents must never run without approval (staging URLs, production hosts…). |
| `smartFollowups` | Per project, default `false`. When `true`, a message you send while that channel is busy is classified by a quick model call: a refinement is queued as before, but an independent task starts a **second, concurrent run** (its own session) alongside the current one. Off means exactly the old behavior (follow-ups queue and run in order). Opt-in because two runs can edit the same repo at once — see below. |

## Updates never stop the agents

Agent runs don't depend on Agent Chat staying up: each run writes its output to a file in `data/<team>/runs/`, which Agent Chat follows. If you restart Agent Chat (for example after an update), it reconnects to runs that are still going, rebuilds their progress and spinners from those files, and keeps queued messages. Restart whenever you like.

## Long-running work

Claude Code's own background mode is blocked: the run would end, the chat would show the agent as idle, and nothing would wake it up. Agents start long jobs through Agent Chat instead:

```bash
node "$AGENT_CHAT_BG" --title "Transcribing the call" --command "python transcribe.py in.wav out.txt"
```

The member shows **Background: <title> · 4m 12s** with a spinner until the job really exits (you can stop it from the working bar). Then Agent Chat posts a card and wakes the agent with the exit code and the end of the output, so it continues and reports back. Jobs run in Git Bash on Windows, and the guard applies to them too.

## Posting into the chat from scripts or agents

```bash
node "$AGENT_CHAT_NOTIFY" --kind attention --title "JV-031 needs you" --text "Include archived clients? (a) yes (b) no"
```

Inside a run, `AGENT_CHAT_NOTIFY`, `AGENT_CHAT_PROJECT` and `AGENT_CHAT_CHANNEL` are set for you. From anywhere else, use `node /path/to/agent-chat/bin/notify.mjs --project <project-id> ...`. Kinds: `info`, `good`, `attention`.

## On your phone

Agent Chat has no login, and its agents run commands on your computer, so **never put it on a public address** (no port forwarding, no Tailscale Funnel). Use a private [Tailscale](https://tailscale.com) link, which only devices signed in to your own account can open:

1. Install Tailscale on the computer and the phone, and sign in to the same account on both. Turn on two-step verification for it.
2. On the computer, run `tailscale serve --bg 4317`. It prints an address like `https://my-laptop.tail1234.ts.net`.
3. Add that name to `config.json`, `"allowedHosts": ["my-laptop.tail1234.ts.net"]`, and restart Agent Chat.

To have Agent Chat start when you sign in to Windows, put a shortcut to `start.cmd quiet` in the Startup folder (`shell:startup`).

**Getting the latest version.** When `main` has something new, the button at the bottom of the side menu says **New version**. It pulls `main`, checks that the new code loads, and restarts; the page reloads itself. If the new version doesn't load, the current one keeps running. If the folder is on another branch or has unsaved changes, nothing is pulled and it only restarts.

Open the address on the phone and add it to the home screen. The computer has to be on and awake. `tailscale serve reset` turns it off again.

## Security

- Listens on `127.0.0.1` only. The one way in from another device is a private address you add yourself (see *On your phone*).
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
lib/projects.js       Config, channels, team folder, /command expansion
team/                 The agent team (Claude Code plugin)
lib/boards.js         Live boards: who moved what, sprints, moves made in the app
lib/updater.js        Pull main, check it, restart (the Update button)
lib/pick-folder.js    Opens the computer's folder window (Browse)
lib/store.js          JSONL chat history, sessions, approvals
lib/attachments.js    Uploads: Word/Excel to Markdown, video frames, transcripts
bin/extract_office.py, bin/transcribe.py
bin/guard.mjs         PreToolUse hook
bin/notify.mjs        Post a card from a script
bin/install-git-guard.mjs  Pre-push guard for a repo
prompts/unattended.md Instructions added to every run
public/               The web UI (no build step)
```

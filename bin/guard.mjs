#!/usr/bin/env node
// Claude Code PreToolUse hook, added by Agent Chat to every run.
// It stops risky actions, posts a "Needs your permission" card to the chat with an
// "Allow once" button, and lets the action through when Ninj has approved it.
import { checkAction, actionSummary } from "../lib/guard-rules.js";

const BASE = process.env.AGENT_CHAT_URL || "http://127.0.0.1:4317";
const PROJECT = process.env.AGENT_CHAT_PROJECT || "";
const CHANNEL = process.env.AGENT_CHAT_CHANNEL || "scrum-master";
const HEADERS = { "Content-Type": "application/json", "X-Agent-Chat": "1" };

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;

let input;
try { input = JSON.parse(raw); } catch { process.exit(0); }

const tool = input.tool_name || "";
const toolInput = input.tool_input || {};

// Background work outlives the run: the chat would show the agent as idle while it's still busy,
// and nothing wakes the agent up to report the result. Send it back without bothering Ninj.
if (toolInput.run_in_background === true) {
  process.stderr.write(
    "Agent Chat: don't run this in the background. Nothing wakes you up after your turn ends, and Ninj " +
    "would see you as idle. Run it in the foreground (Bash allows a timeout up to 600000 ms), or split it " +
    "into steps you wait for."
  );
  process.exit(2);
}

let extra = [];
try { extra = JSON.parse(process.env.AGENT_CHAT_GUARD_EXTRA || "[]"); } catch {}

const reason = checkAction(tool, toolInput, extra);
if (!reason) process.exit(0);

const action = actionSummary(tool, toolInput);

// Already approved once by Ninj? Then let it run (the approval is used up).
try {
  const r = await fetch(`${BASE}/api/approvals/consume`, {
    method: "POST", headers: HEADERS,
    body: JSON.stringify({ project: PROJECT, channel: CHANNEL, tool, action }),
  });
  if (r.ok && (await r.json()).approved) process.exit(0);
} catch { /* app not reachable: stay safe and block */ }

try {
  await fetch(`${BASE}/api/notify`, {
    method: "POST", headers: HEADERS,
    body: JSON.stringify({
      project: PROJECT, channel: CHANNEL, kind: "attention",
      title: "Needs your permission",
      text: `The ${CHANNEL} agent wants to do something that needs your OK: **${reason}**.\n\n\`\`\`\n${action.slice(0, 1500)}\n\`\`\``,
      approval: { tool, action },
    }),
  });
} catch {}

process.stderr.write(
  `Blocked by Agent Chat guard: ${reason}. Ninj has been notified with an "Allow once" button. ` +
  `Do not try a workaround for this action. Continue with any other work you can do, and mention in your ` +
  `final reply that this step is waiting for Ninj's approval.`
);
process.exit(2);

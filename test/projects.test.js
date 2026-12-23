import { test } from "node:test";
import assert from "node:assert/strict";
import { isTeamMember, memberTeamLabel, displayMemberName, listChannels, groupCollapseKey, isGroupCollapsed, BUILTIN_ROLES, parseMentions, slugifyName, parseBoard, normalizeStatus, BOARD_COLUMNS } from "../lib/projects.js";

const project = { id: "trinote", name: "Trinote", path: "D:/nope" };

// A member channel as produced by listChannels() for team/crew/project agents.
const ba = { id: "ba", name: "BA", kind: "agent", source: "team" };
const crew = { id: "ux", name: "UX", kind: "agent", source: "crew" };
const projectAgent = { id: "qa-bot", name: "Qa Bot", kind: "agent", source: "project" };
const lead = { id: "scrum-master", name: "Scrum Master", kind: "lead" };
const smDirect = { id: "scrum-master-direct", name: "Scrum Master", kind: "agent", source: "lead" };
const hr = { id: "hr", name: "HR", kind: "agent", source: "hr" };

test("isTeamMember is true only for team/crew/project agents", () => {
  assert.equal(isTeamMember(ba), true);
  assert.equal(isTeamMember(crew), true);
  assert.equal(isTeamMember(projectAgent), true);
  assert.equal(isTeamMember(lead), false);
  assert.equal(isTeamMember(smDirect), false);
  assert.equal(isTeamMember(hr), false);
  assert.equal(isTeamMember(null), false);
});

test("memberTeamLabel returns the project name for members, else empty", () => {
  assert.equal(memberTeamLabel(project, ba), "Trinote");
  assert.equal(memberTeamLabel(project, crew), "Trinote");
  assert.equal(memberTeamLabel(project, lead), "");
  assert.equal(memberTeamLabel(project, smDirect), "");
  assert.equal(memberTeamLabel(project, hr), "");
  assert.equal(memberTeamLabel({ id: "x" }, ba), ""); // no project.name
});

test("displayMemberName appends (Team) for members only", () => {
  assert.equal(displayMemberName(project, ba), "BA (Trinote)");
  assert.equal(displayMemberName(project, crew), "UX (Trinote)");
  assert.equal(displayMemberName(project, projectAgent), "Qa Bot (Trinote)");
  assert.equal(displayMemberName(project, lead), "Scrum Master");
  assert.equal(displayMemberName(project, smDirect), "Scrum Master");
  assert.equal(displayMemberName(project, hr), "HR");
});

test("works for any team, not just Trinote", () => {
  const other = { id: "intelliforia", name: "Intelliforia" };
  assert.equal(displayMemberName(other, ba), "BA (Intelliforia)");
  assert.equal(memberTeamLabel(other, smDirect), "");
});

test("the real team's channels classify correctly (sanity over listChannels)", () => {
  // Points at this repo's own team plugin; path is bogus so no project agents load.
  const channels = listChannels(project);
  const sm = channels.find((c) => c.kind === "lead");
  const smDir = channels.find((c) => c.id === "scrum-master-direct");
  const members = channels.filter(isTeamMember);
  assert.ok(sm && !isTeamMember(sm), "lead channel is not a member");
  assert.ok(smDir && !isTeamMember(smDir), "scrum-master-direct is not a member");
  // BA/Developer/QA come from team/agents/*.md
  assert.ok(members.some((c) => c.id === "ba"), "BA is a member");
  for (const m of members) assert.equal(displayMemberName(project, m).endsWith("(Trinote)"), true);
});

// ---------- AC-003: hiddenRoles / optional default roles ----------

test("BUILTIN_ROLES lists all five built-in channel IDs", () => {
  assert.deepEqual(BUILTIN_ROLES, ["scrum-master", "scrum-master-direct", "ba", "developer", "qa"]);
});

test("listChannels: no hiddenRoles → all built-in channels present (default unchanged)", () => {
  const channels = listChannels(project);
  assert.ok(channels.some((c) => c.id === "scrum-master"), "scrum-master present");
  assert.ok(channels.some((c) => c.id === "scrum-master-direct"), "scrum-master-direct present");
  assert.ok(channels.some((c) => c.id === "ba"), "ba present");
  assert.ok(channels.some((c) => c.id === "developer"), "developer present");
  assert.ok(channels.some((c) => c.id === "qa"), "qa present");
});

test("listChannels: hiddenRoles = [] is same as no hiddenRoles", () => {
  const p = { ...project, hiddenRoles: [] };
  const channels = listChannels(p);
  assert.ok(channels.some((c) => c.id === "ba"));
  assert.ok(channels.some((c) => c.id === "scrum-master"));
});

test("listChannels: hiding ba/developer/qa removes them, keeps scrum-master channels", () => {
  const p = { ...project, hiddenRoles: ["ba", "developer", "qa"] };
  const channels = listChannels(p);
  assert.ok(!channels.some((c) => c.id === "ba"), "ba hidden");
  assert.ok(!channels.some((c) => c.id === "developer"), "developer hidden");
  assert.ok(!channels.some((c) => c.id === "qa"), "qa hidden");
  assert.ok(channels.some((c) => c.id === "scrum-master"), "scrum-master still present");
  assert.ok(channels.some((c) => c.id === "scrum-master-direct"), "scrum-master-direct still present");
});

test("listChannels: hiding scrum-master removes lead channel but keeps scrum-master-direct", () => {
  const p = { ...project, hiddenRoles: ["scrum-master"] };
  const channels = listChannels(p);
  assert.ok(!channels.some((c) => c.id === "scrum-master" && c.kind === "lead"), "lead channel hidden");
  assert.ok(channels.some((c) => c.id === "scrum-master-direct"), "direct still present");
});

test("listChannels: hiding all BUILTIN_ROLES leaves no built-in channels", () => {
  const p = { ...project, hiddenRoles: [...BUILTIN_ROLES] };
  const channels = listChannels(p);
  for (const role of BUILTIN_ROLES) {
    assert.ok(!channels.some((c) => c.id === role), `${role} should be hidden`);
  }
  // Crew/project agents still appear if present — only built-ins are filtered.
  // (Here the project path is bogus so no extra agents load; just verify the array is empty or non-builtin.)
  assert.ok(channels.every((c) => !BUILTIN_ROLES.includes(c.id)), "only non-builtin channels remain");
});

test("listChannels: hiddenRoles does not affect other projects (default unchanged)", () => {
  const pHidden = { ...project, hiddenRoles: ["ba", "developer", "qa"] };
  const pDefault = { ...project };   // no hiddenRoles
  const hiddenChs = listChannels(pHidden).map((c) => c.id);
  const defaultChs = listChannels(pDefault).map((c) => c.id);
  assert.ok(!hiddenChs.includes("ba"), "pHidden: ba gone");
  assert.ok(defaultChs.includes("ba"), "pDefault: ba still there");
});

// ---------- AC-004: @-mention fan-out parser ----------

// Deterministic project: a path with no .claude/agents and an id with no crew, so the only
// members are the repo's own team plugin (BA, Developer, QA from team/agents/*.md).
const fanProject = { id: "ac004-fan", name: "FanTeam", path: "D:/nope" };
// The real Agent Chat team has a crew member "senior-developer" ("Senior Developer")
// under data/trinote/crew — use the trinote id to exercise name-slug matching.
const trinote = { id: "trinote", name: "Trinote", path: "D:/nope" };

test("slugifyName turns a display name into its channel-id slug", () => {
  assert.equal(slugifyName("Senior Developer"), "senior-developer");
  assert.equal(slugifyName("BA"), "ba");
  assert.equal(slugifyName("Qa Bot"), "qa-bot");
  assert.equal(slugifyName("  Spaced  Out  "), "spaced-out");
  assert.equal(slugifyName(""), "");
});

test("parseMentions resolves member ids, case-insensitively", () => {
  const r = parseMentions(fanProject, "@BA @Developer please start");
  assert.deepEqual(r.targets, ["ba", "developer"]);
});

test("parseMentions matches a slugified member name, not just the id", () => {
  // "Senior Developer" -> slug "senior-developer" (same as its id here, but proves the
  // name-slug path resolves the token to the member channel).
  const r = parseMentions(trinote, "@senior-developer take the review");
  assert.ok(r.targets.includes("senior-developer"));
});

test("parseMentions ignores unknown tokens (left as text)", () => {
  const r = parseMentions(fanProject, "@nobody look here");
  assert.deepEqual(r.targets, []);
  assert.equal(r.cleaned, "@nobody look here");
});

test("parseMentions: only-unknown mentions means no valid target (Scrum Master runs)", () => {
  const r = parseMentions(fanProject, "@ghost @phantom hi");
  assert.deepEqual(r.targets, []);
});

test("parseMentions: no mention at all means no target", () => {
  const r = parseMentions(fanProject, "just a normal message");
  assert.deepEqual(r.targets, []);
  assert.equal(r.cleaned, "just a normal message");
});

test("parseMentions respects word boundaries (emails/code not matched)", () => {
  const r = parseMentions(fanProject, "mail me at ba@example.com about it");
  assert.deepEqual(r.targets, []);
  // The in-word "@ba" must not be stripped.
  assert.equal(r.cleaned, "mail me at ba@example.com about it");
});

test("parseMentions matches at start of string and after punctuation", () => {
  assert.deepEqual(parseMentions(fanProject, "@qa start").targets, ["qa"]);
  assert.deepEqual(parseMentions(fanProject, "(@qa) start").targets, ["qa"]);
  assert.deepEqual(parseMentions(fanProject, "hey,@qa start").targets, ["qa"]);
});

test("parseMentions de-duplicates and preserves first-seen order", () => {
  const r = parseMentions(fanProject, "@developer @ba @developer go");
  assert.deepEqual(r.targets, ["developer", "ba"]);
});

test("parseMentions strips resolved mentions and collapses whitespace in cleaned text", () => {
  const r = parseMentions(fanProject, "@ba  @qa   check the login flow");
  assert.deepEqual(r.targets, ["ba", "qa"]);
  assert.equal(r.cleaned, "check the login flow");
});

test("parseMentions keeps unknown mentions inside the cleaned text", () => {
  const r = parseMentions(fanProject, "@ba ping @nobody about the bug");
  assert.deepEqual(r.targets, ["ba"]);
  assert.equal(r.cleaned, "ping @nobody about the bug");
});

test("parseMentions: cleaned is empty when the message is only valid mentions", () => {
  const r = parseMentions(fanProject, "@ba @qa");
  assert.deepEqual(r.targets, ["ba", "qa"]);
  assert.equal(r.cleaned, "");   // caller falls back to the original text
});

// ---------- AC-005: task board parser ----------

test("normalizeStatus strips emoji/markdown and maps to canonical", () => {
  assert.equal(normalizeStatus("✅ Done").status, "Done");
  assert.equal(normalizeStatus("done").status, "Done");
  assert.equal(normalizeStatus("In Dev").status, "In Dev");
  assert.equal(normalizeStatus("in dev").status, "In Dev");
  assert.equal(normalizeStatus("**Backlog**").status, "Backlog");
  assert.equal(normalizeStatus("Blocked").status, "Blocked");
  // Longer prefix wins over "Ready", and trailing noise is tolerated.
  assert.equal(normalizeStatus("✅ Ready for Ninj — PR #2229").status, "Ready for Ninj");
  assert.equal(normalizeStatus("Ready").status, "Ready");
  // "MERGED to main (#2194)" and "In progress — ..." map sensibly.
  assert.equal(normalizeStatus("✅ MERGED to main (#2194)").status, "Done");
  assert.equal(normalizeStatus("In progress — builds done").status, "In Dev");
  // statusText keeps the cleaned original text.
  assert.equal(normalizeStatus("✅ Done").statusText, "Done");
});

test("normalizeStatus sends unknown statuses to Other, keeping the text", () => {
  const r = normalizeStatus("🔎 **For verification**");
  assert.equal(r.status, "Other");
  assert.equal(r.statusText, "For verification");
  assert.equal(normalizeStatus("").status, "Other");
});

test("parseBoard: agent-chat layout (ID/Title/Status/Owner/Branch/Notes)", () => {
  const md = `# Sprint board

| ID | Title | Status | Owner | Branch | Notes |
|---|---|---|---|---|---|
| AC-003 | Opt out of built-in roles | Backlog | app-developer | — | filed by HR |
`;
  const { tasks, columns } = parseBoard(md);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, "AC-003");
  assert.equal(tasks[0].title, "Opt out of built-in roles");
  assert.equal(tasks[0].owner, "app-developer");
  assert.equal(columns.Backlog.length, 1);
  assert.equal(columns.Backlog[0].id, "AC-003");
});

test("parseBoard: trinote layout (ID/Title/Status/Delivery) with emoji statuses", () => {
  const md = `## Sprint 1

| ID | Title | Status | Delivery |
|---|---|---|---|
| JV-042 | L1 block | ✅ Done | Merged (#2194) |
| JV-041 | L3 check | ✅ Done | PR #2193 open |
`;
  const { columns } = parseBoard(md);
  assert.equal(columns.Done.length, 2);
  assert.equal(columns.Done[0].id, "JV-042");
  assert.equal(columns.Done[0].delivery, "Merged (#2194)");
});

test("parseBoard: columns are keyed in canonical order, each present even if empty", () => {
  const { columns } = parseBoard("| ID | Title | Status |\n|---|---|---|\n| X-1 | t | Done |\n");
  assert.deepEqual(Object.keys(columns), BOARD_COLUMNS);
  assert.equal(columns.Backlog.length, 0);
  assert.equal(columns.Done.length, 1);
});

test("parseBoard: multiple tables, plus orphan rows that reuse the last header", () => {
  const md = `## Sprint 1
| ID | Title | Status | Delivery |
|---|---|---|---|
| A-1 | one | ✅ Done | d1 |

## Sprint 2
| ID | Title | Status | Delivery |
|---|---|---|---|
| A-2 | two | ✅ Done | d2 |

some prose between

| A-3 | three | 🔎 For verification | d3 |
`;
  const { tasks, columns } = parseBoard(md);
  assert.equal(tasks.length, 3, "all three rows parsed, including the orphan");
  assert.equal(columns.Done.length, 2);
  assert.equal(columns.Other.length, 1);
  assert.equal(columns.Other[0].id, "A-3");
  assert.equal(columns.Other[0].statusText, "For verification");
});

test("parseBoard: unknown status goes to Other, never dropped", () => {
  const { tasks, columns } = parseBoard("| ID | Title | Status |\n|---|---|---|\n| Z-9 | thing | Marinating | \n");
  assert.equal(tasks.length, 1);
  assert.equal(columns.Other.length, 1);
  assert.equal(columns.Other[0].statusText, "Marinating");
});

test("parseBoard: missing Status column puts tasks in Other, still visible", () => {
  const md = `| ID | Title | Delivery |
|---|---|---|
| B-1 | no status column | shipped-ish |
`;
  const { tasks, columns } = parseBoard(md);
  assert.equal(tasks.length, 1);
  assert.equal(columns.Other.length, 1);
  assert.equal(columns.Other[0].id, "B-1");
});

test("parseBoard: empty and near-empty boards don't throw", () => {
  const empty = parseBoard("");
  assert.equal(empty.tasks.length, 0);
  assert.deepEqual(Object.keys(empty.columns), BOARD_COLUMNS);
  // Header only, no rows.
  const headerOnly = parseBoard("| ID | Title | Status |\n|---|---|---|\n");
  assert.equal(headerOnly.tasks.length, 0);
});

test("parseBoard: anchors on Status column by header name, not position", () => {
  // Status is the FIRST column here — position-based parsing would mis-read it.
  const md = `| Status | ID | Title |
|---|---|---|
| Blocked | C-1 | reordered columns |
`;
  const { columns } = parseBoard(md);
  assert.equal(columns.Blocked.length, 1);
  assert.equal(columns.Blocked[0].id, "C-1");
  assert.equal(columns.Blocked[0].title, "reordered columns");
});

test("groupCollapseKey is namespaced by project id", () => {
  assert.equal(groupCollapseKey("trinote"), "ac.collapsed::trinote");
  assert.equal(groupCollapseKey("hr"), "ac.collapsed::hr");
});

test("isGroupCollapsed defaults to expanded, collapses only on \"1\"", () => {
  // Simulate localStorage with a plain map; `read` returns null for unset keys.
  const storeMap = new Map();
  const read = (k) => (storeMap.has(k) ? storeMap.get(k) : null);

  // Unset -> expanded (default).
  assert.equal(isGroupCollapsed(read, "trinote"), false);

  // Exactly "1" -> collapsed.
  storeMap.set(groupCollapseKey("trinote"), "1");
  assert.equal(isGroupCollapsed(read, "trinote"), true);

  // Any other stored value -> expanded.
  storeMap.set(groupCollapseKey("trinote"), "0");
  assert.equal(isGroupCollapsed(read, "trinote"), false);
  storeMap.set(groupCollapseKey("trinote"), "true");
  assert.equal(isGroupCollapsed(read, "trinote"), false);

  // Groups are independent.
  assert.equal(isGroupCollapsed(read, "hr"), false);
});

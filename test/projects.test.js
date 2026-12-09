import { test } from "node:test";
import assert from "node:assert/strict";
import { isTeamMember, memberTeamLabel, displayMemberName, listChannels, groupCollapseKey, isGroupCollapsed } from "../lib/projects.js";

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

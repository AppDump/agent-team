import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBoard, setTaskStatus, appendTask } from "../lib/projects.js";

const find = (md, id) => parseBoard(md).tasks.find((t) => t.id === id);

const TRINOTE = [
  "# Sprint board", "",
  "## 🏁 Sprint 1 — CLOSED 2026-12-10", "",
  "| ID | Title | Status | Delivery |", "|---|---|---|---|",
  "| JV-042 | Strict \\| loose block | ✅ Done | Merged |", "",
  "## 🔧 Sprint 2 — in flight", "",
  "| ID | Title | Status | Delivery |", "|---|---|---|---|",
  "| JV-046 | Provider name | ✅ Ready for Ninj — PR #2229 | Scope (a) |", "",
  "prose between rows", "",
  "| JV-047 | Orphan row | **REWORK DONE, pushed** | x |",
  "## Backlog (future)", "",
  "| ID | Title | Status | Delivery |", "|---|---|---|---|",
  "| JV-052 | Later | Backlog | |", "",
].join("\r\n");

test("sprint comes from the heading a table sits under", () => {
  assert.equal(find(TRINOTE, "JV-042").sprint, "Sprint 1");
  assert.equal(find(TRINOTE, "JV-042").sprintNote, "CLOSED 2026-12-10");
  assert.equal(find(TRINOTE, "JV-047").sprint, "Sprint 2");
  assert.equal(find(TRINOTE, "JV-052").sprint, undefined);
});

test("moving a task rewrites only its status cell and keeps the details", () => {
  const out = setTaskStatus(TRINOTE, { id: "JV-046" }, "Done");
  assert.ok(out.includes("| JV-046 | Provider name | Done — PR #2229 | Scope (a) |\r\n"));
  const changed = out.split("\n").filter((l, i) => l !== TRINOTE.split("\n")[i]);
  assert.equal(changed.length, 1);
});

test("moving works for escaped pipes, orphan rows and unknown statuses, and twice in a row", () => {
  let md = setTaskStatus(TRINOTE, { id: "JV-042" }, "In QA");
  assert.equal(find(md, "JV-042").status, "In QA");
  assert.equal(find(md, "JV-042").delivery, "Merged");
  md = setTaskStatus(md, { id: "JV-047" }, "In Dev");
  assert.equal(find(md, "JV-047").statusText, "In Dev (was: REWORK DONE, pushed)");
  md = setTaskStatus(md, { id: "JV-047" }, "Done");
  assert.equal(find(md, "JV-047").status, "Done");
  assert.match(find(md, "JV-047").statusText, /REWORK DONE, pushed/);
});

test("moving a task that is gone, or has no status column, changes nothing", () => {
  assert.equal(setTaskStatus(TRINOTE, { id: "JV-999" }, "Done"), null);
  assert.equal(setTaskStatus("| ID | Title |\n|---|---|\n| A-1 | x |\n", { id: "A-1" }, "Done"), null);
});

test("a new task gets the next ID and lands in the table outside the sprints", () => {
  const { id, markdown } = appendTask(TRINOTE, { title: "New | thing\nhere" });
  assert.equal(id, "JV-053");
  const t = find(markdown, id);
  assert.equal(t.status, "Backlog");
  assert.equal(t.sprint, undefined);
  assert.equal(t.title, "New | thing here");
});

test("a new task works on an empty board and one with only sprint tables", () => {
  const empty = appendTask("", { title: "First", prefix: "CP" });
  assert.equal(find(empty.markdown, "CP-001").title, "First");
  const only = appendTask("## Sprint 1\n\n| ID | Title | Status |\n|---|---|---|\n| S-9 | a | Done |\n", { title: "b" });
  assert.equal(find(only.markdown, "S-10").sprint, undefined);
});

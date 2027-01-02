// Boards, and everything that sets up teams: new team, new board, channel options, decommissioning.
(() => {
  const { $, api, esc, md, store, state, avatar } = AC;
  const body = $("board-body"), url = (b, rest = "") => `/boards/${encodeURIComponent(b.projectId)}/${encodeURIComponent(b.id)}${rest}`;
  const same = (a, b) => a && b && a.projectId === b.projectId && a.id === b.id;
  const post = (path, data = {}) => api(path, { method: "POST", body: data });
  const taskKey = (t) => t.id || t.title;
  const color = (status) => `var(--${status.toLowerCase().replace(/ /g, "-")})`;
  const dot = (status) => `<span class="status-dot" style="background:${color(status)}" aria-hidden="true"></span>`;

  let current = null;            // the open board, with its tasks and sprints
  let mode = store.get("ac.boardMode") === "list" ? "list" : "cards";
  let sprint = "";               // "" = all tasks, "none" = not planned, else a sprint's name
  let dragging = null;

  let toastTimer = null;
  function toast(text) {
    $("toast").textContent = text;
    $("toast").hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5000);
  }

  // ---------- sidebar ----------
  function renderList() {
    const row = (b) => `<button type="button" class="channel ${same(b, current) ? "active" : ""}" ${same(b, current) ? 'aria-current="true"' : ""} data-p="${esc(b.projectId)}" data-b="${esc(b.id)}"><span class="channel-text"><span class="channel-name">${esc(b.name)}</span><span class="channel-sub">${esc(b.team)} team</span></span><span class="channel-state">${b.open} open</span></button>`;
    const old = state.boards.filter((b) => b.archived);
    const open = $("board-list").querySelector(".archived")?.open || current?.archived;
    $("board-list").innerHTML = state.boards.filter((b) => !b.archived).map(row).join("")
      + `<button type="button" class="btn side-btn" data-new-team>New team and board</button>`
      + (old.length ? `<details class="archived" ${open ? "open" : ""}><summary>Archived (${old.length})</summary>${old.map(row).join("")}</details>` : "");
  }
  $("board-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-b]");
    if (b) { $("sidebar").classList.remove("open"); openBoard(b.dataset.p, b.dataset.b); }
  });
  document.addEventListener("click", (e) => { if (e.target.closest("[data-new-team]")) newTeam(); });

  // ---------- the board ----------
  async function openBoard(projectId, id) {
    const own = state.boards.filter((b) => b.projectId === projectId);
    const b = own.find((x) => x.id === id) || own.find((x) => !x.archived) || own[0];
    if (!b) return;
    if (!same(b, current)) { sprint = ""; current = null; }
    store.set("ac.board", `${b.projectId}::${b.id}`);
    if (state.view !== "boards") AC.showView("boards");
    await load(b);
  }
  AC.openBoard = openBoard;

  async function load(b) {
    try {
      const data = await api(url(b));
      if (store.get("ac.board") !== `${b.projectId}::${b.id}`) return;   // another board was opened meanwhile
      current = data;
      const i = state.boards.findIndex((x) => same(x, b));
      if (i >= 0) state.boards[i] = { ...state.boards[i], open: data.open };
      if (sprint && sprint !== "none" && !data.sprints.some((s) => s.name === sprint)) sprint = "";
      render();
    } catch (err) { toast(err.message); }
  }

  const shown = () => current.tasks.filter((t) => !sprint || (sprint === "none" ? !t.sprint : t.sprint === sprint));
  function when(ts) {
    const d = new Date(ts), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ts).setHours(0, 0, 0, 0)) / 864e5);
    return days < 1 ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : days === 1 ? "yesterday" : d.toLocaleDateString([], { month: "short", day: "numeric" });
  }
  const moved = (t) => (t.moved ? `${t.moved.by}, ${when(t.moved.at)}` : "");
  // Owners are typed by agents, so "app-developer" and "—" both turn up.
  function owner(t) {
    const o = (t.owner || "").replace(/[*_`]/g, "").trim();
    if (!/[a-z0-9]/i.test(o)) return "";
    return state.teams[current.projectId]?.channels.find((c) => c.id === o.toLowerCase())?.name || o;
  }

  function render() {
    $("board-view").classList.toggle("none", !current);
    for (const id of ["view-toggle", "board-settings", "sprints"]) $(id).hidden = !current;
    $("add-task").hidden = !current || current.archived;
    $("new-sprint").hidden = !current || current.archived;
    $("board-restore").hidden = !current?.archived;
    renderList();
    if (!current) {
      $("board-name").textContent = "Boards";
      $("board-team").textContent = "";
      body.innerHTML = `<p class="board-empty">${state.boards.length ? "Pick a board on the left." : "No boards yet. Create a team and its board comes with it."}</p>`;
      return;
    }
    const agents = (state.teams[current.projectId]?.channels || []).filter((c) => c.kind !== "lead").length;
    $("board-name").textContent = current.name;
    $("board-team").textContent = `${current.team} team, ${agents} agent${agents === 1 ? "" : "s"}${current.archived ? ". Archived, so it can’t be changed." : ""}`;
    for (const b of $("view-toggle").children) b.setAttribute("aria-pressed", b.dataset.mode === mode);
    sprintBox.refresh();
    $("sprint-note").textContent = sprint && sprint !== "none" ? datesOf(sprint) : current.archived || !current.sprints.length ? "" : mode === "cards" ? matchMedia("(hover: none)").matches ? "Tap a card to change its status or sprint." : "Drag a card onto the sprint box to plan it." : "Choose a sprint for each task in the Sprint column.";

    const keep = [...body.querySelectorAll(".col-cards")].map((c) => c.scrollTop), left = body.scrollLeft, top = body.scrollTop;
    const focus = body.contains(document.activeElement) ? document.activeElement.dataset : null;
    mode === "cards" ? renderCards() : renderTable();
    body.querySelectorAll(".col-cards").forEach((c, i) => { c.scrollTop = keep[i] || 0; });
    body.scrollLeft = left;
    body.scrollTop = top;
    if (focus?.line) body.querySelector(`[data-line="${focus.line}"][data-act="${focus.act}"]`)?.focus({ preventScroll: true });
  }

  function renderCards() {
    const tasks = shown();
    body.innerHTML = current.statuses.filter((s) => s !== "Other" || tasks.some((t) => t.status === s)).map((status) => {
      const mine = tasks.filter((t) => t.status === status);
      return `<section class="col" ${status === "Other" ? "" : `data-status="${esc(status)}"`}><h2>${dot(status)}<span>${esc(status)}</span><b>${mine.length}</b></h2><div class="col-cards">${mine.map((t) => {
        const who = owner(t) || (t.moved && t.moved.by !== "An agent" ? t.moved.by : "");
        const note = moved(t) || owner(t);
        return `<button type="button" class="card" data-act="open" data-line="${t.line}" draggable="${!current.archived}"><span><small>${esc([t.id, !sprint && t.sprint].filter(Boolean).join(", "))}</small><p>${esc(t.title || "(untitled)")}</p></span>${
          status === "Other" ? `<small>${esc(t.statusText)}</small>` : ""}${note ? `<span class="card-foot">${avatar(who || note, "small")}<small>${esc(note)}</small></span>` : ""}</button>`;
      }).join("") || `<p class="muted">Nothing here</p>`}</div></section>`;
    }).join("");
  }

  const statusOptions = (t) => (t.status === "Other" ? `<option value="" selected disabled>${esc(t.statusText || "No status")}</option>` : "")
    + current.statuses.filter((s) => s !== "Other").map((s) => `<option ${s === t.status ? "selected" : ""}>${esc(s)}</option>`).join("");
  const sprintOptions = (t) => current.sprints.map((s) => `<option value="${esc(s.name)}" ${s.name === t.sprint ? "selected" : ""}>${esc(s.name)}</option>`).join("")
    + `<option value="" ${t.sprint ? "" : "selected"}>No sprint</option>`;

  function renderTable() {
    const tasks = current.statuses.flatMap((s) => shown().filter((t) => t.status === s)), off = current.archived ? "disabled" : "";
    body.innerHTML = tasks.length ? `<table class="board-table"><thead><tr>${[["Task", 9], ["Title", 27], ["Status", 18], ["Sprint", 14], ["Agent", 14], ["Last moved by", 18]].map(([t, w]) => `<th scope="col" style="width:${w}%">${t}</th>`).join("")}</tr></thead><tbody>${tasks.map((t) => `<tr>
      <td class="quiet-cell">${esc(t.id)}</td><th scope="row"><button type="button" data-act="open" data-line="${t.line}">${esc(t.title || "(untitled)")}</button></th>
      <td><span class="cell">${dot(t.status)}<select aria-label="Status of ${esc(taskKey(t))}" data-act="status" data-line="${t.line}" ${off}>${statusOptions(t)}</select></span></td>
      <td><select aria-label="Sprint of ${esc(taskKey(t))}" data-act="sprint" data-line="${t.line}" ${off}>${sprintOptions(t)}</select></td>
      <td>${owner(t) ? `<span class="cell">${avatar(owner(t), "small")}${esc(owner(t))}</span>` : ""}</td><td class="quiet-cell">${esc(moved(t))}</td></tr>`).join("")}</tbody></table>`
      : `<p class="board-empty">No tasks here yet.</p>`;
  }

  const taskAt = (line) => current.tasks.find((t) => t.line === Number(line));
  async function change(path, data) {
    const b = current;
    try { await post(url(b, path), data); } catch (err) { toast(err.message); }
    if (same(b, current)) await load(b);
  }
  function move(t, status) {
    if (!t || !status || t.status === status) return;
    const { line, id, title } = t;
    Object.assign(t, { status, moved: { by: "You", at: new Date().toISOString() } });   // show it right away; load() confirms
    render();
    return change("/move", { line, id, title, status });
  }
  function plan(t, name) {
    if (!t || t.sprint === name) return;
    t.sprint = name;
    render();
    return change("/plan", { key: taskKey(t), sprint: name });
  }

  body.addEventListener("click", (e) => { const b = e.target.closest("[data-act=open]"); if (b) openCard(taskAt(b.dataset.line)); });
  body.addEventListener("change", (e) => {
    const t = taskAt(e.target.dataset.line);
    if (e.target.dataset.act === "status") move(t, e.target.value);
    if (e.target.dataset.act === "sprint") plan(t, e.target.value);
  });

  // Dragging: onto a column changes the status, onto the sprint box plans it.
  body.addEventListener("dragstart", (e) => {
    const c = e.target.closest?.(".card");
    if (!c) return;
    dragging = taskAt(c.dataset.line);
    e.dataTransfer.setData("text/plain", taskKey(dragging));
    e.dataTransfer.effectAllowed = "move";
    setTimeout(() => c.classList.add("dragging"));
  });
  const clearOver = () => document.querySelectorAll("#board-view .over").forEach((n) => n.classList.remove("over"));
  const endDrag = () => { dragging = null; clearOver(); body.querySelector(".dragging")?.classList.remove("dragging"); sprintBox.close(); };
  document.addEventListener("dragend", () => { if (dragging) endDrag(); });
  $("board-view").addEventListener("dragover", (e) => {
    if (!dragging) return;
    if (e.target.closest("#sprint-combo")) sprintBox.open(); else sprintBox.close();
    const over = e.target.closest("[data-status], [data-sprint]");
    clearOver();
    if (!over) return;
    e.preventDefault();
    over.classList.add("over");
  });
  $("board-view").addEventListener("drop", (e) => {
    const over = e.target.closest("[data-status], [data-sprint]"), t = dragging;
    if (!t || !over) return;
    e.preventDefault();
    endDrag();
    over.dataset.status ? move(t, over.dataset.status) : plan(t, over.dataset.sprint);
  });

  $("view-toggle").addEventListener("click", (e) => {
    if (!e.target.dataset.mode) return;
    mode = e.target.dataset.mode;
    store.set("ac.boardMode", mode);
    render();
  });
  $("board-restore").addEventListener("click", async () => {
    try { await post(url(current, "/restore")); toast(`${current.name} is back.`); } catch (err) { toast(err.message); }
  });
  $("board-settings").addEventListener("click", () => decommission(current));

  function openCard(t) {
    if (!t) return;
    const off = current.archived ? "disabled" : "", facts = [["Agent", owner(t)], ["Branch", t.branch], ["Last moved by", moved(t)]].filter(([, v]) => v && /[a-z0-9]/i.test(v));
    $("card-body").innerHTML = `<div><p class="muted">${esc(t.id)}</p><h2 id="card-title">${esc(t.title)}</h2></div>
      <div class="row"><div class="field" style="flex:1"><label for="card-status">Status</label><select id="card-status" ${off}>${statusOptions(t)}</select></div><div class="field" style="flex:1"><label for="card-sprint">Sprint</label><select id="card-sprint" ${off}>${sprintOptions(t)}</select></div></div>
      ${facts.map(([k, v]) => `<p><span class="muted">${k}</span><br>${esc(v)}</p>`).join("")}
      ${t.notes || t.delivery ? `<div><span class="muted">Notes</span><div class="md">${md([t.notes, t.delivery].filter(Boolean).join("\n\n"))}</div></div>` : ""}
      <div class="dialog-actions"><button class="btn primary">Done</button></div>`;
    $("card-status").onchange = (e) => move(t, e.target.value);
    $("card-sprint").onchange = (e) => plan(t, e.target.value);
    $("card-dialog").showModal();
  }

  // ---------- search boxes (sprints, agents) ----------
  // options(query) -> [{ html, pick, selected, sprint?, cls? }]. Returning true from pick keeps the list open.
  function combo(root, { options, text = () => "", count }) {
    const input = root.querySelector("input"), list = root.querySelector(".combo-list");
    let hi = 0, isOpen = false, opts = [];
    Object.entries({ role: "combobox", autocomplete: "off", "aria-autocomplete": "list", "aria-controls": list.id, "aria-expanded": "false" }).forEach(([k, v]) => input.setAttribute(k, v));
    function draw() {
      opts = options(input.value.trim());
      hi = Math.min(hi, opts.length - 1);
      list.innerHTML = opts.map((o, i) => `<div role="option" id="${list.id}-${i}" class="combo-opt ${o.cls || ""} ${i === hi ? "hi" : ""}" aria-selected="${Boolean(o.selected)}" data-i="${i}" ${o.sprint === undefined ? "" : `data-sprint="${esc(o.sprint)}"`}>${o.html}</div>`).join("") || `<p class="combo-none" role="status">Nothing matches that</p>`;
      input.setAttribute("aria-activedescendant", opts.length ? `${list.id}-${hi}` : "");
    }
    function light(i) {
      hi = i;
      [...list.children].forEach((n, j) => n.classList.toggle("hi", j === hi));
      input.setAttribute("aria-activedescendant", `${list.id}-${hi}`);
      list.children[hi]?.scrollIntoView({ block: "nearest" });
    }
    function open() {
      if (isOpen) return;
      isOpen = true;
      hi = 0;
      input.value = "";
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
      draw();
    }
    function close() { isOpen = false; list.hidden = true; input.setAttribute("aria-expanded", "false"); input.setAttribute("aria-activedescendant", ""); refresh(); }
    function refresh() { root.querySelector(".combo-count > span").textContent = count(); if (isOpen) draw(); else input.value = text(); }
    function pick(i) {
      if (!opts[i]) return;
      if (opts[i].pick()) { const top = list.scrollTop; refresh(); list.scrollTop = top; } else close();
    }
    input.addEventListener("focus", open);
    input.addEventListener("click", open);
    input.addEventListener("blur", close);
    input.addEventListener("input", () => { hi = 0; draw(); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && isOpen) { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === "Enter") { e.preventDefault(); isOpen ? pick(hi) : open(); }
      else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!isOpen) return open(); if (opts.length) light((hi + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length); }
    });
    list.addEventListener("mousedown", (e) => e.preventDefault());   // keep the focus in the box
    list.addEventListener("mousemove", (e) => { const o = e.target.closest("[data-i]"); if (o && Number(o.dataset.i) !== hi) light(Number(o.dataset.i)); });
    list.addEventListener("click", (e) => { const o = e.target.closest("[data-i]"); if (o) pick(Number(o.dataset.i)); });
    return { open, close, refresh };
  }

  // ---------- sprints ----------
  const today = () => new Date().toLocaleDateString("en-CA");   // YYYY-MM-DD, local
  const day = (d) => new Date(`${d}T00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
  function datesOf(name) {
    const s = current.sprints.find((x) => x.name === name);
    if (!s?.from) return s?.note || "";
    return `${day(s.from)} to ${day(s.to)}, ${s.to < today() ? "finished" : s.from > today() ? "planned" : "current sprint"}`;
  }
  const sprintBox = combo($("sprint-combo"), {
    count: () => (current ? shown().length : ""),
    text: () => (!sprint ? "All tasks" : sprint === "none" ? "No sprint" : sprint),
    options(q) {
      if (!current) return [];
      const all = [["", "All tasks", "Every sprint"], ...current.sprints.map((s) => [s.name, s.name, datesOf(s.name)]), ["none", "No sprint", "Not planned yet"]];
      return all.filter(([v, name, note]) => (dragging ? v : `${name} ${note}`.toLowerCase().includes(q.toLowerCase()))).map(([v, name, note]) => ({
        selected: v === sprint, sprint: v ? (v === "none" ? "" : v) : undefined,
        html: `<span><b>${esc(name)}</b><small>${esc(note)}</small></span><span style="flex:none">${current.tasks.filter((t) => !v || (v === "none" ? !t.sprint : t.sprint === v)).length}</span>`,
        pick() { sprint = v; render(); },
      }));
    },
  });
  const sprintForm = $("sprint-form");
  function showSprintForm(on) {
    sprintForm.hidden = !on;
    $("new-sprint").setAttribute("aria-expanded", on);
    sprintForm.reset();
    sprintForm.querySelector(".form-error").textContent = "";
    if (!on) return;
    const n = current.sprints.map((s) => Number(s.name.match(/^sprint\s+(\d+)/i)?.[1] || 0));
    sprintForm.elements.name.value = `Sprint ${Math.max(0, ...n) + 1}`;
    sprintForm.elements.from.focus();
  }
  $("new-sprint").addEventListener("click", () => showSprintForm(sprintForm.hidden));
  sprintForm.querySelector("[data-cancel]").addEventListener("click", () => showSprintForm(false));
  sprintForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(sprintForm)), b = current;
    try {
      await post(url(b, "/sprints"), data);
      sprint = data.name.trim();
      showSprintForm(false);
      await load(b);
    } catch (err) { sprintForm.querySelector(".form-error").textContent = err.message; }
  });

  // ---------- dialogs ----------
  // Wires a dialog's form: errors show inside it, and the button can't be pressed twice.
  function dialogForm(dialog, submit) {
    const form = dialog.querySelector("form"), error = [...form.querySelectorAll(".form-error")].at(-1);
    dialog.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) dialog.close(); });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = form.querySelector(".dialog-actions .primary");
      btn.disabled = true;
      error.textContent = "";
      try { await submit(form.elements); dialog.close(); } catch (err) { error.textContent = err.message; }
      btn.disabled = false;
    });
    return () => { form.reset(); error.textContent = ""; dialog.showModal(); };
  }
  async function browse(input) {
    try { const { path } = await post("/pick-folder", { start: input.value.trim() }); if (path) input.value = path; } catch (err) { toast(err.message); }
  }
  document.addEventListener("click", (e) => { const b = e.target.closest("[data-browse]"); if (b) browse($(b.dataset.browse)); });
  // The server's "teams" event refreshes everything too, but the new board must be there before we open it.
  const reloadBoards = async () => { state.boards = await api("/boards"); };

  let catalogue = [], picked = new Set();
  const agentBox = combo($("agent-combo"), {
    count: () => `${picked.size} picked`,
    options(q) {
      const found = catalogue.filter((a) => `${a.name} ${a.description}`.toLowerCase().includes(q.toLowerCase()));
      return [...found.map((a) => ({
        selected: picked.has(a.id),
        html: `<span class="tick ${picked.has(a.id) ? "on" : ""}" aria-hidden="true"></span><span><b>${esc(a.name)}</b><small>${esc(a.id === "scrum-master" ? "Runs the team channel, so every team has one" : a.description)}</small></span>`,
        pick() { if (a.id !== "scrum-master") { picked.has(a.id) ? picked.delete(a.id) : picked.add(a.id); renderPicked(); } return true; },
      })), { cls: "new", html: `<span class="plus-mark" aria-hidden="true">+</span><span>${q && !found.length ? `Add “${esc(q)}” as a new agent` : "Add a new agent"}</span>`, pick() { showNewAgent(true, found.length ? "" : q); } }];
    },
  });
  function renderPicked() {
    $("agent-picked").innerHTML = catalogue.filter((a) => picked.has(a.id)).map((a) => a.id === "scrum-master" ? `<span>${esc(a.name)}</span>`
      : `<button type="button" data-drop="${esc(a.id)}" aria-label="Remove ${esc(a.name)}">${esc(a.name)}<svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12"><path d="M3 3l6 6M9 3l-6 6"/></svg></button>`).join("");
    agentBox.refresh();
  }
  $("agent-picked").addEventListener("click", (e) => { const b = e.target.closest("[data-drop]"); if (b) { picked.delete(b.dataset.drop); renderPicked(); $("agent-find").blur(); } });
  function showNewAgent(on, role = "") {
    $("agent-new").hidden = !on;
    $("agent-new").querySelector(".form-error").textContent = "";
    $("agent-role").value = role;
    $("agent-does").value = "";
    if (on) setTimeout(() => $(role ? "agent-does" : "agent-role").focus());
  }
  $("agent-cancel").addEventListener("click", () => showNewAgent(false));
  async function saveAgent() {
    const btn = $("agent-save");
    btn.disabled = true;
    try {
      const a = await post("/agents", { role: $("agent-role").value, does: $("agent-does").value });
      catalogue.push(a);
      picked.add(a.id);
      showNewAgent(false);
      renderPicked();
    } catch (err) { $("agent-new").querySelector(".form-error").textContent = err.message; }
    btn.disabled = false;
  }
  $("agent-save").addEventListener("click", saveAgent);
  $("agent-new").addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) { e.preventDefault(); saveAgent(); } });

  const showTeam = dialogForm($("team-dialog"), async (f) => {
    if (!$("agent-new").hidden && ($("agent-role").value.trim() || $("agent-does").value.trim())) throw new Error("Add or cancel the new agent first.");
    const { id } = await post("/teams", { name: f.name.value, path: f.path.value, agents: [...picked] });
    toast(`${f.name.value.trim()} is ready, with its own board.`);
    await reloadBoards();
    if (state.view === "boards") openBoard(id);
  });
  async function newTeam() {
    try { catalogue = await api("/agents"); } catch (err) { return toast(err.message); }
    picked = new Set(["scrum-master", "ba", "developer", "qa"]);
    showNewAgent(false);
    showTeam();
    renderPicked();
  }

  const showBoard = dialogForm($("board-dialog"), async (f) => {
    const b = await post("/boards", { name: f.name.value, team: f.team.value, path: f.path.value });
    await reloadBoards();
    openBoard(b.projectId, b.id);
  });
  $("new-board").addEventListener("click", () => {
    const teams = state.projects.filter((p) => !p.archived);
    if (!teams.length) return newTeam();
    showBoard();
    $("nb-team").innerHTML = teams.map((p) => `<option value="${esc(p.id)}" ${p.id === current?.projectId ? "selected" : ""}>${esc(p.name)} team</option>`).join("");
  });
  $("nb-new-team").addEventListener("click", () => { $("board-dialog").close(); newTeam(); });

  const showTask = dialogForm($("task-dialog"), async (f) => {
    await post(url(current, "/tasks"), { title: f.title.value, sprint: sprint === "none" ? "" : sprint });
    await load(current);
  });
  $("add-task").addEventListener("click", showTask);

  // ---------- updates ----------
  let told = false;
  async function checkUpdate() {
    const u = await api("/update").catch(() => null);
    if (!u) return null;
    $("update").classList.toggle("new", u.changes.length > 0);
    $("update").textContent = u.changes.length ? "New version" : "Update";
    if (u.changes.length && !told) { told = true; toast("A new version of Agent Chat is ready. Choose New version in the menu to get it."); }
    return u;
  }
  const showUpdate = dialogForm($("update-dialog"), async () => { await post("/update"); toast("Restarting. This page reloads by itself in a few seconds."); });
  $("update").addEventListener("click", async () => {
    told = true;
    $("update").disabled = true;
    const u = await checkUpdate();
    $("update").disabled = false;
    if (!u) return toast("Couldn’t reach Agent Chat.");
    const n = u.changes.length;
    $("update-title").textContent = n ? "New version" : "You have the latest version";
    $("update-changes").innerHTML = u.changes.map((c) => `<li>${esc(c)}</li>`).join("");
    $("update-go").textContent = n ? "Update and restart" : "Restart anyway";
    $("update-note").textContent = `${u.pullable ? "" : "Someone is working in the Agent Chat folder, so this restarts with the files as they are there now. "}Agents that are working carry on, and your chats are kept.`;
    showUpdate();
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkUpdate(); });
  window.addEventListener("ac:teams", checkUpdate, { once: true });

  // ---------- decommissioning ----------
  let closing = null;
  const how = () => $("close-dialog").querySelector("[name=how]:checked").value;
  function renderClose() {
    const del = how() === "delete";
    $("delete-part").hidden = !del;
    $("close-go").textContent = !del ? "Archive board" : closing.last ? "Delete board and team" : "Delete board";
    $("close-go").classList.toggle("danger", del);
  }
  const showClose = dialogForm($("close-dialog"), async (f) => {
    const b = closing, r = await post(url(b, `/${how()}`), { confirm: f.confirm.value });
    toast(how() === "archive" ? `${b.name} is archived. Find it under Archived in Boards.` : r.teamDeleted ? `${b.name} and its team are deleted.` : `${b.name} is deleted.`);
    if (same(b, current)) { current = null; store.set("ac.board", ""); render(); }
  });
  function decommission(b) {
    closing = b;
    const lastOpen = state.boards.filter((x) => x.projectId === b.projectId && !x.archived).length === 1;
    $("close-title").textContent = `Decommission ${b.name}`;
    $("archive-help").textContent = `${lastOpen ? "The board and its team’s chats become read-only and leave the menu." : "The board becomes read-only and leaves the menu. The team keeps working on its other boards."} You can restore it any time.`;
    $("delete-help").textContent = b.last
      ? `This is the ${b.team} team’s only board, so the team is deleted too, with its chats, stories and reports. Your code folder is not touched, and the agents stay available for other teams.`
      : `The ${b.team} team stays, because it has other boards. Your code folder is not touched.`;
    $("close-confirm-label").textContent = `Type ${b.name} to confirm`;
    $("archive-option").hidden = Boolean(b.archived);
    showClose();
    $("close-dialog").querySelector(`[value=${b.archived ? "delete" : "archive"}]`).checked = true;
    renderClose();
  }
  $("close-dialog").addEventListener("change", renderClose);

  // ---------- channel options ----------
  const panel = $("options-panel"), options = $("options");
  const item = (act, title, note, cls = "") => `<button type="button" class="menu-item ${cls}" data-do="${act}">${title}<span>${note}</span></button>`;
  function menu() {
    const team = !state.project.hr;
    const tasksHidden = team && getComputedStyle($("tasks")).display === "none";   // no room for the strip on a phone
    panel.innerHTML = (tasksHidden ? item("tasks", "What the team is doing", "The running task, follow-ups and board tasks") : "")
      + (team ? item("agents", "Change agents", "Add or remove agents on this team") + item("rename", "Rename team", "Changes the channel and its board")
      + item("folder", "Project folder", state.project.noFolder ? "Not chosen yet" : esc(state.project.path)) : "")
      + item("reset", "New conversation", "The agent forgets earlier messages in this chat")
      + (team ? `<hr>${item("close", "Decommission board", "Archive it, or delete it with the team", "danger")}` : "");
  }
  const pane = (title, html, button) => {
    panel.innerHTML = `<form class="pane"><h2>${title}</h2>${html}<p class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="btn quiet" data-do="menu">Cancel</button><button class="btn primary" style="min-height:40px">${button}</button></div></form>`;
    panel.querySelector("input")?.focus();
  };
  const project = () => `/projects/${encodeURIComponent(state.project.id)}`, team = () => `/teams/${encodeURIComponent(state.project.id)}`;
  let onSubmit = null;
  const acts = {
    menu,
    tasks() { AC.closeOptions(); store.set("ac.tasksClosed", "0"); AC.renderTasks(); },
    async agents() {
      const all = await api("/agents"), ids = state.channels.map((c) => c.id);
      for (const c of state.channels) if (c.source === "project" && !all.some((a) => a.id === c.id)) all.push(c);
      pane("Agents on this team", all.map((a) => `<label class="check"><input type="checkbox" value="${esc(a.id)}" ${ids.includes(a.id) ? "checked" : ""} ${a.id === "scrum-master" ? "checked disabled" : ""}><span>${esc(a.name)}<span class="clamp">${esc(a.id === "scrum-master" ? "Runs the team channel" : a.description)}</span></span></label>`).join(""), "Save agents");
      onSubmit = () => post(`${team()}/agents`, { agents: [...panel.querySelectorAll("input:checked")].map((i) => i.value) });
    },
    rename() {
      pane("Rename team", `<div class="field"><label for="rn">Team name</label><input id="rn" maxlength="60" value="${esc(state.project.name)}"><p>The board gets the same name.</p></div>`, "Save name");
      onSubmit = () => post(`${team()}/rename`, { name: $("rn").value });
    },
    folder() {
      pane("Project folder", `<div class="field"><label for="pf">Where the agents read and change code</label><input id="pf" value="${state.project.noFolder ? "" : esc(state.project.path)}"><p>Chats start a new conversation after a change.</p></div><button type="button" class="btn" data-browse="pf">Browse</button>`, "Save folder");
      onSubmit = () => post(`${team()}/folder`, { path: $("pf").value });
    },
    reset() {
      pane("New conversation", `<p class="muted">The messages stay here, but the agent won’t remember them.</p>`, "Start new conversation");
      onSubmit = () => post(`${project()}/channels/${encodeURIComponent(state.channel)}/reset`);
    },
    close() {
      const own = state.boards.filter((b) => b.projectId === state.project.id && !b.archived);
      AC.closeOptions();
      if (own.length === 1) return decommission(own[0]);
      toast("This team has several boards. Open the one to decommission and choose Board settings.");
      openBoard(state.project.id);
    },
  };
  options.addEventListener("click", () => {
    if (!panel.hidden) return AC.closeOptions();
    menu();
    panel.hidden = false;
    options.setAttribute("aria-expanded", "true");
    panel.querySelector("button").focus();
  });
  panel.addEventListener("click", (e) => {
    const b = e.target.closest("[data-do]");
    if (b) Promise.resolve(acts[b.dataset.do]()).catch((err) => toast(err.message));
  });
  panel.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = panel.querySelector(".primary");
    btn.disabled = true;
    try { await onSubmit(); AC.closeOptions(); options.focus(); } catch (err) { btn.disabled = false; panel.querySelector(".form-error").textContent = err.message; }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { AC.closeOptions(); options.focus(); } });
  document.addEventListener("mousedown", (e) => { if (!panel.hidden && !panel.contains(e.target) && !options.contains(e.target)) AC.closeOptions(); });

  // ---------- keeping up ----------
  window.addEventListener("ac:board", async ({ detail: b }) => {
    if (dragging) return;   // don't redraw under the pointer; the drop reloads
    if (same({ projectId: b.projectId, id: b.board }, current)) await load(current);
    else if (state.view === "boards") { await reloadBoards().catch(() => {}); renderList(); }
  });
  async function show() {
    if (state.view !== "boards") return;
    const [pid, id] = (store.get("ac.board") || "").split("::");
    const b = state.boards.find((x) => x.projectId === pid && x.id === id) || state.boards.find((x) => x.projectId === state.project?.id && !x.archived) || state.boards.find((x) => !x.archived);
    if (!b) { current = null; return render(); }
    renderList();
    store.set("ac.board", `${b.projectId}::${b.id}`);
    await load(b);
  }
  window.addEventListener("ac:teams", show);
  window.addEventListener("ac:view", show);
})();

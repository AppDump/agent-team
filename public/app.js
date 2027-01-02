// Agent Chat front end: plain JS, no build step.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = {
    channels: $("channels"),
    messages: $("messages"), input: $("input"), composer: $("composer"), send: $("send"),
    chName: $("ch-name"), chDesc: $("ch-desc"),
    stop: $("stop"), working: $("working"), workingText: $("working-text"),
    chips: $("chips"), connDot: $("conn-dot"), connText: $("conn-text"),
    sidebar: $("sidebar"), main: $("main"), tasks: $("tasks"),
    boardBtn: $("board-btn"), options: $("options"), optionsPanel: $("options-panel"),
  };

  const state = {
    projects: [], teams: {}, project: null,
    hr: { id: "hr", name: "HR", hr: true }, channels: [], commands: [], channel: null,
    messages: [], unread: {}, status: {}, busy: {}, busyProgress: {}, jobs: {}, openGroups: new Set(),
    workDismissed: {},   // channel -> run startedAt the user cleared, so its working bar stays hidden
    pending: [],   // files attached to the next message
    boards: [], work: [], teamTasks: [], dmTeam: null, view: "chats",
  };

  // ---------- small helpers ----------
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const key = (p, c) => `${p}::${c}`;

  async function api(path, opts = {}) {
    const res = await fetch(`/api${path}`, {
      ...opts,
      headers: { "Content-Type": "application/json", "X-Agent-Chat": "1", ...(opts.headers || {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // Markdown, with raw HTML shown as text and only http(s)/relative links.
  marked.use({
    gfm: true, breaks: true,
    renderer: {
      html({ text }) { return esc(text); },
      image({ text }) { return esc(text); },
      link({ href, tokens }) {
        const label = this.parser.parseInline(tokens);
        return /^(https?:\/\/|\/|#)/i.test(href || "")
          ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
          : label;
      },
    },
  });
  const md = (s) => marked.parse(String(s ?? ""));

  const SHORT = { developer: "DV", ninj: "N", you: "N", "scrum master": "SM", lead: "SM" };
  const TINT = { SM: 0, BA: 1, DV: 2, QA: 3, HR: "" };
  // A person's or agent's avatar, from their name. Same name, same color everywhere.
  function avatar(name, size = "") {
    const n = String(name || "?").trim(), words = n.split(/[\s-]+/);
    const short = SHORT[n.toLowerCase()] || (words.length > 1 ? words.map((w) => w[0]).join("").slice(0, 2) : n.slice(0, 2)).toUpperCase();
    const tint = short === "N" ? "me" : `c${TINT[short] ?? [...n.toLowerCase()].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 997, 7) % 6}`;
    return `<span class="avatar ${tint} ${size}" aria-hidden="true">${esc(short)}</span>`;
  }
  function chById(id) { return state.channels.find((c) => c.id === id); }
  function timeOf(ts) { return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }

  // ---------- loading ----------
  // Each configured project is a team: a team channel (the Scrum Master) plus its members.
  async function loadProjects(keepSelection = false) {
    [state.projects, state.boards] = await Promise.all([api("/projects"), api("/boards")]);
    const loaded = await Promise.all([state.hr, ...state.projects].map(async (p) =>
      [p.id, await api(`/projects/${encodeURIComponent(p.id)}/channels`).catch(() => ({ channels: [], commands: [], missing: true }))]));
    state.teams = Object.fromEntries(loaded);
    for (const [id, data] of loaded) {
      for (const c of data.channels) {
        state.status[key(id, c.id)] = { running: c.running, queued: c.queued, startedAt: c.startedAt, runningCount: c.runningCount, progress: c.progress };
        state.busy[key(id, c.id)] = c.busy || 0;
        state.busyProgress[key(id, c.id)] = c.busyProgress || null;
        state.jobs[key(id, c.id)] = c.jobs || [];
      }
    }
    window.dispatchEvent(new Event("ac:teams"));
    const still = liveProjects().find((p) => p.id === state.project?.id);
    if (keepSelection && still && state.teams[still.id].channels.some((c) => c.id === state.channel)) {
      state.project = still;
      state.channels = state.teams[still.id].channels;
      renderHeader();
      renderChannels();
      loadTeamTasks();
      return;
    }
    const [savedP, savedC] = (store.get("ac.sel") || "").split("::");
    const p = still || liveProjects().find((x) => x.id === savedP) || state.projects.find((x) => !x.archived) || state.hr;
    const chans = state.teams[p.id]?.channels || [];
    await selectChannel(p.id, chans.some((c) => c.id === savedC) ? savedC : mainChannel(p.id));
  }
  const liveProjects = () => [state.hr, ...state.projects.filter((p) => !p.archived)];
  // The team channel, or the first member for a team without a Scrum Master.
  const mainChannel = (pid) => { const c = state.teams[pid]?.channels || []; return (c.find((x) => x.kind === "lead") || c[0])?.id; };

  function channelTitle(project, ch) {
    return ch.kind === "lead" ? `# ${project.name}` : ch.name;
  }

  function renderHeader() {
    const project = state.project, team = state.teams[project.id], ch = chById(state.channel);
    const names = state.channels.filter((c) => c.kind !== "lead").map((c) => c.name);
    el.chName.textContent = ch ? channelTitle(project, ch) : `# ${project.name}`;
    el.chDesc.textContent = team.missing ? `Folder not found: ${project.path}`
      : ch?.kind === "lead" ? [names.slice(0, -1).join(", "), names.at(-1)].filter(Boolean).join(" and ")
      : project.hr ? ch?.description || "" : `${project.name} team. ${ch?.description || ""}`;
    el.chDesc.title = el.chDesc.textContent;
    el.input.placeholder = ch?.kind === "lead" ? `Message # ${project.name}, or @mention an agent` : `Message ${ch?.name || ""}`;
    el.boardBtn.hidden = Boolean(project.hr);
  }

  async function selectChannel(projectId, chId) {
    const project = liveProjects().find((p) => p.id === projectId);
    const team = state.teams[projectId];
    if (!project || !team) return;
    if (state.project && state.project.id !== projectId) { state.pending = []; renderPending(); }
    if (voice.mode && (state.channel !== chId || state.project?.id !== projectId)) endVoice();
    const newTeam = state.project?.id !== projectId;
    state.project = project;
    state.channels = team.channels;
    state.commands = team.commands || [];
    state.channel = chId;
    if (!project.hr) state.dmTeam = projectId;
    el.sidebar.classList.remove("open");
    closeOptions();
    store.set("ac.sel", `${projectId}::${chId}`);
    state.unread[key(projectId, chId)] = 0;
    renderHeader();
    renderChips();
    renderChannels();
    if (newTeam) { state.teamTasks = []; state.work = []; loadTeamTasks(); }
    renderTasks();
    loadWork();
    if (!chById(chId)) { state.messages = []; renderMessages(true); renderWorking(); return; }
    const data = await api(`/projects/${encodeURIComponent(projectId)}/channels/${encodeURIComponent(chId)}/messages`);
    if (state.project.id !== projectId || state.channel !== chId) return;   // another chat was opened meanwhile
    state.messages = data.messages;
    state.status[key(projectId, chId)] = { running: data.running, queued: data.queued, startedAt: data.startedAt, runningCount: data.runningCount, progress: data.progress };
    renderMessages(true);
    renderWorking();
    if (state.view === "chats" && matchMedia("(hover: hover)").matches) el.input.focus();   // a phone would pop its keyboard up
  }

  async function refreshMessages() {
    const { project, channel } = state;
    if (!project || !chById(channel)) return;
    const data = await api(`/projects/${encodeURIComponent(project.id)}/channels/${encodeURIComponent(channel)}/messages`);
    if (state.project.id !== project.id || state.channel !== channel) return;
    state.messages = data.messages;
    renderMessages();
    renderWorking();
  }

  // ---------- rendering ----------
  // "3/7 · Writing tests…" from an agent's to-do list, or "Step 4 · Ran pytest" without one.
  function progressInfo(p) {
    if (!p) return null;
    if (p.plan?.length) {
      const done = p.plan.filter((t) => t.status === "completed").length;
      const cur = p.plan.find((t) => t.status === "in_progress");
      return { text: `${done}/${p.plan.length} · ${cur ? cur.active : p.current || "Working"}`, pct: Math.round((done / p.plan.length) * 100), plan: p.plan };
    }
    return { text: `Step ${p.steps || 0} · ${p.current || "Starting…"}`, pct: null, plan: null };
  }

  const since = (t) => {
    const secs = Math.max(0, Math.floor((Date.now() - t) / 1000));
    return secs >= 3600 ? `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`
      : secs >= 60 ? `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s` : `${secs}s`;
  };

  // What a member is doing right now: its own chat, work handed over by the Scrum Master,
  // a background job, or (for the Scrum Master) running the team channel.
  function activityOf(p, c) {
    const k = key(p.id, c.id), st = state.status[k] || {}, bg = state.jobs[k] || [];
    if (st.running) return progressInfo(st.progress)?.text || "Working";
    if (state.busy[k]) return progressInfo(state.busyProgress[k])?.text || "On a task from the Scrum Master";
    if (bg.length) return `In the background: ${bg[0].title}, ${since(bg[0].startedAt)}`;
    if (c.id === "scrum-master-direct" && state.status[key(p.id, "scrum-master")]?.running) return `Working in # ${p.name}`;
    return "";
  }

  function renderChannels() {
    const unreadOf = (pid, cid) => state.unread[key(pid, cid)] || 0;
    const row = (p, c, label, icon) => {
      const unread = unreadOf(p.id, c?.id), doing = c ? activityOf(p, c) : "";
      const active = state.project?.id === p.id && c?.id === state.channel;
      const missing = state.teams[p.id]?.missing;
      return `<button type="button" class="channel ${active ? "active" : ""} ${unread ? "unread" : ""}" ${active ? 'aria-current="true"' : ""} data-p="${esc(p.id)}" data-ch="${esc(c?.id || "")}">
        ${icon}<span class="channel-text"><span class="channel-name">${esc(label)}</span>${missing ? `<span class="channel-sub warn">Folder not found</span>` : doing ? `<span class="channel-sub" title="${esc(doing)}">${esc(doing)}</span>` : ""}</span>
        ${doing ? `<span class="pulse" role="img" aria-label="Working"></span>` : ""}${unread ? `<span class="badge">${unread}</span>` : ""}
      </button>`;
    };
    const teams = state.projects.filter((p) => !p.archived);
    const dm = teams.find((p) => p.id === state.dmTeam) || teams[0];
    const members = (p) => (state.teams[p.id]?.channels || []).filter((c) => c.kind !== "lead");
    const dmUnread = (p) => members(p).reduce((n, c) => n + unreadOf(p.id, c.id), 0);
    const hr = state.teams.hr?.channels[0];
    const top = el.channels.scrollTop, focused = document.activeElement?.closest?.("#channels [data-ch]")?.dataset;
    el.channels.innerHTML =
      `<div class="group">Team channels<button type="button" class="plus" data-new-team aria-label="New team channel" title="New team channel">+</button></div>`
      + teams.map((p) => { const c = state.teams[p.id]?.channels.find((x) => x.id === mainChannel(p.id)); return row(p, c, p.name, `<span class="hash" aria-hidden="true">#</span>`); }).join("")
      + `<div class="group">Direct messages${teams.length > 1 ? `<select id="dm-team" aria-label="Show agents from team">${teams.map((p) =>
          `<option value="${esc(p.id)}" ${p === dm ? "selected" : ""}>${esc(p.name)}${p !== dm && dmUnread(p) ? ` (${dmUnread(p)} new)` : ""}</option>`).join("")}</select>` : ""}</div>`
      + (dm ? members(dm).map((c) => row(dm, c, c.name, avatar(c.name))).join("") : "")
      + (hr ? row(state.hr, hr, "HR", avatar("HR")) : "");
    el.channels.scrollTop = top;
    if (focused) [...el.channels.querySelectorAll("[data-ch]")].find((b) => b.dataset.p === focused.p && b.dataset.ch === focused.ch)?.focus({ preventScroll: true });
    $("chats-dot").hidden = state.view === "chats" || !Object.values(state.unread).some(Boolean);
  }

  function renderChips() {
    const chips = [];
    if (state.channel === "scrum-master") {
      for (const c of state.commands.filter((c) => c.source === "team")) chips.push({ text: `/${c.name}`, title: c.description });
      if (state.commands.some((c) => c.name === "standup")) chips.push({ text: "/standup auto", title: "Run the approved plan without the meeting" });
      chips.push({ text: "What's the status?", title: "Quick update from the board" });
    }
    el.chips.innerHTML = chips.map((c) => `<button type="button" class="chip" title="${esc(c.title || "")}">${esc(c.text)}</button>`).join("");
  }

  function nearBottom() {
    const m = el.messages;
    return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
  }

  function renderMessages(forceBottom = false) {
    const stick = forceBottom || nearBottom();
    if (!chById(state.channel)) {
      el.messages.innerHTML = `<div class="empty"><h3>This team’s folder can’t be found</h3><p>It may have been moved or renamed. Choose its new place under More options, Project folder.</p></div>`;
      return;
    }
    const ch = chById(state.channel);
    if (!state.messages.length) {
      el.messages.innerHTML = `<div class="empty"><h3>${esc(ch ? channelTitle(state.project, ch) : "")}</h3><p>${
        state.channel === "scrum-master"
          ? "Drop a task here, or type <code>/standup</code> to start the daily standup. The Scrum Master hands the work to the team."
          : state.project?.hr
            ? "Ask HR to hire an agent for a team (e.g. <i>“hire a UX designer for Trinote”</i>) or to set up a new team for a project folder."
            : `Talk to ${esc(ch?.name)} directly. It works in the project’s folder and remembers this conversation.`
      }</p></div>`;
      return;
    }

    const running = state.status[key(state.project.id, state.channel)]?.running;
    const html = [];
    for (let i = 0; i < state.messages.length; i++) {
      const m = state.messages[i];
      if (m.role === "activity") {
        const group = [];
        while (i < state.messages.length && state.messages[i].role === "activity") group.push(state.messages[i++]);
        i--;
        const id = group[0].id;
        const isLast = i === state.messages.length - 1;
        const open = state.openGroups.has(id) || (running && isLast);
        const handoffs = group.filter((g) => g.handoff).map((g) => g.handoff);
        const label = `${group.length} step${group.length > 1 ? "s" : ""}${handoffs.length ? ` · handed to ${[...new Set(handoffs)].join(", ")}` : ""}`;
        html.push(`<details class="activity" data-group="${esc(id)}" ${open ? "open" : ""}><summary>${esc(label)}</summary><ol>${
          group.map((g) => `<li class="${g.handoff ? "handoff" : ""}">${g.agent && g.agent !== state.channel ? `<span class="tag">${esc(g.agent)}</span>` : ""}${esc(g.text)}</li>`).join("")
        }</ol></details>`);
        continue;
      }
      html.push(renderOne(m));
    }
    el.messages.innerHTML = html.join("");
    if (stick) el.messages.scrollTop = el.messages.scrollHeight;
  }

  function renderOne(m) {
    const ch = chById(m.agent || state.channel);
    switch (m.role) {
      case "user":
        return `<div class="msg user ${m.auto ? "auto" : ""}">${avatar("Ninj", "big")}<div class="body"><div class="who">Ninj<time>${m.auto ? `${esc(m.label || "Approval")}, ` : ""}${timeOf(m.ts)}</time></div><div class="md">${md(m.text)}</div>${fileLinks(m)}</div></div>`;
      case "agent": {
        // The "Spoken summary:" line is for the read-aloud hook; show it small and quiet.
        let text = String(m.text || ""), spoken = "";
        const sm = text.match(/\n?\**Spoken summary:?\**:?\s*([^\n]+)\s*$/i);
        if (sm) { spoken = sm[1]; text = text.slice(0, sm.index); }
        return `<div class="msg agent">${avatar(ch?.name || m.agent, "big")}<div class="body"><div class="who">${esc(ch ? ch.name : m.agent)}<time>${timeOf(m.ts)}</time></div><div class="md">${md(text)}</div>${spoken ? `<div class="spoken">🔊 ${esc(spoken)}</div>` : ""}</div></div>`;
      }
      case "notice": {
        const icon = { good: "✓", attention: "!", info: "i" }[m.kind] || "i";
        let actions = "";
        if (m.approval) {
          actions = m.approved
            ? `<div class="n-actions"><span class="approved">✓ Allowed once</span></div>`
            : `<div class="n-actions"><button class="btn primary" data-approve="${esc(m.id)}">Allow once</button><span class="muted">Or leave it, and the agent carries on without it.</span></div>`;
        }
        return `<div class="notice ${esc(m.kind)}" data-id="${esc(m.id)}"><div class="n-title">${icon} ${esc(m.title)}<span class="n-from">${esc(m.from || "")} · ${timeOf(m.ts)}</span></div><div class="md">${md(m.text)}</div>${actions}</div>`;
      }
      case "move":
        return `<div class="move"><span>${esc(m.by)} ${m.added ? "added" : "moved"} <b title="${esc(m.title)}">${esc(m.taskId || m.title)}</b> ${m.added ? "in" : "to"} <b>${esc(m.status)}</b></span><button type="button" class="text-link" data-board="${esc(m.board)}">View board</button></div>`;
      case "meta":
        return m.text ? `<div class="meta">${esc(m.text)}</div>` : "";
      default:
        return `<div class="system md">${md(m.text)}</div>`;
    }
  }

  let workingTimer = null;
  function renderWorking() {
    const st = state.status[key(state.project?.id, state.channel)] || {};
    el.stop.hidden = !st.running;
    clearInterval(workingTimer);
    const bg = state.jobs[key(state.project?.id, state.channel)] || [];
    const jobsHtml = () => bg.map((j) =>
      `<span class="w-job">⏳ <b>Background:</b> ${esc(j.title)} · ${since(j.startedAt)} <button type="button" class="link-btn" data-stopjob="${esc(j.id)}">Stop</button></span>`).join("");
    // User cleared this run's activity: keep hidden until a new run starts (still show if a background job needs it).
    if (st.running && st.startedAt && state.workDismissed[key(state.project?.id, state.channel)] === st.startedAt && !bg.length) { el.working.hidden = true; return; }
    if (!st.running && !bg.length) { el.working.hidden = true; return; }
    el.working.hidden = false;
    if (!st.running) {
      const drawJobs = () => { el.workingText.innerHTML = jobsHtml(); };
      drawJobs();
      workingTimer = setInterval(drawJobs, 1000);
      return;
    }
    const info = progressInfo(st.progress);
    const chNow = chById(state.channel);
    const name = chNow?.kind === "lead" ? "The team" : chNow?.name || "Agent";
    const draw = () => {
      const secs = st.startedAt ? Math.floor((Date.now() - st.startedAt) / 1000) : 0;
      const t = secs >= 60 ? `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s` : `${secs}s`;
      el.workingText.innerHTML =
        `<span class="w-head"><b>${esc(name)} is working</b> · ${t}${st.runningCount > 1 ? ` · ${st.runningCount} tasks running` : ""}${st.queued ? ` · ${st.queued} queued` : ""}</span>`
        + (info ? `<span class="w-now">${esc(info.text)}</span>` : "")
        + (info?.pct != null ? `<span class="w-bar"><i style="width:${info.pct}%"></i></span>` : "")
        + (info?.plan ? `<details class="w-plan" ${state.planOpen ? "open" : ""}><summary>Plan</summary><ul>${info.plan.map((it) =>
            `<li class="${it.status}">${it.status === "completed" ? "✓" : it.status === "in_progress" ? "▸" : "○"} ${esc(it.status === "in_progress" ? it.active : it.text)}</li>`).join("")}</ul></details>` : "")
        + jobsHtml();
    };
    draw();
    workingTimer = setInterval(() => {
      // Only refresh the clock; keep the plan's open/closed state.
      const head = el.workingText.querySelector(".w-head");
      if (!head) return draw();
      const secs = st.startedAt ? Math.floor((Date.now() - st.startedAt) / 1000) : 0;
      const t = secs >= 60 ? `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s` : `${secs}s`;
      head.innerHTML = `<b>${esc(name)} is working</b> · ${t}${st.runningCount > 1 ? ` · ${st.runningCount} tasks running` : ""}${st.queued ? ` · ${st.queued} queued` : ""}`;
    }, 1000);
  }
  el.working.addEventListener("click", (e) => {
    const b = e.target.closest("[data-stopjob]");
    if (b) { b.disabled = true; api(`/jobs/${encodeURIComponent(b.dataset.stopjob)}/stop`, { method: "POST" }).catch((err) => alertInline(err.message)); return; }
    if (e.target.closest("#work-clear")) {
      const st = state.status[key(state.project?.id, state.channel)] || {};
      if (st.startedAt) state.workDismissed[key(state.project?.id, state.channel)] = st.startedAt;
      el.working.hidden = true;
      clearInterval(workingTimer);
    }
  });
  // Keep "Background: … · 4m 12s" ticking in the sidebar.
  setInterval(() => { if (Object.values(state.jobs).some((l) => l?.length)) renderChannels(); }, 5000);
  el.working.addEventListener("toggle", (e) => { if (e.target.matches?.(".w-plan")) state.planOpen = e.target.open; }, true);

  // ---------- live updates ----------
  function connect() {
    const es = new EventSource("/api/events");
    es.onopen = () => {
      if (el.connDot.classList.contains("bad")) loadProjects(true).then(refreshMessages).catch(() => {});   // catch up after a restart, or a phone waking up
      el.connDot.className = "dot ok"; el.connText.textContent = "Connected"; };
    let boot = null;
    es.addEventListener("hello", (e) => {
      const now = JSON.parse(e.data).boot;
      if (boot && boot !== now) { try { sessionStorage.setItem("ac.draft", el.input.value); } catch {} location.reload(); }   // restarted: get the new page
      boot = now;
    });
    es.onerror = () => { el.connDot.className = "dot bad"; el.connText.textContent = "Reconnecting…"; };

    es.addEventListener("message", (e) => {
      const { projectId, channel, message } = JSON.parse(e.data);
      const here = state.project?.id === projectId && state.channel === channel;
      if (here) {
        if (!state.messages.some((m) => m.id === message.id)) state.messages.push(message);
        renderMessages();
      } else if (!["activity", "meta", "move"].includes(message.role)) {
        const k = key(projectId, channel);
        state.unread[k] = (state.unread[k] || 0) + 1;
        renderChannels();
      }
      maybeNotify(projectId, channel, message, here);
      voiceOnMessage(projectId, channel, message);
    });

    es.addEventListener("status", (e) => {
      const s = JSON.parse(e.data);
      state.status[key(s.projectId, s.channel)] = s;
      renderChannels();
      if (state.project?.id === s.projectId) loadWork();
      if (state.project?.id === s.projectId && state.channel === s.channel) { renderWorking(); renderMessages(); }
      voiceOnStatus(s);
    });

    es.addEventListener("board", (e) => {
      const b = JSON.parse(e.data);
      if (b.projectId === state.project?.id) loadTeamTasks();
      window.dispatchEvent(new CustomEvent("ac:board", { detail: b }));
    });

    es.addEventListener("teams", () => { loadProjects(true).catch(() => {}); });

    es.addEventListener("jobs", (e) => {
      const j = JSON.parse(e.data);
      state.jobs[key(j.projectId, j.channel)] = j.jobs;
      renderChannels();
      if (state.project?.id === j.projectId) renderTasks();
      if (state.project?.id === j.projectId && state.channel === j.channel) renderWorking();
    });

    es.addEventListener("busy", (e) => {
      const b = JSON.parse(e.data);
      state.busy[key(b.projectId, b.agent)] = b.count;
      state.busyProgress[key(b.projectId, b.agent)] = b.count ? b.progress : null;
      renderChannels();
      if (state.project?.id === b.projectId) renderTasks();
    });

    es.addEventListener("attachment", (e) => {
      const { attachment } = JSON.parse(e.data);
      const f = state.pending.find((x) => x.id === attachment.id);
      if (f) { Object.assign(f, attachment); renderPending(); }
    });

    es.addEventListener("approved", (e) => {
      const { projectId, channel, messageId } = JSON.parse(e.data);
      if (state.project?.id === projectId && state.channel === channel) {
        const m = state.messages.find((x) => x.id === messageId);
        if (m) { m.approved = true; renderMessages(); }
      }
    });
  }

  function maybeNotify(projectId, channel, m, here) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    if (here && !document.hidden) return;
    const important = m.role === "notice" || m.role === "agent" || (m.role === "system" && /error|exited/i.test(m.text));
    if (!important) return;
    const project = state.projects.find((p) => p.id === projectId);
    const ch = state.teams[projectId]?.channels.find((c) => c.id === channel);
    const who = m.role === "notice" ? m.title : (ch?.kind === "lead" ? `# ${project?.name || ""}` : ch?.name || channel);
    const text = String(m.text || "").replace(/[`*#>_]/g, "").slice(0, 160);
    const title = `${who}${project ? ` · ${project.name}` : ""}`;
    const opts = { body: text, tag: m.id, icon: "icon.png", data: { projectId, channel } };
    // Phones only show notifications through the service worker, and only it gets the tap.
    const fallback = () => {
      const n = new Notification(title, opts);
      n.onclick = () => { window.focus(); openChat(projectId, channel); n.close(); };
    };
    (swReady || Promise.resolve(null)).then((reg) => reg ? reg.showNotification(title, opts) : fallback()).catch(() => {});
  }
  function openChat(projectId, channel) { showView("chats"); selectChannel(projectId, channel); }
  const swReady = "serviceWorker" in navigator && window.isSecureContext
    ? navigator.serviceWorker.register("sw.js").then(() => navigator.serviceWorker.ready).catch(() => null) : null;
  navigator.serviceWorker?.addEventListener("message", (e) => { if (e.data?.open) openChat(e.data.open.projectId, e.data.open.channel); });

  // ---------- actions ----------
  async function sendMessage(text) {
    text = text.trim();
    const files = state.pending.filter((f) => f.id && !f.error);
    if (state.pending.some((f) => f.progress < 1 && !f.error)) return alertInline("Wait for the upload to finish.");
    if (voice.dictating) { voice.dictating = false; stopListening(); setVoiceUi("paused"); }
    if ((!text && !files.length) || !state.project || !state.channel) return;
    if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
    el.input.value = "";
    autosize();
    const sentPending = state.pending;
    state.pending = [];
    renderPending();
    try {
      await api(`/projects/${encodeURIComponent(state.project.id)}/channels/${encodeURIComponent(state.channel)}/messages`, {
        method: "POST", body: { text, attachments: files.map((f) => f.id) },
      });
    } catch (err) {
      alertInline(err.message);
      el.input.value = text;
      state.pending = sentPending;
      renderPending();
    }
  }

  function alertInline(text) {
    state.messages.push({ id: `local-${Date.now()}`, role: "system", text: `⚠️ ${text}`, ts: new Date().toISOString() });
    renderMessages(true);
  }

  function autosize() {
    el.input.style.height = "auto";
    el.input.style.height = Math.min(el.input.scrollHeight, 220) + "px";
  }

  el.composer.addEventListener("submit", (e) => { e.preventDefault(); sendMessage(el.input.value); });
  el.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(el.input.value); }
  });
  el.input.addEventListener("input", autosize);

  el.chips.addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    const t = chip.textContent;
    if (t === "/standup" || t === "/standup auto" || !t.startsWith("/")) return sendMessage(t);
    el.input.value = t + " ";
    el.input.focus();
  });

  el.channels.addEventListener("click", (e) => {
    const b = e.target.closest(".channel");
    if (b) selectChannel(b.dataset.p, b.dataset.ch);
  });
  el.channels.addEventListener("change", (e) => {
    if (e.target.id === "dm-team") { state.dmTeam = e.target.value; renderChannels(); $("dm-team").focus(); }
  });


  el.messages.addEventListener("toggle", (e) => {
    const d = e.target;
    if (d.matches?.("details.activity")) d.open ? state.openGroups.add(d.dataset.group) : state.openGroups.delete(d.dataset.group);
  }, true);

  el.messages.addEventListener("click", async (e) => {
    const open = e.target.closest("[data-board]");
    if (open) return AC.openBoard(state.project.id, open.dataset.board);
    const b = e.target.closest("[data-approve]");
    if (!b) return;
    b.disabled = true;
    try {
      await api("/approvals", { method: "POST", body: { project: state.project.id, channel: state.channel, messageId: b.dataset.approve } });
    } catch (err) { b.disabled = false; alertInline(err.message); }
  });

  el.stop.addEventListener("click", () =>
    api(`/projects/${encodeURIComponent(state.project.id)}/channels/${encodeURIComponent(state.channel)}/stop`, { method: "POST" }).catch((e) => alertInline(e.message)));

  // ---------- views ----------
  function showView(view) {
    state.view = view;
    store.set("ac.view", view);
    for (const b of document.querySelectorAll("[data-view]")) b.dataset.view === view ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current");
    $("side-chats").hidden = el.main.hidden = view !== "chats";
    $("side-boards").hidden = $("board-view").hidden = view !== "boards";
    renderTasks();
    renderChannels();
    window.dispatchEvent(new Event("ac:view"));
  }
  document.querySelector(".rail").addEventListener("click", (e) => {
    const b = e.target.closest("[data-view]");
    if (!b) return;
    if (matchMedia("(max-width: 860px)").matches) el.sidebar.classList.toggle("open", state.view !== b.dataset.view || !el.sidebar.classList.contains("open"));
    showView(b.dataset.view);
  });
  for (const b of document.querySelectorAll("[data-menu]")) b.addEventListener("click", () => el.sidebar.classList.toggle("open"));
  el.boardBtn.addEventListener("click", () => AC.openBoard(state.project.id));

  const themeLabel = () => { $("theme-label").textContent = document.documentElement.dataset.theme === "dark" ? "Light" : "Dark"; };
  $("theme").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    store.set("ac.theme", next);
    themeLabel();
  });
  themeLabel();

  function closeOptions() { el.optionsPanel.hidden = true; el.options.setAttribute("aria-expanded", "false"); }

  // ---------- what the team is doing ----------
  // "One after another" is the team channel's own queue: the running message with the agent's
  // to-do list, then the follow-ups. Everything else that's running is "At the same time".
  const titleOf = (text) => {
    const t = String(text || "").split("\n").map((l) => l.replace(/^[#>*\-\s]+|[*`_]/g, "").trim()).find(Boolean) || "Task";
    return t.startsWith("/standup") ? (t.includes("auto") ? "Run today’s plan" : "Daily standup") : t.length > 110 ? t.slice(0, 109) + "…" : t;
  };
  let workTimer = null;
  function loadWork() {
    clearTimeout(workTimer);
    workTimer = setTimeout(async () => {
      const project = state.project;
      if (!project || project.hr) return;
      const work = await api(`/projects/${encodeURIComponent(project.id)}/work`).catch(() => null);
      if (work && state.project === project) { state.work = work; renderTasks(); }
    }, 250);
  }
  async function loadTeamTasks() {
    const project = state.project;
    if (!project || project.hr) return;
    const mine = state.boards.filter((b) => b.projectId === project.id && !b.archived);
    const all = await Promise.all(mine.map((b) => api(`/boards/${encodeURIComponent(b.projectId)}/${encodeURIComponent(b.id)}`).catch(() => null)));
    if (state.project?.id !== project.id) return;
    state.teamTasks = all.filter(Boolean).flatMap((b) => b.tasks);
    renderTasks();
  }

  const tick = (s) => `<span class="tick ${s}" role="img" aria-label="${{ on: "Done", doing: "In progress" }[s] || "To do"}"></span>`;
  const step = (text, s, who = "") => `<li class="${s === "on" ? "ticked" : s === "doing" ? "now" : ""}">${tick(s)}<span>${esc(text)}</span>${who ? `<small>${esc(who)}</small>` : ""}</li>`;
  const DONE_STEPS = { Refining: 0, Ready: 1, "In Dev": 1, "In QA": 2, "Ready for Ninj": 3, Blocked: 0 };
  function boardTask(t) {
    const n = DONE_STEPS[t.status], moving = ["Refining", "In Dev", "In QA"].includes(t.status);
    const steps = [["Write the story", "BA"], ["Build it", "Developer"], ["Test it", "QA"], ["Review it", "You"]];
    return `<details class="work" data-task="${esc(t.id || t.title)}" ${state.openTasks?.has(t.id || t.title) ? "open" : ""}><summary><span class="work-top"><span>${esc(t.id)}</span><span>${esc(t.status === "Ready for Ninj" ? "Waiting for you" : t.status)}</span></span><b>${esc(t.title)}</b></summary>${
      t.status === "Blocked" ? `<ul class="steps"><li><span class="muted">${esc(t.notes || t.delivery || "See the board for what it’s waiting on.")}</span></li></ul>`
        : `<ol class="steps">${steps.map(([s, who], i) => step(s, i < n ? "on" : i === n && moving ? "doing" : "", who)).join("")}</ol>`}</details>`;
  }

  function renderTasks() {
    const box = el.tasks, project = state.project;
    box.hidden = state.view !== "chats" || !project || Boolean(project.hr);
    if (box.hidden) return;
    const main = state.work.find((w) => w.channel === mainChannel(project.id)) || { queue: [], parallel: [], done: [] };
    const live = (w, r) => (w.current === r ? state.status[key(project.id, w.channel)]?.progress : null) || r.progress;
    const nameOf = (id) => state.channels.find((c) => c.id === id)?.name || id;

    const line = [];
    for (const t of main.done) line.push(`<article class="work"><ul class="steps" style="margin:0">${step(titleOf(t), "on")}</ul></article>`);
    if (main.current) {
      const p = live(main, main.current), plan = p?.plan || [];
      const done = plan.filter((x) => x.status === "completed").length;
      line.push(`<article class="work"><div class="work-top"><span>Now</span><span>${plan.length ? `${done} of ${plan.length} done` : since(main.current.startedAt)}</span></div><h4>${esc(titleOf(main.current.text))}</h4><ol class="steps">${
        plan.length ? plan.map((x) => step(x.status === "in_progress" ? x.active : x.text, { completed: "on", in_progress: "doing" }[x.status] || "")).join("") : step(p?.current || "Starting", "doing")}</ol></article>`);
    }
    main.queue.forEach((t) => line.push(`<article class="work"><div class="work-top"><span>Follow-up</span><span>Up next</span></div><ul class="steps" style="margin:4px 0 0">${step(titleOf(t), "")}</ul></article>`));

    const beside = [];
    const add = (name, title, note) => beside.push(`<div class="beside">${avatar(name, "small")}<span>${esc(title)}<small>${esc(note)}</small></span></div>`);
    const noteOf = (p) => progressInfo(p)?.text || "Working";
    for (const w of state.work) {
      if (w !== main && w.current) add(nameOf(w.channel), titleOf(w.current.text), `${nameOf(w.channel)}, ${noteOf(live(w, w.current))}`);
      for (const r of w.parallel) add(nameOf(w.channel), titleOf(r.text), `${nameOf(w.channel)}, ${noteOf(r.progress)}`);
    }
    for (const c of state.channels) {
      const k = key(project.id, c.id);
      if (state.busy[k]) add(c.name, `${c.name} is on a task`, noteOf(state.busyProgress[k]));
      for (const j of state.jobs[k] || []) add(c.name, j.title, `Background job, ${since(j.startedAt)}`);
    }
    const onBoard = state.teamTasks.filter((t) => t.status in DONE_STEPS);
    const order = ["Ready for Ninj", "In QA", "In Dev", "Blocked", "Refining", "Ready"];
    onBoard.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));

    const closed = store.get("ac.tasksClosed") === "1" || (store.get("ac.tasksClosed") === null && innerWidth <= 1180);
    const count = (main.current ? 1 : 0) + main.queue.length + beside.length + onBoard.length;
    const hadFocus = box.contains(document.activeElement) && document.activeElement.matches("[data-tasks]");
    box.classList.toggle("closed", closed);
    const top = box.scrollTop;
    box.innerHTML = closed
      ? `<button type="button" class="tasks-open" data-tasks="open" aria-expanded="false" title="Show team tasks"><span class="icon-btn"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="M12.5 4l-4 4 4 4M7.5 4l-4 4 4 4"/></svg></span><b>${count}</b><span>Show team tasks</span></button>`
      : `<div class="tasks-head"><h2>What the team is doing</h2><button type="button" class="icon-btn bare" data-tasks="close" aria-expanded="true" aria-label="Hide team tasks" title="Hide team tasks"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="M3.5 4 7.5 8l-4 4M8.5 4l4 4-4 4"/></svg></button></div>`
        + (line.length ? `<section><h3>One after another</h3>${line.join("")}</section>` : "")
        + (beside.length ? `<section><h3>At the same time</h3><div class="work">${beside.join("")}</div></section>` : "")
        + (onBoard.length ? `<section><h3>In progress on the board</h3>${onBoard.slice(0, 8).map(boardTask).join("")}${onBoard.length > 8 ? `<p class="muted">And ${onBoard.length - 8} more on the board</p>` : ""}</section>` : "")
        + (count || line.length ? "" : `<p class="muted">Nothing running. Send a task in the team channel and it shows up here, with its follow-ups below it.</p>`);
    box.scrollTop = top;
    if (hadFocus) box.querySelector("[data-tasks]").focus();
  }
  el.tasks.addEventListener("click", (e) => {
    const b = e.target.closest("[data-tasks]");
    if (b) { store.set("ac.tasksClosed", b.dataset.tasks === "close" ? "1" : "0"); renderTasks(); }
  });
  el.tasks.addEventListener("toggle", (e) => {
    const id = e.target.dataset?.task;
    if (id) { state.openTasks ??= new Set(); e.target.open ? state.openTasks.add(id) : state.openTasks.delete(id); }
  }, true);

  // ---------- attachments ----------
  const FILE_ICON = { pdf: "📄", word: "📝", excel: "📊", image: "🖼️", video: "🎬", audio: "🎧", text: "📃", other: "📎" };
  const fmtSize = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
  function kindOf(name) {
    const ext = (name.split(".").pop() || "").toLowerCase();
    if (ext === "pdf") return "pdf";
    if (["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(ext)) return "image";
    if (ext === "docx") return "word";
    if (["xlsx", "xlsm"].includes(ext)) return "excel";
    if (["mp4", "mov", "webm", "mkv", "avi", "m4v", "wmv"].includes(ext)) return "video";
    if (["mp3", "wav", "m4a", "ogg", "flac", "aac", "wma"].includes(ext)) return "audio";
    if (["txt", "md", "csv", "json", "log"].includes(ext)) return "text";
    return "other";
  }

  function fileLinks(m) {
    if (!m.attachments?.length) return "";
    return `<div class="msg-files">${m.attachments.map((a) =>
      `<a href="/api/projects/${encodeURIComponent(state.project.id)}/attachments/${encodeURIComponent(a.id)}" title="Download ${esc(a.name)}">${FILE_ICON[a.kind] || "📎"} ${esc(a.name)}</a>`).join("")}</div>`;
  }

  function renderPending() {
    $("pending").innerHTML = state.pending.map((f) => {
      let meta;
      if (f.error) meta = `<span class="fmeta err">${esc(f.error)}</span>`;
      else if (f.progress < 1) meta = `<span class="bar"><i style="width:${Math.round(f.progress * 100)}%"></i></span>`;
      else if (f.status === "processing") meta = `<span class="fmeta">${["video", "audio", "word", "excel"].includes(f.kind) ? "preparing…" : fmtSize(f.size)}</span>`;
      else meta = `<span class="fmeta">${esc(f.summary || fmtSize(f.size))}</span>`;
      return `<span class="file-chip" data-local="${f.local}" title="${esc(f.name)}${f.summary ? " · " + esc(f.summary) : ""}">${FILE_ICON[f.kind] || "📎"} <span class="fname">${esc(f.name)}</span>${meta}<button type="button" class="x" title="Remove" data-remove="${f.local}">×</button></span>`;
    }).join("");
    el.send.disabled = state.pending.some((f) => f.progress < 1 && !f.error);
  }

  let localSeq = 0;
  function addFiles(fileList) {
    if (!state.project || !state.channel) return;
    for (const file of fileList) {
      const name = file.name && file.name !== "image.png" ? file.name : `screenshot-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.png`;
      const f = { local: ++localSeq, name, size: file.size, kind: kindOf(name), progress: 0, status: "uploading" };
      state.pending.push(f);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/projects/${encodeURIComponent(state.project.id)}/channels/${encodeURIComponent(state.channel)}/uploads?name=${encodeURIComponent(name)}`);
      xhr.setRequestHeader("X-Agent-Chat", "1");
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) { f.progress = Math.min(0.99, e.loaded / e.total); renderPending(); } };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status >= 300) { f.error = data.error || "Upload failed"; f.progress = 1; }
        else Object.assign(f, data, { progress: 1 });
        renderPending();
      };
      xhr.onerror = () => { f.error = "Upload failed"; f.progress = 1; renderPending(); };
      xhr.send(file);
    }
    renderPending();
  }

  $("attach").addEventListener("click", () => $("file-input").click());
  $("file-input").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
  $("pending").addEventListener("click", (e) => {
    const b = e.target.closest("[data-remove]");
    if (!b) return;
    state.pending = state.pending.filter((f) => String(f.local) !== b.dataset.remove);
    renderPending();
  });
  el.input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  let dragDepth = 0;
  const main = $("main"), drop = $("drop");
  main.addEventListener("dragenter", (e) => { if ([...e.dataTransfer.types].includes("Files")) { dragDepth++; drop.hidden = false; } });
  main.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; drop.hidden = true; } });
  main.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) e.preventDefault(); });
  main.addEventListener("drop", (e) => {
    e.preventDefault(); dragDepth = 0; drop.hidden = true;
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });

  // ---------- voice ----------
  // Dictation (🎤) and a hands-free voice mode (🎙 Voice): you talk, it sends when you pause,
  // reads the reply aloud, then listens again. Uses the browser's built-in speech recognition
  // and speech synthesis (Chrome or Edge).
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const voice = {
    mode: false,          // hands-free voice mode on?
    dictating: false,     // 🎤 dictation on?
    rec: null, listening: false, finalText: "", silence: null,
    awaitingReply: false, spoke: false, sawRunning: false,
    spokenIds: new Set(),   // ids already read aloud, so a re-delivered message isn't spoken twice
  };
  const vEl = {
    toggle: $("voice-toggle"), bar: $("voice-bar"), state: $("voice-state"), live: $("voice-live"),
    skip: $("voice-skip"), end: $("voice-end"), mic: $("mic"),
  };
  if (SR && "speechSynthesis" in window) { vEl.toggle.hidden = false; vEl.mic.hidden = false; }

  function setVoiceUi(mode, live = "") {
    vEl.bar.hidden = !voice.mode;
    vEl.bar.dataset.mode = mode;
    vEl.state.textContent = { listening: "Listening…", thinking: "Working on it…", speaking: "Speaking…", paused: "Paused" }[mode] || "";
    vEl.live.textContent = live;
    vEl.skip.hidden = mode !== "speaking";
    vEl.toggle.classList.toggle("on", voice.mode);
    vEl.mic.classList.toggle("on", voice.dictating);
  }

  function startListening() {
    if (!SR || voice.listening) return;
    const rec = new SR();
    rec.lang = store.get("ac.voiceLang") || navigator.language || "en-US";
    rec.continuous = true;
    rec.interimResults = true;
    voice.rec = rec;
    voice.finalText = "";
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) voice.finalText += r[0].transcript + " ";
        else interim += r[0].transcript;
      }
      const text = (voice.finalText + interim).trim();
      el.input.value = text;
      autosize();
      if (voice.mode) {
        setVoiceUi("listening", text);
        // Send after a short pause, like a phone conversation.
        clearTimeout(voice.silence);
        if (voice.finalText.trim()) voice.silence = setTimeout(sendVoiceTurn, 1400);
      }
    };
    rec.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        alertInline("Microphone access was blocked. Allow the microphone for 127.0.0.1 in the browser's address bar.");
        endVoice();
      }
    };
    rec.onend = () => {
      voice.listening = false;
      // The browser stops listening after a while; keep it going while we're meant to be listening.
      if ((voice.mode && !voice.awaitingReply && !speechSynthesis.speaking) || voice.dictating) {
        tryStart(rec);
      }
    };
    tryStart(rec);
  }

  // Start recognition, surviving Chrome's transient throws. An InvalidStateError means it is
  // already listening (treat as success); any other failure gets one retry so we never leave
  // the mic silently dead with no way back.
  function tryStart(rec, retry = true) {
    if (!rec || voice.rec !== rec) return;
    try { rec.start(); voice.listening = true; }
    catch (err) {
      if (err && err.name === "InvalidStateError") { voice.listening = true; return; }
      voice.listening = false;
      if (retry) setTimeout(() => tryStart(rec, false), 300);
    }
  }

  function stopListening() {
    clearTimeout(voice.silence);
    if (voice.rec) { voice.rec.onend = null; try { voice.rec.stop(); } catch {} }
    voice.rec = null;
    voice.listening = false;
  }

  function sendVoiceTurn() {
    const text = el.input.value.trim();
    if (!text) return;
    stopListening();
    voice.awaitingReply = true;
    voice.spoke = false;
    voice.sawRunning = false;
    setVoiceUi("thinking", text);
    sendMessage(text);
  }

  function speakable(m) {
    if (m.role === "notice") return `${m.title}. ${plain(m.text)}`;
    const t = String(m.text || "");
    const sm = t.match(/Spoken summary:?\**:?\s*([^\n]+)/i);
    if (sm) return sm[1];
    return plain(t);
  }
  function plain(t) {
    let out = String(t || "")
      .replace(/```[\s\S]*?```/g, " (code block) ")
      .split("\n").filter((l) => !/^\s*\|/.test(l) && !/^\s*[-=]{3,}\s*$/.test(l)).join("\n")
      .replace(/<[^>]*>/g, " ")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[`*_#>]/g, "")
      .replace(/\s+/g, " ").trim();
    if (out.length > 700) out = out.slice(0, 700).replace(/\s+\S*$/, "") + "… The rest is in the chat.";
    return out;
  }

  function pickVoice() {
    const voices = speechSynthesis.getVoices();
    const lang = (navigator.language || "en-US").slice(0, 2);
    return voices.find((v) => /natural/i.test(v.name) && v.lang.startsWith(lang))
      || voices.find((v) => /google/i.test(v.name) && v.lang.startsWith(lang))
      || voices.find((v) => v.lang.startsWith(lang)) || null;
  }

  function speak(text) {
    if (!text) return;
    stopListening();
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice();
    if (v) u.voice = v;
    u.rate = 1.05;
    u.onstart = () => setVoiceUi("speaking", text);
    u.onend = u.onerror = () => maybeResume();
    speechSynthesis.speak(u);
  }

  // The single path back to listening. Idempotent and safe to call from either trigger —
  // speech finished, or the run's status changed — so whichever happens last resumes the mic.
  // It re-reads the live status and speech state each time, so a stale or out-of-order status
  // can no longer strand us in "Working on it…" with a dead mic.
  function maybeResume() {
    if (!voice.mode || !voice.awaitingReply) return;
    const st = state.status[key(state.project?.id, state.channel)] || {};
    if (st.running || st.queued) { setVoiceUi("thinking"); return; }   // run still going; a later event retriggers
    if (speechSynthesis.speaking || speechSynthesis.pending) return;   // let speech finish; its onend retriggers
    voice.awaitingReply = false;
    el.input.value = ""; autosize();
    setVoiceUi("listening");
    startListening();
  }

  // Called for every live message and status change.
  function voiceOnMessage(projectId, channel, m) {
    if (!voice.mode || state.project?.id !== projectId || state.channel !== channel) return;
    if (m.role === "agent" || (m.role === "notice" && m.kind === "attention")) {
      if (voice.spokenIds.has(m.id)) return;   // the live stream can deliver a message twice; read it once
      voice.spokenIds.add(m.id);
      voice.spoke = true;
      speak(speakable(m));
    }
  }
  function voiceOnStatus(s) {
    if (!voice.mode || state.project?.id !== s.projectId || state.channel !== s.channel) return;
    if (s.running) { voice.sawRunning = true; return; }
    // Finished = it ran, and nothing more is queued.
    if (!voice.awaitingReply || !voice.sawRunning || s.queued) return;
    if (!voice.spoke && !speechSynthesis.speaking && !speechSynthesis.pending) { speak("Done."); return; }
    maybeResume();
  }

  function startVoice() {
    voice.dictating = false;
    voice.mode = true;
    voice.spokenIds.clear();
    speechSynthesis.getVoices();
    el.input.value = ""; autosize();
    setVoiceUi("listening");
    startListening();
  }
  function endVoice() {
    voice.mode = false;
    voice.awaitingReply = false;
    voice.dictating = false;
    speechSynthesis.cancel();
    stopListening();
    setVoiceUi("paused");
  }

  vEl.toggle.addEventListener("click", () => (voice.mode ? endVoice() : startVoice()));
  vEl.end.addEventListener("click", endVoice);
  vEl.skip.addEventListener("click", () => { speechSynthesis.cancel(); setTimeout(maybeResume, 60); });
  vEl.mic.addEventListener("click", () => {
    if (voice.mode) return;
    if (voice.dictating) { voice.dictating = false; stopListening(); setVoiceUi("paused"); el.input.focus(); return; }
    voice.dictating = true;
    setVoiceUi("paused");
    startListening();
  });

  // Shared with boards.js.
  window.AC = { $, api, esc, md, store, state, avatar, closeOptions, showView, selectChannel, mainChannel, renderChannels, renderTasks, loadTeamTasks, openBoard() {} };
  window.addEventListener("DOMContentLoaded", () => {
    try { el.input.value = sessionStorage.getItem("ac.draft") || ""; sessionStorage.removeItem("ac.draft"); autosize(); } catch {}
    const open = new URLSearchParams(location.search).get("open");   // a notification tapped while the app was closed
    if (open) { store.set("ac.sel", open); store.set("ac.view", "chats"); history.replaceState(null, "", "/"); }
    showView(store.get("ac.view") === "boards" ? "boards" : "chats");
    connect();
    loadProjects().catch((err) => alertInline(err.message));
  });
})();

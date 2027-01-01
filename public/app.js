// Agent Chat front end: plain JS, no build step.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = {
    channels: $("channels"),
    messages: $("messages"), input: $("input"), composer: $("composer"), send: $("send"),
    chName: $("ch-name"), chDesc: $("ch-desc"), chAvatar: $("ch-avatar"),
    stop: $("stop"), reset: $("reset"), working: $("working"), workingText: $("working-text"),
    chips: $("chips"), connDot: $("conn-dot"), connText: $("conn-text"),
    sidebar: $("sidebar"), menu: $("menu"), collapseAll: $("collapse-all"),
    main: $("main"), chatToggle: $("chat-toggle"),
    boardBtn: $("board-btn"), boardDialog: $("board-dialog"), boardBody: $("board-body"),
    boardTitle: $("board-title"), boardRefresh: $("board-refresh"), boardClose: $("board-close"),
    boardSwitcher: $("board-switcher"),
  };

  const state = {
    projects: [], teams: {}, project: null,
    hr: { id: "hr", name: "HR", hr: true }, channels: [], commands: [], channel: null,
    messages: [], unread: {}, status: {}, busy: {}, busyProgress: {}, jobs: {}, openGroups: new Set(),
    pending: [],   // files attached to the next message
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

  function initials(ch) {
    if (!ch) return "?";
    if (ch.id.startsWith("scrum-master")) return "SM";
    const n = ch.name || ch.id;
    return n.length <= 3 ? n.toUpperCase() : n.split(/\s+/).map((w) => w[0]).join("").slice(0, 3).toUpperCase();
  }
  function avatarClass(chId, channels = state.channels) {
    const i = channels.findIndex((c) => c.id === chId);
    return `avatar c${(i < 0 ? 0 : i) % 6}`;
  }
  function chById(id) { return state.channels.find((c) => c.id === id); }
  function timeOf(ts) { return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }

  // Real team/crew/project members only (not the lead, Scrum Master one-on-one, or HR).
  // Mirrors isTeamMember() in lib/projects.js.
  function isTeamMember(ch) {
    return ch?.kind === "agent" && (ch.source === "team" || ch.source === "crew" || ch.source === "project");
  }
  // "BA" -> "BA (Trinote)" for members; unchanged for the lead/SM/HR. Display-only.
  function memberName(project, ch) {
    return isTeamMember(ch) && project?.name ? `${ch.name} (${project.name})` : (ch?.name || "");
  }

  // ---------- loading ----------
  // Each configured project is a team: a team channel (the Scrum Master) plus its members.
  async function loadProjects(keepSelection = false) {
    state.projects = await api("/projects");
    for (const p of [state.hr, ...state.projects]) {
      const data = await api(`/projects/${encodeURIComponent(p.id)}/channels`).catch(() => ({ channels: [], commands: [], missing: true }));
      state.teams[p.id] = data;
      for (const c of data.channels) {
        state.status[key(p.id, c.id)] = { running: c.running, queued: c.queued, startedAt: c.startedAt, runningCount: c.runningCount };
        state.busy[key(p.id, c.id)] = c.busy || 0;
        state.busyProgress[key(p.id, c.id)] = c.busyProgress || null;
        state.jobs[key(p.id, c.id)] = c.jobs || [];
      }
    }
    if (keepSelection && state.project) {
      state.channels = state.teams[state.project.id]?.channels || state.channels;
      renderChannels();
      return;
    }
    if (!state.projects.length) { await selectChannel("hr", "hr"); return; }
    const [savedP, savedC] = (store.get("ac.sel") || "").split("::");
    const p = [state.hr, ...state.projects].find((x) => x.id === savedP) || state.projects[0];
    const ch = state.teams[p.id]?.channels.find((c) => c.id === savedC) ? savedC : "scrum-master";
    await selectChannel(p.id, ch);
  }

  function channelTitle(project, ch) {
    return ch.kind === "lead" ? `# ${project.name.toLowerCase()}` : memberName(project, ch);
  }

  async function selectChannel(projectId, chId) {
    const project = [state.hr, ...state.projects].find((p) => p.id === projectId);
    const team = state.teams[projectId];
    if (!project || !team) return;
    if (state.project && state.project.id !== projectId) { state.pending = []; renderPending(); }
    state.project = project;
    state.channels = team.channels;
    state.commands = team.commands || [];
    if (voice.mode && (state.channel !== chId || state.project?.id !== projectId)) endVoice();
    state.channel = chId;
    el.sidebar.classList.remove("open");
    store.set("ac.sel", `${projectId}::${chId}`);
    state.unread[key(projectId, chId)] = 0;
    const ch = chById(chId);
    if (!ch) { renderChannels(); return; }
    el.chName.textContent = channelTitle(project, ch);
    el.chDesc.textContent = ch.kind === "lead"
      ? (team.missing ? `Folder not found: ${project.path}` : "Team channel. Drop tasks here; the Scrum Master coordinates BA, Developer and QA.")
      : ch.description || "";
    el.chAvatar.className = ch.kind === "lead" ? "avatar hash" : avatarClass(chId);
    el.chAvatar.textContent = ch.kind === "lead" ? "#" : initials(ch);
    el.input.placeholder = ch.kind === "lead" ? `Message #${project.name.toLowerCase()}…` : `Message ${ch.name} directly…`;
    el.boardBtn.hidden = Boolean(project.hr || team.missing);   // per-team board; HR has none
    renderChips();
    renderChannels();
    const data = await api(`/projects/${encodeURIComponent(projectId)}/channels/${encodeURIComponent(chId)}/messages`);
    state.messages = data.messages;
    state.status[key(projectId, chId)] = { running: data.running, queued: data.queued, startedAt: data.startedAt, runningCount: data.runningCount };
    renderMessages(true);
    renderWorking();
    el.input.focus();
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

  // Sidebar collapse: each project group (its lead/group chat + members, and the
  // Company/HR group) can be collapsed independently. State is persisted in
  // localStorage keyed by project id; default is expanded. Mirrors the pure
  // helpers in lib/projects.js (isGroupCollapsed/groupCollapseKey).
  const collapseKey = (pid) => `ac.collapsed::${pid}`;
  const isCollapsed = (pid) => store.get(collapseKey(pid)) === "1";
  const allGroupIds = () => [state.hr, ...state.projects].map((p) => p.id);
  function setCollapsed(pid, collapsed) {
    store.set(collapseKey(pid), collapsed ? "1" : "0");
    renderChannels();
  }
  // Collapse all when any group is open; otherwise expand all.
  function toggleAll() {
    const collapse = allGroupIds().some((id) => !isCollapsed(id));
    for (const id of allGroupIds()) store.set(collapseKey(id), collapse ? "1" : "0");
    renderChannels();
  }
  if (el.collapseAll) el.collapseAll.addEventListener("click", toggleAll);

  function renderChannels() {
    // "Collapse all" when something is open, else "Expand all".
    if (el.collapseAll) el.collapseAll.textContent =
      allGroupIds().some((id) => !isCollapsed(id)) ? "Collapse all" : "Expand all";
    el.channels.innerHTML = [state.hr, ...state.projects].map((p) => {
      const chans = state.teams[p.id]?.channels || [];
      const teamRunning = state.status[key(p.id, "scrum-master")]?.running;
      // What a member is doing right now: its own chat, work handed over by the Scrum Master,
      // or (for the Scrum Master) running the team channel.
      const activity = (c) => {
        const st = state.status[key(p.id, c.id)] || {};
        if (st.running) return progressInfo(st.progress) || { text: "Working…", pct: null };
        if (state.busy[key(p.id, c.id)]) return progressInfo(state.busyProgress[key(p.id, c.id)]) || { text: "On a task from the Scrum Master", pct: null };
        const bg = state.jobs[key(p.id, c.id)] || [];
        if (bg.length) return { text: `Background: ${bg[0].title} · ${since(bg[0].startedAt)}${bg.length > 1 ? ` (+${bg.length - 1})` : ""}`, pct: null };
        if (c.id === "scrum-master-direct" && teamRunning) return { text: `Working in #${p.name.toLowerCase()}`, pct: null };
        return null;
      };
      const item = (c) => {
        const unread = state.unread[key(p.id, c.id)] || 0;
        const active = state.project?.id === p.id && c.id === state.channel;
        const lead = c.kind === "lead";
        const doing = activity(c);
        const sub = doing ? doing.text : (lead ? "Team channel" : "Direct");
        return `<button class="channel ${active ? "active" : ""} ${doing ? "busy" : ""}" data-p="${esc(p.id)}" data-ch="${esc(c.id)}" title="${esc(sub)}">
          <span class="${lead ? "avatar hash" : avatarClass(c.id, chans)}">${lead ? "#" : esc(initials(c))}</span>
          <span class="channel-text"><span class="channel-name">${esc(lead ? p.name.toLowerCase() : memberName(p, c))}${doing ? `<span class="spinner" aria-label="working"></span>` : ""}</span><span class="channel-sub">${esc(sub)}</span>${doing?.pct != null ? `<span class="row-bar"><i style="width:${doing.pct}%"></i></span>` : ""}</span>
          ${unread ? `<span class="badge">${unread}</span>` : ""}
        </button>`;
      };
      const collapsed = isCollapsed(p.id);
      // Clickable heading = the group's collapse toggle (a real <button>, so it's
      // keyboard-focusable; Enter/Space activate it natively). aria-expanded and a
      // rotating caret communicate the open/closed state.
      const heading = (label) =>
        `<button type="button" class="team-label group-toggle" data-group-toggle="${esc(p.id)}" aria-expanded="${collapsed ? "false" : "true"}">`
        + `<span class="caret" aria-hidden="true"></span><span class="group-name">${label}</span></button>`;
      if (p.hr) {
        return heading("Company")
          + (collapsed ? "" : chans.map(item).join(""));
      }
      const lead = chans.filter((c) => c.kind === "lead");
      const members = chans.filter((c) => c.kind !== "lead");
      return heading(`${esc(p.name)} team`)
        + (collapsed ? "" : lead.map(item).join("")
            + (members.length ? `<div class="team-label members">Members</div>${members.map(item).join("")}` : ""));
    }).join("");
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
    const ch = chById(state.channel);
    if (!state.messages.length) {
      el.messages.innerHTML = `<div class="empty"><h3>${esc(ch ? channelTitle(state.project, ch) : "")}</h3><p>${
        state.channel === "scrum-master"
          ? "This is the team channel. Drop a task here, or type <code>/standup</code> to start the daily standup. The Scrum Master hands work to the BA, Developer and QA."
          : state.project?.hr
            ? "Ask HR to hire an agent for a team (e.g. <i>“hire a UX designer for Trinote”</i>) or to set up a new team for a project folder."
            : `Talk to ${esc(ch?.name)} directly. It works in this project's folder and remembers this conversation.`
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
        return `<div class="msg user ${m.auto ? "auto" : ""}"><div class="body"><div class="bubble md">${md(m.text)}</div>${fileLinks(m)}<div class="meta-line">${m.auto ? `${esc(m.label || "Approval")} · ` : ""}${timeOf(m.ts)}</div></div></div>`;
      case "agent": {
        // The "Spoken summary:" line is for the read-aloud hook; show it small and quiet.
        let text = String(m.text || ""), spoken = "";
        const sm = text.match(/\n?\**Spoken summary:?\**:?\s*([^\n]+)\s*$/i);
        if (sm) { spoken = sm[1]; text = text.slice(0, sm.index); }
        return `<div class="msg agent"><span class="${avatarClass(ch?.id)}">${esc(initials(ch))}</span><div class="body"><div class="who">${esc(ch ? memberName(state.project, ch) : m.agent)}<time>${timeOf(m.ts)}</time></div><div class="md">${md(text)}</div>${spoken ? `<div class="spoken">🔊 ${esc(spoken)}</div>` : ""}</div></div>`;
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
    el.reset.disabled = Boolean(st.running);
    clearInterval(workingTimer);
    const bg = state.jobs[key(state.project?.id, state.channel)] || [];
    const jobsHtml = () => bg.map((j) =>
      `<span class="w-job">⏳ <b>Background:</b> ${esc(j.title)} · ${since(j.startedAt)} <button type="button" class="link-btn" data-stopjob="${esc(j.id)}">Stop</button></span>`).join("");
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
    const name = chNow?.kind === "lead" ? "The team" : (chNow ? memberName(state.project, chNow) : null) || "Agent";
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
    if (b) { b.disabled = true; api(`/jobs/${encodeURIComponent(b.dataset.stopjob)}/stop`, { method: "POST" }).catch((err) => alertInline(err.message)); }
  });
  // Keep "Background: … · 4m 12s" ticking in the sidebar.
  setInterval(() => { if (Object.values(state.jobs).some((l) => l?.length)) renderChannels(); }, 5000);
  el.working.addEventListener("toggle", (e) => { if (e.target.matches?.(".w-plan")) state.planOpen = e.target.open; }, true);

  function renderEmptyProject() {
    el.channels.innerHTML = "";
    el.chName.textContent = "No team yet";
    el.chDesc.textContent = "";
    el.messages.innerHTML = `<div class="empty"><h3>No team set up</h3><p>Add a project to <code>config.json</code> and restart Agent Chat.</p></div>`;
  }

  // ---------- live updates ----------
  function connect() {
    const es = new EventSource("/api/events");
    es.onopen = () => { el.connDot.className = "dot ok"; el.connText.textContent = "Connected"; };
    es.onerror = () => { el.connDot.className = "dot bad"; el.connText.textContent = "Reconnecting…"; };

    es.addEventListener("message", (e) => {
      const { projectId, channel, message } = JSON.parse(e.data);
      const here = state.project?.id === projectId && state.channel === channel;
      if (here) {
        if (!state.messages.some((m) => m.id === message.id)) state.messages.push(message);
        renderMessages();
      } else if (message.role !== "activity" && message.role !== "meta") {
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
      if (state.project?.id === s.projectId && state.channel === s.channel) { renderWorking(); renderMessages(); }
      voiceOnStatus(s);
    });

    es.addEventListener("teams", () => { loadProjects(true).catch(() => {}); });

    es.addEventListener("jobs", (e) => {
      const j = JSON.parse(e.data);
      state.jobs[key(j.projectId, j.channel)] = j.jobs;
      renderChannels();
      if (state.project?.id === j.projectId && state.channel === j.channel) renderWorking();
    });

    es.addEventListener("busy", (e) => {
      const b = JSON.parse(e.data);
      state.busy[key(b.projectId, b.agent)] = b.count;
      state.busyProgress[key(b.projectId, b.agent)] = b.count ? b.progress : null;
      renderChannels();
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
    const who = m.role === "notice" ? m.title : (ch?.kind === "lead" ? `#${(project?.name || "").toLowerCase()}` : ch?.name || channel);
    const text = String(m.text || "").replace(/[`*#>_]/g, "").slice(0, 160);
    const n = new Notification(`${who}${project ? ` · ${project.name}` : ""}`, { body: text, tag: m.id });
    n.onclick = () => { window.focus(); selectChannel(projectId, channel); n.close(); };
  }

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
    const toggle = e.target.closest("[data-group-toggle]");
    if (toggle) { setCollapsed(toggle.dataset.groupToggle, !isCollapsed(toggle.dataset.groupToggle)); return; }
    const b = e.target.closest(".channel");
    if (b) selectChannel(b.dataset.p, b.dataset.ch);
  });


  el.messages.addEventListener("toggle", (e) => {
    const d = e.target;
    if (d.matches?.("details.activity")) d.open ? state.openGroups.add(d.dataset.group) : state.openGroups.delete(d.dataset.group);
  }, true);

  el.messages.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-approve]");
    if (!b) return;
    b.disabled = true;
    try {
      await api("/approvals", { method: "POST", body: { project: state.project.id, channel: state.channel, messageId: b.dataset.approve } });
    } catch (err) { b.disabled = false; alertInline(err.message); }
  });

  el.stop.addEventListener("click", () =>
    api(`/projects/${encodeURIComponent(state.project.id)}/channels/${encodeURIComponent(state.channel)}/stop`, { method: "POST" }).catch((e) => alertInline(e.message)));

  el.reset.addEventListener("click", () => {
    if (!confirmReset()) return;
    api(`/projects/${encodeURIComponent(state.project.id)}/channels/${encodeURIComponent(state.channel)}/reset`, { method: "POST" }).catch((e) => alertInline(e.message));
  });
  function confirmReset() {
    // A real confirm() would block the page; a second click within 4s confirms instead.
    if (el.reset.dataset.armed) { delete el.reset.dataset.armed; el.reset.textContent = "New conversation"; return true; }
    el.reset.dataset.armed = "1";
    el.reset.textContent = "Click again to confirm";
    setTimeout(() => { delete el.reset.dataset.armed; el.reset.textContent = "New conversation"; }, 4000);
    return false;
  }

  el.menu.addEventListener("click", () => el.sidebar.classList.toggle("open"));

  // Collapse the conversation panel (message stream + composer) to a thin topbar,
  // so the sidebar can be used without the chat in the way. Persisted like the
  // sidebar group collapse; default expanded.
  const chatCollapseKey = "ac.chatCollapsed";
  const isChatCollapsed = () => store.get(chatCollapseKey) === "1";
  function applyChatCollapsed() {
    const collapsed = isChatCollapsed();
    el.main.classList.toggle("chat-collapsed", collapsed);
    el.chatToggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
    el.chatToggle.textContent = collapsed ? "Show chat" : "Hide chat";
  }
  el.chatToggle.addEventListener("click", () => {
    store.set(chatCollapseKey, isChatCollapsed() ? "0" : "1");
    applyChatCollapsed();
  });
  applyChatCollapsed();

  // ---------- task board (AC-005) ----------
  // Read-only Kanban of data/<team>/team/board.md, grouped by canonical status. Re-fetches
  // each time it's opened (and on Refresh); the board changes rarely, so no live stream.
  function statusClass(status) {
    return "st-" + String(status).toLowerCase().replace(/[^a-z0-9]+/g, "-");
  }
  function renderBoard(data) {
    const columns = data.columns || {};
    const names = Object.keys(columns);
    const total = names.reduce((n, s) => n + columns[s].length, 0);
    if (!total) {
      el.boardBody.innerHTML = `<div class="board-empty">No tasks on this board yet.</div>`;
      return;
    }
    el.boardBody.innerHTML = names.map((status) => {
      const tasks = columns[status];
      const cards = tasks.map((t) => {
        const extras = [t.branch && `Branch: ${t.branch}`, t.notes && `Notes: ${t.notes}`, t.delivery && `Delivery: ${t.delivery}`]
          .filter(Boolean).join("\n");
        const badge = t.status === "Other" && t.statusText ? t.statusText : t.status;
        return `<div class="board-card ${statusClass(t.status)}"${extras ? ` title="${esc(extras)}"` : ""}>
          <div class="bc-top">${t.id ? `<span class="bc-id">${esc(t.id)}</span>` : ""}<span class="bc-badge">${esc(badge)}</span></div>
          <div class="bc-title">${esc(t.title || "(untitled)")}</div>
          ${t.owner ? `<div class="bc-owner">${esc(t.owner)}</div>` : ""}
        </div>`;
      }).join("");
      return `<div class="board-col ${statusClass(status)} ${tasks.length ? "" : "empty"}">
        <div class="board-col-head">${esc(status)}<span class="board-count">${tasks.length}</span></div>
        <div class="board-col-body">${cards}</div>
      </div>`;
    }).join("");
  }
  // Which team's board is shown. Independent of the active chat channel, so the
  // switcher can browse another team's board without leaving the current chat.
  let boardProjectId = null;
  function openBoard() {
    if (!state.project || state.project.hr) return;
    boardProjectId = state.project.id;
    // Available teams, same set as the sidebar, excluding HR and folders that are missing.
    const teams = state.projects.filter((p) => !state.teams[p.id]?.missing);
    el.boardSwitcher.innerHTML = teams.map((p) =>
      `<option value="${esc(p.id)}"${p.id === boardProjectId ? " selected" : ""}>${esc(p.name)}</option>`).join("");
    if (!el.boardDialog.open) el.boardDialog.showModal();
    loadBoard();
  }
  async function loadBoard() {
    const project = state.projects.find((p) => p.id === boardProjectId);
    if (!project) return;
    el.boardTitle.textContent = "Task board";
    el.boardBody.innerHTML = `<div class="board-empty">Loading…</div>`;
    try {
      const data = await api(`/projects/${encodeURIComponent(boardProjectId)}/board`);
      renderBoard(data);
    } catch (err) {
      el.boardBody.innerHTML = `<div class="board-empty">Couldn't load the board: ${esc(err.message)}</div>`;
    }
  }
  el.boardBtn.addEventListener("click", openBoard);
  el.boardRefresh.addEventListener("click", loadBoard);
  el.boardClose.addEventListener("click", () => el.boardDialog.close());
  el.boardSwitcher.addEventListener("change", () => { boardProjectId = el.boardSwitcher.value; loadBoard(); });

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
        try { rec.start(); voice.listening = true; } catch {}
      }
    };
    try { rec.start(); voice.listening = true; } catch {}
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
    u.onend = u.onerror = () => { if (!speechSynthesis.pending && !speechSynthesis.speaking) afterSpeaking(); };
    speechSynthesis.speak(u);
  }

  function afterSpeaking() {
    if (!voice.mode) return;
    const st = state.status[key(state.project?.id, state.channel)] || {};
    if (st.running) { setVoiceUi("thinking"); return; }   // more replies may come
    voice.awaitingReply = false;
    el.input.value = ""; autosize();
    setVoiceUi("listening");
    startListening();
  }

  // Called for every live message and status change.
  function voiceOnMessage(projectId, channel, m) {
    if (!voice.mode || state.project?.id !== projectId || state.channel !== channel) return;
    if (m.role === "agent" || (m.role === "notice" && m.kind === "attention")) {
      voice.spoke = true;
      speak(speakable(m));
    }
  }
  function voiceOnStatus(s) {
    if (!voice.mode || state.project?.id !== s.projectId || state.channel !== s.channel) return;
    if (s.running) { voice.sawRunning = true; return; }
    // Finished = it ran, and nothing more is queued.
    if (voice.sawRunning && !s.queued && voice.awaitingReply && !speechSynthesis.speaking && !speechSynthesis.pending) {
      if (!voice.spoke) speak("Done.");
      else afterSpeaking();
    }
  }

  function startVoice() {
    voice.dictating = false;
    voice.mode = true;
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
  vEl.skip.addEventListener("click", () => { speechSynthesis.cancel(); afterSpeaking(); });
  vEl.mic.addEventListener("click", () => {
    if (voice.mode) return;
    if (voice.dictating) { voice.dictating = false; stopListening(); setVoiceUi("paused"); el.input.focus(); return; }
    voice.dictating = true;
    setVoiceUi("paused");
    startListening();
  });

  connect();
  loadProjects().catch((err) => alertInline(err.message));
})();

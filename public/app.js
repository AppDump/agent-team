// Agent Chat front end: plain JS, no build step.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = {
    project: $("project"), projectMeta: $("project-meta"), channels: $("channels"),
    messages: $("messages"), input: $("input"), composer: $("composer"), send: $("send"),
    chName: $("ch-name"), chDesc: $("ch-desc"), chAvatar: $("ch-avatar"),
    stop: $("stop"), reset: $("reset"), working: $("working"), workingText: $("working-text"),
    chips: $("chips"), connDot: $("conn-dot"), connText: $("conn-text"),
    sidebar: $("sidebar"), menu: $("menu"),
    dialog: $("project-dialog"), projectForm: $("project-form"), projectError: $("project-error"),
  };

  const state = {
    projects: [], project: null, channels: [], commands: [], channel: null,
    messages: [], unread: {}, status: {}, openGroups: new Set(),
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
    if (ch.id === "scrum-master") return "SM";
    const n = ch.name || ch.id;
    return n.length <= 3 ? n.toUpperCase() : n.split(/\s+/).map((w) => w[0]).join("").slice(0, 3).toUpperCase();
  }
  function avatarClass(chId) {
    const i = state.channels.findIndex((c) => c.id === chId);
    return `avatar c${(i < 0 ? 0 : i) % 6}`;
  }
  function chById(id) { return state.channels.find((c) => c.id === id); }
  function timeOf(ts) { return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }

  // ---------- loading ----------
  async function loadProjects() {
    state.projects = await api("/projects");
    el.project.innerHTML = state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")
      || `<option value="">No projects yet</option>`;
    const saved = store.get("ac.project");
    const pick = state.projects.find((p) => p.id === saved) || state.projects[0];
    if (pick) { el.project.value = pick.id; await selectProject(pick.id); }
    else renderEmptyProject();
  }

  async function selectProject(id) {
    state.project = state.projects.find((p) => p.id === id) || null;
    if (!state.project) return;
    store.set("ac.project", id);
    const data = await api(`/projects/${encodeURIComponent(id)}/channels`);
    state.channels = data.channels;
    state.commands = data.commands || [];
    for (const c of state.channels) state.status[key(id, c.id)] = { running: c.running, queued: c.queued, startedAt: c.startedAt };
    el.projectMeta.innerHTML = data.missing
      ? `<span class="warn">Folder not found: ${esc(state.project.path)}</span>`
      : `${esc(state.project.path)}<br>Permissions: ${esc(state.project.permissionMode)}`;
    const savedCh = store.get(`ac.channel.${id}`);
    await selectChannel((chById(savedCh) || state.channels[0])?.id);
  }

  async function selectChannel(chId) {
    state.channel = chId || null;
    el.sidebar.classList.remove("open");
    if (!chId) { renderChannels(); el.messages.innerHTML = ""; return; }
    store.set(`ac.channel.${state.project.id}`, chId);
    state.unread[key(state.project.id, chId)] = 0;
    const ch = chById(chId);
    el.chName.textContent = ch.name;
    el.chDesc.textContent = ch.description || "";
    el.chAvatar.className = avatarClass(chId);
    el.chAvatar.textContent = initials(ch);
    el.input.placeholder = ch.id === "scrum-master" ? "Drop a task or talk to the team…" : `Message ${ch.name} directly…`;
    renderChips();
    renderChannels();
    const data = await api(`/projects/${encodeURIComponent(state.project.id)}/channels/${encodeURIComponent(chId)}/messages`);
    state.messages = data.messages;
    state.status[key(state.project.id, chId)] = { running: data.running, queued: data.queued, startedAt: data.startedAt };
    renderMessages(true);
    renderWorking();
    el.input.focus();
  }

  // ---------- rendering ----------
  function renderChannels() {
    el.channels.innerHTML = state.channels.map((c) => {
      const st = state.status[key(state.project.id, c.id)] || {};
      const unread = state.unread[key(state.project.id, c.id)] || 0;
      const sub = st.running ? (st.queued ? `Working · ${st.queued} queued` : "Working…") : (c.kind === "lead" ? "Team lead" : "Agent");
      return `<button class="channel ${c.id === state.channel ? "active" : ""}" data-ch="${esc(c.id)}">
        <span class="${avatarClass(c.id)}">${esc(initials(c))}</span>
        <span class="channel-text"><span class="channel-name">${esc(c.name)}</span><span class="channel-sub">${esc(sub)}</span></span>
        ${st.running ? `<span class="spinner" aria-label="working"></span>` : unread ? `<span class="badge">${unread}</span>` : ""}
      </button>`;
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
      el.messages.innerHTML = `<div class="empty"><h3>${esc(ch?.name || "")}</h3><p>${
        state.channel === "scrum-master"
          ? "Drop a task here, or type <code>/standup</code> to start the daily standup. The Scrum Master hands work to the BA, Developer and QA."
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
        return `<div class="msg user ${m.auto ? "auto" : ""}"><div class="body"><div class="bubble md">${md(m.text)}</div><div class="meta-line">${m.auto ? "Approval · " : ""}${timeOf(m.ts)}</div></div></div>`;
      case "agent": {
        // The "Spoken summary:" line is for the read-aloud hook; show it small and quiet.
        let text = String(m.text || ""), spoken = "";
        const sm = text.match(/\n?\**Spoken summary:?\**:?\s*([^\n]+)\s*$/i);
        if (sm) { spoken = sm[1]; text = text.slice(0, sm.index); }
        return `<div class="msg agent"><span class="${avatarClass(ch?.id)}">${esc(initials(ch))}</span><div class="body"><div class="who">${esc(ch?.name || m.agent)}<time>${timeOf(m.ts)}</time></div><div class="md">${md(text)}</div>${spoken ? `<div class="spoken">🔊 ${esc(spoken)}</div>` : ""}</div></div>`;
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
    if (!st.running) { el.working.hidden = true; return; }
    el.working.hidden = false;
    const tick = () => {
      const secs = st.startedAt ? Math.floor((Date.now() - st.startedAt) / 1000) : 0;
      const t = secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`;
      el.workingText.textContent = `${chById(state.channel)?.name || "Agent"} is working · ${t}${st.queued ? ` · ${st.queued} queued` : ""}`;
    };
    tick();
    workingTimer = setInterval(tick, 1000);
  }

  function renderEmptyProject() {
    el.channels.innerHTML = "";
    el.chName.textContent = "No project yet";
    el.chDesc.textContent = "";
    el.messages.innerHTML = `<div class="empty"><h3>Add your first project</h3><p>Click <b>+</b> next to Project and point it at a folder with a <code>.claude</code> setup.</p></div>`;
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
        if (state.project?.id === projectId) renderChannels();
      }
      maybeNotify(projectId, channel, message, here);
    });

    es.addEventListener("status", (e) => {
      const s = JSON.parse(e.data);
      state.status[key(s.projectId, s.channel)] = s;
      if (state.project?.id === s.projectId) {
        renderChannels();
        if (state.channel === s.channel) { renderWorking(); renderMessages(); }
      }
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
    const who = m.role === "notice" ? m.title : `${chById(channel)?.name || channel}`;
    const text = String(m.text || "").replace(/[`*#>_]/g, "").slice(0, 160);
    const n = new Notification(`${who}${project ? ` · ${project.name}` : ""}`, { body: text, tag: m.id });
    n.onclick = () => { window.focus(); if (state.project?.id === projectId) selectChannel(channel); n.close(); };
  }

  // ---------- actions ----------
  async function sendMessage(text) {
    text = text.trim();
    if (!text || !state.project || !state.channel) return;
    if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
    el.input.value = "";
    autosize();
    try {
      await api(`/projects/${encodeURIComponent(state.project.id)}/channels/${encodeURIComponent(state.channel)}/messages`, { method: "POST", body: { text } });
    } catch (err) {
      alertInline(err.message);
      el.input.value = text;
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
    if (b) selectChannel(b.dataset.ch);
  });

  el.project.addEventListener("change", () => selectProject(el.project.value));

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

  $("add-project").addEventListener("click", () => { el.projectError.textContent = ""; el.projectForm.reset(); el.dialog.showModal(); });
  el.projectForm.addEventListener("submit", async (e) => {
    if (e.submitter?.value !== "ok") return;
    e.preventDefault();
    const f = new FormData(el.projectForm);
    try {
      const p = await api("/projects", { method: "POST", body: { name: f.get("name"), path: f.get("path") } });
      el.dialog.close();
      store.set("ac.project", p.id);
      await loadProjects();
    } catch (err) { el.projectError.textContent = err.message; }
  });

  connect();
  loadProjects().catch((err) => alertInline(err.message));
})();

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

const app = new App({ name: "DSH Dashboard", version: "1.0.0" }, {});

const state = {
  daemonRunning: true,
  sessions: [],
  selectedSessionId: null,
  focusedSessionId: null,
  activeTab: "overview",
  includeGit: false,
  confirmCloseSessionId: null,
  actionBusy: false,
  pollInFlight: false,
  pollTimer: null,
  lastUpdatedAt: null,
  lastError: null,
};

const els = {
  headerBadges: document.getElementById("header-badges"),
  liveIndicator: document.getElementById("live-indicator"),
  liveLabel: document.getElementById("live-label"),
  refreshBtn: document.getElementById("refresh-btn"),
  rosterList: document.getElementById("roster-list"),
  inspectorEmpty: document.getElementById("inspector-empty"),
  inspectorContent: document.getElementById("inspector-content"),
  inspectorHeader: document.getElementById("inspector-header"),
  actionBar: document.getElementById("action-bar"),
  actionFeedback: document.getElementById("action-feedback"),
  detailTabs: document.getElementById("detail-tabs"),
  tabPanels: document.getElementById("tab-panels"),
  countTools: document.getElementById("count-tools"),
  countTurns: document.getElementById("count-turns"),
  countStderr: document.getElementById("count-stderr"),
  panelOverview: document.getElementById("panel-overview"),
  panelOutput: document.getElementById("panel-output"),
  panelThoughts: document.getElementById("panel-thoughts"),
  panelTurns: document.getElementById("panel-turns"),
  panelStderr: document.getElementById("panel-stderr"),
  followupForm: document.getElementById("followup-form"),
  followupInput: document.getElementById("followup-input"),
  followupSend: document.getElementById("followup-send"),
  composerHint: document.getElementById("composer-hint"),
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function formatTokens(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "0";
  if (num >= 1_000_000) {
    const v = num / 1_000_000;
    return `${v >= 10 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (num >= 1_000) {
    const v = num / 1_000;
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(num));
}

function formatDuration(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return "";
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ago`;
}

function shortenPath(fullPath) {
  if (!fullPath) return "";
  const parts = fullPath.split("/").filter(Boolean);
  if (parts.length <= 3) return fullPath;
  return `…/${parts.slice(-3).join("/")}`;
}

function formatEventDuration(evt) {
  if (!evt.startedAt) return "";
  const start = Date.parse(evt.startedAt);
  const end = evt.finishedAt ? Date.parse(evt.finishedAt) : null;
  if (!Number.isFinite(start)) return "";
  if (end && Number.isFinite(end)) {
    return formatDuration(Math.max(0, (end - start) / 1000));
  }
  return "";
}

function buildContextMeter(usage) {
  const wrap = el("div", "meter-wrap");
  if (
    !usage ||
    !Number.isFinite(Number(usage.used)) ||
    !Number.isFinite(Number(usage.size)) ||
    Number(usage.size) <= 0
  ) {
    wrap.appendChild(el("div", "meter-empty", "Context usage awaiting update"));
    return wrap;
  }

  const used = Number(usage.used);
  const size = Number(usage.size);
  const pct = Number.isFinite(Number(usage.percent))
    ? Number(usage.percent)
    : Number(((used / size) * 100).toFixed(1));
  const clamped = Math.max(0, Math.min(100, pct));

  const row = el("div", "meter-row");
  row.appendChild(el("span", "", `${formatTokens(used)} / ${formatTokens(size)}`));
  row.appendChild(el("span", "", `${pct.toFixed(1)}%`));

  const track = el("div", "meter-track");
  const fill = el("div", "meter-fill");
  if (pct > 85) fill.classList.add("danger");
  else if (pct >= 65) fill.classList.add("warn");
  fill.style.width = `${clamped}%`;
  track.appendChild(fill);

  wrap.appendChild(row);
  wrap.appendChild(track);
  return wrap;
}

function showFeedback(message, isError = false) {
  if (!message) {
    els.actionFeedback.classList.add("hidden");
    els.actionFeedback.textContent = "";
    els.actionFeedback.classList.remove("error");
    return;
  }
  els.actionFeedback.textContent = message;
  els.actionFeedback.classList.remove("hidden");
  els.actionFeedback.classList.toggle("error", isError);
}

function normalizeStatePayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const daemonRunning = payload.daemon_running !== false;
  let sessions = [];
  if (Array.isArray(payload.sessions)) {
    sessions = payload.sessions;
  } else if (payload.session && payload.session.session_id) {
    sessions = [payload.session];
  } else if (payload.session_id) {
    sessions = [payload];
  }
  return {
    daemonRunning,
    sessions,
    focusedSessionId:
      typeof payload.focused_session_id === "string" && payload.focused_session_id
        ? payload.focused_session_id
        : null,
    updatedAt: payload.updated_at || new Date().toISOString(),
  };
}

function applyIncomingPayload(payload, options = {}) {
  const normalized = normalizeStatePayload(payload);
  if (!normalized) return;

  state.daemonRunning = normalized.daemonRunning;
  state.sessions = normalized.sessions;
  state.lastUpdatedAt = normalized.updatedAt;
  state.lastError = null;

  if (normalized.focusedSessionId) {
    state.focusedSessionId = normalized.focusedSessionId;
  }

  const ids = new Set(state.sessions.map((s) => s.session_id));
  if (options.preferFocused && state.focusedSessionId && ids.has(state.focusedSessionId)) {
    state.selectedSessionId = state.focusedSessionId;
  } else if (!state.selectedSessionId || !ids.has(state.selectedSessionId)) {
    if (state.focusedSessionId && ids.has(state.focusedSessionId)) {
      state.selectedSessionId = state.focusedSessionId;
    } else {
      state.selectedSessionId = state.sessions[0]?.session_id || null;
    }
  }

  if (state.confirmCloseSessionId && !ids.has(state.confirmCloseSessionId)) {
    state.confirmCloseSessionId = null;
  }

  render();
}

function getSelectedSession() {
  if (!state.selectedSessionId) return null;
  return state.sessions.find((s) => s.session_id === state.selectedSessionId) || null;
}

function renderHeader() {
  clearNode(els.headerBadges);
  const total = state.sessions.length;
  const running = state.sessions.filter((s) => s.state === "running").length;

  els.headerBadges.appendChild(
    el("span", "badge", `${total} ${total === 1 ? "session" : "sessions"}`)
  );
  if (running > 0) {
    els.headerBadges.appendChild(el("span", "badge badge-running", `${running} running`));
  }

  els.liveIndicator.classList.remove("running", "offline", "paused", "error");
  if (state.lastError) {
    els.liveIndicator.classList.add("error");
    els.liveLabel.textContent = "Error";
  } else if (document.hidden) {
    els.liveIndicator.classList.add("paused");
    els.liveLabel.textContent = "Paused";
  } else if (!state.daemonRunning) {
    els.liveIndicator.classList.add("offline");
    els.liveLabel.textContent = "Offline";
  } else if (running > 0) {
    els.liveIndicator.classList.add("running");
    els.liveLabel.textContent = "Live · 2s";
  } else {
    els.liveLabel.textContent = "Live · 5s";
  }
}

function renderRoster() {
  clearNode(els.rosterList);
  if (state.sessions.length === 0) {
    const empty = el("div", "empty-state");
    empty.appendChild(
      el("div", "empty-title", state.daemonRunning ? "No active sessions" : "Daemon offline")
    );
    empty.appendChild(
      el(
        "div",
        "empty-text",
        state.daemonRunning
          ? "Start a persistent DSH session with dsh_session_create or dsh-ctl create."
          : "No DSH daemon socket is running yet. Sessions appear automatically once started."
      )
    );
    els.rosterList.appendChild(empty);
    return;
  }

  for (const session of state.sessions) {
    const card = el("button", "session-card");
    card.type = "button";
    if (session.session_id === state.selectedSessionId) {
      card.classList.add("selected");
    }
    card.addEventListener("click", () => {
      state.selectedSessionId = session.session_id;
      state.confirmCloseSessionId = null;
      showFeedback("");
      render();
    });

    const top = el("div", "card-top");
    const titleWrap = el("div", "card-title-wrap");
    titleWrap.appendChild(el("span", `status-dot ${session.state || "idle"}`));
    titleWrap.appendChild(el("span", "card-title", session.label || session.session_id));
    top.appendChild(titleWrap);

    const timeLabel =
      session.state === "running" && session.current_turn?.elapsed_seconds !== undefined
        ? formatDuration(session.current_turn.elapsed_seconds)
        : formatRelativeTime(session.last_activity_at);
    if (timeLabel) {
      top.appendChild(el("span", "card-elapsed", timeLabel));
    }
    card.appendChild(top);

    const meta = el("div", "card-meta");
    if (session.label) {
      meta.appendChild(el("span", "badge badge-mono", session.session_id));
    }
    if (session.model?.model) {
      const modelText = session.reasoning_effort
        ? `${session.model.model} · ${session.reasoning_effort}`
        : session.model.model;
      meta.appendChild(el("span", "badge", modelText));
    }
    if (session.dsh_version) {
      meta.appendChild(el("span", "badge badge-mono", `v${session.dsh_version}`));
    }
    if (session.permission_mode && session.permission_mode !== "auto_allow") {
      meta.appendChild(el("span", "badge badge-warning", session.permission_mode));
    }
    if (meta.childNodes.length > 0) card.appendChild(meta);

    if (session.cwd) {
      card.appendChild(el("div", "card-cwd", shortenPath(session.cwd)));
    }

    card.appendChild(buildContextMeter(session.context_usage));
    els.rosterList.appendChild(card);
  }
}

function renderInspectorHeader(session) {
  clearNode(els.inspectorHeader);

  const titleRow = el("div", "inspector-title-row");
  const titleGroup = el("div", "inspector-title-group");
  titleGroup.appendChild(el("span", `status-dot ${session.state || "idle"}`));
  titleGroup.appendChild(el("h2", "inspector-title", session.label || session.session_id));
  titleRow.appendChild(titleGroup);

  const stateClass =
    session.state === "running"
      ? "badge badge-running"
      : session.state === "error"
        ? "badge badge-danger"
        : "badge";
  titleRow.appendChild(el("span", stateClass, session.state || "unknown"));
  els.inspectorHeader.appendChild(titleRow);

  if (session.cwd) {
    els.inspectorHeader.appendChild(el("div", "inspector-cwd", session.cwd));
  }

  const metaRow = el("div", "inspector-meta-row");
  if (session.label) {
    metaRow.appendChild(el("span", "badge badge-mono", session.session_id));
  }
  if (session.model?.model) {
    metaRow.appendChild(el("span", "badge", session.model.model));
  }
  if (session.reasoning_effort) {
    metaRow.appendChild(el("span", "badge", `effort: ${session.reasoning_effort}`));
  }
  if (session.dsh_version) {
    metaRow.appendChild(el("span", "badge badge-mono", `dsh v${session.dsh_version}`));
  }
  if (session.permission_mode) {
    metaRow.appendChild(el("span", "badge", `perm: ${session.permission_mode}`));
  }
  if (Number.isFinite(Number(session.turn_count))) {
    metaRow.appendChild(el("span", "badge", `turns: ${session.turn_count}`));
  }
  els.inspectorHeader.appendChild(metaRow);
  els.inspectorHeader.appendChild(buildContextMeter(session.context_usage));
}

function renderActionBar(session) {
  clearNode(els.actionBar);
  const isRunning = session.state === "running";

  if (isRunning) {
    const cancelBtn = el("button", "btn btn-danger btn-sm", "Cancel Turn");
    cancelBtn.type = "button";
    cancelBtn.disabled = state.actionBusy;
    cancelBtn.addEventListener("click", () => runSessionAction("dsh_cancel", session.session_id));
    els.actionBar.appendChild(cancelBtn);
  }

  const gitBtn = el("button", "btn btn-sm", state.includeGit ? "Git Status: On" : "Git Status");
  gitBtn.type = "button";
  if (state.includeGit) gitBtn.classList.add("btn-active");
  gitBtn.addEventListener("click", () => {
    state.includeGit = !state.includeGit;
    render();
    pollState(true);
  });
  els.actionBar.appendChild(gitBtn);

  if (state.confirmCloseSessionId === session.session_id) {
    const confirmBtn = el("button", "btn btn-danger-solid btn-sm", "Confirm Close");
    confirmBtn.type = "button";
    confirmBtn.disabled = state.actionBusy;
    confirmBtn.addEventListener("click", () =>
      runSessionAction("dsh_session_close", session.session_id)
    );
    const keepBtn = el("button", "btn btn-ghost btn-sm", "Keep");
    keepBtn.type = "button";
    keepBtn.addEventListener("click", () => {
      state.confirmCloseSessionId = null;
      renderActionBar(session);
    });
    els.actionBar.appendChild(confirmBtn);
    els.actionBar.appendChild(keepBtn);
  } else {
    const closeBtn = el("button", "btn btn-danger btn-sm", "Close Session");
    closeBtn.type = "button";
    closeBtn.disabled = state.actionBusy;
    closeBtn.addEventListener("click", () => {
      state.confirmCloseSessionId = session.session_id;
      renderActionBar(session);
    });
    els.actionBar.appendChild(closeBtn);
  }
}

function renderOverviewPanel(session) {
  clearNode(els.panelOverview);
  const turn = session.current_turn;

  const summary = el("div", "panel-section");
  summary.appendChild(el("div", "section-title", "Session Overview"));
  const grid = el("div", "kv-grid");

  const addKv = (label, value) => {
    if (!value) return;
    const item = el("div", "kv-item");
    item.appendChild(el("span", "kv-label", label));
    item.appendChild(el("span", "kv-value", value));
    grid.appendChild(item);
  };

  addKv("Current turn", turn ? `${turn.turn_id} · ${turn.status}` : "None yet");
  if (turn) {
    addKv("Elapsed", formatDuration(turn.elapsed_seconds));
    if (turn.stop_reason) addKv("Stop reason", turn.stop_reason);
    if (turn.error) addKv("Error", turn.error);
  }
  addKv("Last activity", formatRelativeTime(session.last_activity_at));
  addKv("Isolated home", session.isolated_home ? "Yes" : "No");
  summary.appendChild(grid);
  els.panelOverview.appendChild(summary);

  if (state.includeGit && session.git) {
    const gitSec = el("div", "panel-section");
    gitSec.appendChild(el("div", "section-title", "Git Status"));
    if (!session.git.is_git_repo) {
      gitSec.appendChild(el("div", "muted-note", "Working directory is not a Git repository."));
    } else if (!session.git.status_short && !session.git.diff_stat) {
      gitSec.appendChild(el("div", "muted-note", "Working tree clean."));
    } else {
      const parts = [];
      if (session.git.status_short) parts.push(session.git.status_short);
      if (session.git.diff_stat) parts.push(session.git.diff_stat);
      gitSec.appendChild(el("pre", "code-block compact", parts.join("\n\n")));
    }
    els.panelOverview.appendChild(gitSec);
  }

  const toolsSec = el("div", "panel-section");
  toolsSec.appendChild(el("div", "section-title", "Tool Activity"));
  const toolEvents = Array.isArray(turn?.tool_events) ? turn.tool_events : [];
  if (toolEvents.length === 0) {
    toolsSec.appendChild(el("div", "muted-note", "No tool calls recorded in the current turn."));
  } else {
    const list = el("div", "event-list");
    for (const evt of toolEvents.slice().reverse()) {
      const row = el("div", "event-row");
      const head = el("div", "event-head");
      const titleWrap = el("div", "event-title-wrap");
      titleWrap.appendChild(el("span", `status-dot ${evt.status || "pending"}`));
      titleWrap.appendChild(el("span", "event-title", evt.title || evt.toolCallId || evt.event));
      if (evt.kind) titleWrap.appendChild(el("span", "badge", evt.kind));
      head.appendChild(titleWrap);

      const metaParts = [];
      if (evt.status) metaParts.push(evt.status);
      const dur = formatEventDuration(evt);
      if (dur) metaParts.push(dur);
      head.appendChild(el("span", "event-meta", metaParts.join(" · ")));
      row.appendChild(head);

      if (evt.inputPreview) {
        row.appendChild(el("div", "event-preview", evt.inputPreview));
      }
      list.appendChild(row);
    }
    toolsSec.appendChild(list);
  }
  els.panelOverview.appendChild(toolsSec);

  const perms = Array.isArray(turn?.permission_decisions) ? turn.permission_decisions : [];
  if (perms.length > 0) {
    const permSec = el("div", "panel-section");
    permSec.appendChild(el("div", "section-title", "Permission Decisions"));
    const list = el("div", "event-list");
    for (const p of perms.slice().reverse()) {
      const row = el("div", "event-row");
      const head = el("div", "event-head");
      const titleWrap = el("div", "event-title-wrap");
      titleWrap.appendChild(el("span", "event-title", p.title || "permission"));
      if (p.kind) titleWrap.appendChild(el("span", "badge", p.kind));
      head.appendChild(titleWrap);
      const badgeClass = p.decision === "allowed" ? "badge badge-running" : "badge badge-warning";
      head.appendChild(el("span", badgeClass, p.decision || "unknown"));
      row.appendChild(head);
      list.appendChild(row);
    }
    permSec.appendChild(list);
    els.panelOverview.appendChild(permSec);
  }
}

function preserveScrollUpdate(container, renderFn) {
  const prevTop = container.scrollTop;
  const prevBlock = container.querySelector(".code-block");
  const prevBlockTop = prevBlock ? prevBlock.scrollTop : 0;
  const wasNearBottom = prevBlock
    ? prevBlock.scrollHeight - prevBlock.scrollTop - prevBlock.clientHeight < 28
    : false;

  renderFn();

  container.scrollTop = prevTop;
  const nextBlock = container.querySelector(".code-block");
  if (nextBlock) {
    if (wasNearBottom) {
      nextBlock.scrollTop = nextBlock.scrollHeight;
    } else {
      nextBlock.scrollTop = prevBlockTop;
    }
  }
}

function renderOutputPanel(session) {
  preserveScrollUpdate(els.panelOutput, () => {
    clearNode(els.panelOutput);
    const out = session.current_turn?.output || "";
    if (!out) {
      els.panelOutput.appendChild(
        el("div", "muted-note", "No assistant output yet for the current turn.")
      );
      return;
    }
    els.panelOutput.appendChild(el("pre", "code-block", out));
  });
}

function renderThoughtsPanel(session) {
  preserveScrollUpdate(els.panelThoughts, () => {
    clearNode(els.panelThoughts);
    const thoughts = session.current_turn?.thoughts_tail || "";
    if (!thoughts) {
      els.panelThoughts.appendChild(
        el("div", "muted-note", "No reasoning thoughts captured for the current turn.")
      );
      return;
    }
    els.panelThoughts.appendChild(el("pre", "code-block", thoughts));
  });
}

function renderTurnsPanel(session) {
  clearNode(els.panelTurns);
  const turns = Array.isArray(session.turns) ? session.turns : [];
  if (turns.length === 0) {
    els.panelTurns.appendChild(el("div", "muted-note", "No turns recorded yet."));
    return;
  }
  const list = el("div", "event-list");
  for (const t of turns.slice().reverse()) {
    const row = el("div", "event-row");
    const head = el("div", "event-head");
    const titleWrap = el("div", "event-title-wrap");
    titleWrap.appendChild(el("span", `status-dot ${t.status || "idle"}`));
    titleWrap.appendChild(el("span", "event-title", t.turn_id));
    if (t.image_count > 0) {
      titleWrap.appendChild(el("span", "badge badge-info", `${t.image_count} img`));
    }
    if (t.tool_count > 0) {
      titleWrap.appendChild(el("span", "badge", `${t.tool_count} tools`));
    }
    head.appendChild(titleWrap);

    const metaParts = [t.status || ""];
    if (t.elapsed_seconds !== undefined) metaParts.push(formatDuration(t.elapsed_seconds));
    if (t.context_usage?.percent !== undefined) {
      metaParts.push(`${Number(t.context_usage.percent).toFixed(1)}% ctx`);
    }
    head.appendChild(el("span", "event-meta", metaParts.filter(Boolean).join(" · ")));
    row.appendChild(head);

    if (t.prompt_preview) {
      row.appendChild(el("div", "event-preview", t.prompt_preview));
    }
    if (t.error) {
      row.appendChild(el("div", "event-meta", `Error: ${t.error}`));
    }
    list.appendChild(row);
  }
  els.panelTurns.appendChild(list);
}

function renderStderrPanel(session) {
  preserveScrollUpdate(els.panelStderr, () => {
    clearNode(els.panelStderr);
    const lines = Array.isArray(session.stderr_tail) ? session.stderr_tail : [];
    if (lines.length === 0) {
      els.panelStderr.appendChild(el("div", "muted-note", "No stderr lines captured."));
      return;
    }
    els.panelStderr.appendChild(el("pre", "code-block", lines.join("\n")));
  });
}

function updateActiveTabUi() {
  for (const btn of els.detailTabs.querySelectorAll(".tab")) {
    const isActive = btn.dataset.tab === state.activeTab;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
  }
  const map = {
    overview: els.panelOverview,
    output: els.panelOutput,
    thoughts: els.panelThoughts,
    turns: els.panelTurns,
    stderr: els.panelStderr,
  };
  for (const [key, panel] of Object.entries(map)) {
    panel.classList.toggle("active", key === state.activeTab);
  }
}

function render() {
  renderHeader();
  renderRoster();

  const session = getSelectedSession();
  if (!session) {
    els.inspectorContent.classList.add("hidden");
    els.inspectorEmpty.classList.remove("hidden");
    clearNode(els.inspectorEmpty);
    els.inspectorEmpty.appendChild(
      el("div", "empty-title", state.daemonRunning ? "Select a session" : "DSH daemon not running")
    );
    els.inspectorEmpty.appendChild(
      el(
        "div",
        "empty-text",
        state.daemonRunning
          ? "Active DSH ACP sessions created via dsh_session_create or dsh-ctl appear in the roster."
          : "Once a session starts, live context usage, tool activity, thoughts, and output will appear here."
      )
    );
    return;
  }

  els.inspectorEmpty.classList.add("hidden");
  els.inspectorContent.classList.remove("hidden");

  renderInspectorHeader(session);
  renderActionBar(session);

  const toolCount = Array.isArray(session.current_turn?.tool_events)
    ? session.current_turn.tool_events.length
    : 0;
  const turnCount = Array.isArray(session.turns) ? session.turns.length : 0;
  const stderrCount = Array.isArray(session.stderr_tail) ? session.stderr_tail.length : 0;
  els.countTools.textContent = toolCount ? String(toolCount) : "";
  els.countTurns.textContent = turnCount ? String(turnCount) : "";
  els.countStderr.textContent = stderrCount ? String(stderrCount) : "";

  updateActiveTabUi();

  const prevPanelsScroll = els.tabPanels.scrollTop;
  renderOverviewPanel(session);
  renderOutputPanel(session);
  renderThoughtsPanel(session);
  renderTurnsPanel(session);
  renderStderrPanel(session);
  els.tabPanels.scrollTop = prevPanelsScroll;

  const running = session.state === "running";
  els.followupSend.disabled = state.actionBusy || running;
  els.composerHint.textContent = running
    ? "Session is running — cancel or wait before sending a follow-up"
    : "Starts asynchronously (wait_seconds: 0)";
}

function scheduleNextPoll() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (document.hidden) {
    renderHeader();
    return;
  }
  const anyRunning = state.sessions.some((s) => s.state === "running");
  const delayMs = anyRunning ? 2000 : 5000;
  state.pollTimer = setTimeout(() => {
    pollState(false);
  }, delayMs);
}

async function pollState(manual = false) {
  if (state.pollInFlight) return;
  if (document.hidden && !manual) return;
  state.pollInFlight = true;
  if (manual) els.refreshBtn.disabled = true;

  try {
    const res = await app.callServerTool({
      name: "dsh_dashboard_state",
      arguments: {
        include_git: state.includeGit,
      },
    });
    if (res?.isError) {
      const text = res.content?.[0]?.text || "Failed to fetch dashboard state.";
      state.lastError = text;
      renderHeader();
    } else if (res?.structuredContent) {
      applyIncomingPayload(res.structuredContent);
    } else if (res?.content?.[0]?.text) {
      try {
        applyIncomingPayload(JSON.parse(res.content[0].text));
      } catch {
        state.lastError = "Malformed dashboard state response.";
        renderHeader();
      }
    }
  } catch (err) {
    state.lastError = err?.message || String(err);
    renderHeader();
  } finally {
    state.pollInFlight = false;
    if (manual) els.refreshBtn.disabled = false;
    scheduleNextPoll();
  }
}

async function runSessionAction(toolName, sessionId, extraArgs = {}) {
  if (state.actionBusy) return;
  state.actionBusy = true;
  showFeedback("");
  render();

  try {
    const res = await app.callServerTool({
      name: toolName,
      arguments: { session_id: sessionId, ...extraArgs },
    });
    if (res?.isError) {
      let msg = res.content?.[0]?.text || `${toolName} failed.`;
      try {
        const parsed = JSON.parse(msg);
        if (parsed?.error) msg = parsed.error;
      } catch {
        // Keep raw text.
      }
      showFeedback(msg, true);
    } else if (toolName === "dsh_cancel") {
      showFeedback("Cancellation signal sent.");
    } else if (toolName === "dsh_session_close") {
      state.confirmCloseSessionId = null;
      showFeedback(`Closed session ${sessionId}.`);
    } else if (toolName === "dsh_prompt") {
      showFeedback("Follow-up prompt started.");
    }
  } catch (err) {
    showFeedback(err?.message || String(err), true);
  } finally {
    state.actionBusy = false;
    await pollState(true);
  }
}

// UI event bindings
els.refreshBtn.addEventListener("click", () => pollState(true));

els.detailTabs.addEventListener("click", (evt) => {
  const btn = evt.target.closest(".tab");
  if (!btn || !btn.dataset.tab) return;
  state.activeTab = btn.dataset.tab;
  updateActiveTabUi();
});

els.followupForm.addEventListener("submit", async (evt) => {
  evt.preventDefault();
  const session = getSelectedSession();
  if (!session || session.state === "running") return;
  const prompt = els.followupInput.value.trim();
  if (!prompt) return;
  els.followupInput.value = "";
  await runSessionAction("dsh_prompt", session.session_id, {
    prompt,
    wait_seconds: 0,
  });
});

els.followupInput.addEventListener("keydown", (evt) => {
  if ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter") {
    evt.preventDefault();
    els.followupForm.requestSubmit();
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    renderHeader();
  } else {
    pollState(false);
  }
});

// Register MCP App handlers before connecting so no notification is missed.
app.ontoolinput = ({ arguments: args }) => {
  if (typeof args?.session_id === "string" && args.session_id.trim()) {
    state.focusedSessionId = args.session_id.trim();
  }
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applyIncomingPayload(result.structuredContent, { preferFocused: true });
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    await pollState(false);
  } catch (err) {
    state.lastError = err?.message || String(err);
    render();
  }
}

init();

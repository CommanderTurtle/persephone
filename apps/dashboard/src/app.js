"use strict";

const REFRESH_MS = 5000;
const FETCH_TIMEOUT_MS = 8000;

const BOT_STATES = { up: true, starting: true, degraded: true, stale: true, down: true, unknown: true };
const SERVICE_STATES = { online: true, degraded: true, offline: true, unknown: true };

const LIVE_LABELS = {
  up: "Live",
  starting: "Starting",
  degraded: "Degraded",
  stale: "Stale",
  down: "Offline",
  unknown: "No telemetry",
};

const SERVICE_LABELS = {
  online: "Online",
  degraded: "Degraded",
  offline: "Offline",
  unknown: "Unknown",
};

const STATUS_LABELS = {
  active: "ACTIVE",
  completed: "COMPLETED",
  failed: "FAILED",
  declined: "DECLINED",
  rate_limited: "RATE LIMITED",
  deferred: "DEFERRED",
  stopped: "STOPPED",
  lost: "LOST",
};

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const refs = {
  profileLine: document.getElementById("profile-line"),
  liveIndicator: document.getElementById("live-indicator"),
  liveText: document.getElementById("live-text"),
  lastUpdated: document.getElementById("last-updated"),
  refreshButton: document.getElementById("refresh-button"),
  errorBanner: document.getElementById("error-banner"),
  botPanel: document.getElementById("bot-panel"),
  botPill: document.getElementById("bot-pill"),
  botReason: document.getElementById("bot-reason"),
  botUptime: document.getElementById("bot-uptime"),
  botHeartbeat: document.getElementById("bot-heartbeat"),
  botConnector: document.getElementById("bot-connector"),
  botActive: document.getElementById("bot-active"),
  botTotal: document.getElementById("bot-total"),
  statBot: document.getElementById("stat-bot"),
  statBotValue: document.getElementById("stat-bot-value"),
  statBotSub: document.getElementById("stat-bot-sub"),
  statRequestsValue: document.getElementById("stat-requests-value"),
  statRequestsSub: document.getElementById("stat-requests-sub"),
  statServicesValue: document.getElementById("stat-services-value"),
  statServicesSub: document.getElementById("stat-services-sub"),
  statFilesValue: document.getElementById("stat-files-value"),
  statFilesSub: document.getElementById("stat-files-sub"),
  serversMeta: document.getElementById("servers-meta"),
  serverList: document.getElementById("server-list"),
  requestsMeta: document.getElementById("requests-meta"),
  requestsBody: document.getElementById("requests-body"),
  filesMeta: document.getElementById("files-meta"),
  filesBody: document.getElementById("files-body"),
  filesRoots: document.getElementById("files-roots"),
  ompMeta: document.getElementById("omp-meta"),
  ompOpen: document.getElementById("omp-open"),
  ompLiveCount: document.getElementById("omp-live-count"),
  ompLiveList: document.getElementById("omp-live-list"),
  ompSavedCount: document.getElementById("omp-saved-count"),
  ompSavedBody: document.getElementById("omp-saved-body"),
  ompNote: document.getElementById("omp-note"),
};

let ompSaved = {
  state: "unavailable",
  items: [],
  total: 0,
  truncated: false,
  skipped: 0,
  link: null,
};
let ompLive = {
  status: "loading",
  items: [],
  gatewayUrl: null,
  httpStatus: null,
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function textValue(value, fallback = "—") {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function formatNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value).toLocaleString() : "0";
}

function formatLocalTime(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return timeFormatter.format(date);
}

function parseDate(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatAge(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const ms = Math.max(0, value);
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds >= 10 ? seconds.toFixed(0) : seconds.toFixed(1)}s`;
  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m ${totalSeconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function formatBytes(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "—";
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let amount = value / 1024;
  let unitIndex = 0;
  while (amount >= 1024 && unitIndex < units.length - 1) {
    amount /= 1024;
    unitIndex += 1;
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unitIndex]}`;
}

function serviceState(state) {
  return typeof state === "string" && Object.hasOwn(SERVICE_STATES, state) ? state : "unknown";
}

function renderServers(services) {
  refs.serversMeta.textContent = `${services.length} monitored`;
  refs.serverList.replaceChildren();
  if (services.length === 0) {
    refs.serverList.append(element("p", "empty-state", "No services configured."));
    return;
  }

  for (const service of services) {
    const state = serviceState(service?.state);
    const row = element("article", "server-row");
    row.dataset.state = state;

    const top = element("div", "server-top");
    const identity = element("div", "server-identity");
    const dot = element("span", "state-dot");
    dot.setAttribute("aria-hidden", "true");
    identity.append(
      dot,
      element("h3", "server-name", textValue(service?.name, "Unnamed service")),
      element("span", "server-state", SERVICE_LABELS[state]),
    );

    const latency =
      typeof service?.latencyMs === "number" && Number.isFinite(service.latencyMs)
        ? `${Math.max(0, Math.round(service.latencyMs))} ms`
        : "—";
    top.append(identity, element("span", "server-latency", latency));
    row.append(
      top,
      element("p", "server-detail", textValue(service?.detail)),
      element("p", "server-target", textValue(service?.target)),
    );
    refs.serverList.append(row);
  }
}

function renderRequests(requests) {
  refs.requestsMeta.textContent = `${requests.length} shown`;
  refs.requestsBody.replaceChildren();

  if (requests.length === 0) {
    const row = element("tr", "empty-row");
    const cell = element("td", "empty-cell", "No requests recorded.");
    cell.colSpan = 6;
    row.append(cell);
    refs.requestsBody.append(row);
    return;
  }

  for (const request of requests) {
    const status = textValue(request?.status, "unknown");
    const row = document.createElement("tr");
    row.dataset.status = status;
    if (status === "active") row.dataset.active = "true";

    const summary = textValue(request?.summary);
    const summaryCell = element("td", "cell-summary", summary);
    if (summary !== "—") summaryCell.title = summary;

    const statusCell = document.createElement("td");
    const badge = element("span", "badge", STATUS_LABELS[status] || status.replace(/_/g, " ").toUpperCase());
    badge.dataset.status = status;
    statusCell.append(badge);

    const duration =
      typeof request?.durationMs === "number" && Number.isFinite(request.durationMs)
        ? formatAge(request.durationMs)
        : "—";

    row.append(
      element("td", "cell-time", formatLocalTime(request?.at)),
      element("td", "cell-label", textValue(request?.label)),
      summaryCell,
      element("td", "cell-sender", textValue(request?.sender)),
      statusCell,
      element("td", "cell-number", duration),
    );
    refs.requestsBody.append(row);
  }
}

function renderFiles(files) {
  const items = Array.isArray(files?.items) ? files.items : [];
  const total = typeof files?.total === "number" && Number.isFinite(files.total) ? files.total : 0;
  const truncated = files?.truncated === true;
  refs.filesMeta.textContent = `${items.length} of ${formatNumber(total)} files`;
  refs.filesBody.replaceChildren();

  if (items.length === 0) {
    const row = element("tr", "empty-row");
    const cell = element("td", "empty-cell", "No files found.");
    cell.colSpan = 5;
    row.append(cell);
    refs.filesBody.append(row);
  } else {
    for (const file of items) {
      const row = document.createElement("tr");
      row.append(
        element("td", "cell-name", textValue(file?.name)),
        element("td", "cell-path", textValue(file?.path)),
        element("td", "cell-sender", textValue(file?.rootLabel)),
        element("td", "cell-number", formatBytes(file?.sizeBytes)),
        element("td", "cell-time", formatLocalTime(file?.modifiedAt)),
      );
      refs.filesBody.append(row);
    }
  }

  const roots = Array.isArray(files?.roots) ? files.roots : [];
  const notes = roots.map((root) => {
    const label = textValue(root?.label, textValue(root?.id, "Root"));
    if (root?.available !== true) return `${label}: unavailable`;
    const count = typeof root?.count === "number" && Number.isFinite(root.count) ? root.count : 0;
    const suffix = root?.truncated === true ? " (truncated)" : "";
    return `${label}: ${formatNumber(count)} file${count === 1 ? "" : "s"}${suffix}`;
  });
  if (truncated) notes.push(`Scan truncated after ${formatNumber(total)} files`);
  refs.filesRoots.textContent = notes.length > 0 ? notes.join(" · ") : "No filesystem roots configured.";
}

function renderOmpMeta() {
  const savedText =
    ompSaved.state === "unavailable" || ompSaved.state === "error"
      ? "Saved store unavailable"
      : `${formatNumber(ompSaved.total)} saved`;
  let liveText = "Checking live";
  if (ompLive.status === "ok") liveText = `${formatNumber(ompLive.items.length)} live`;
  else if (ompLive.status === "not-configured") liveText = "No live gateway";
  else if (ompLive.status === "unavailable") liveText = "Live unavailable";
  refs.ompMeta.textContent = `${liveText} · ${savedText}`;
  refs.ompLiveCount.textContent = formatNumber(ompLive.items.length);
  refs.ompSavedCount.textContent = formatNumber(ompSaved.items.length);
}

function renderOmpNote() {
  const notes = [];
  if (ompSaved.state === "unavailable") notes.push("Saved session store is not mounted.");
  else if (ompSaved.state === "error") notes.push("Saved sessions could not be scanned.");
  else if (ompSaved.state === "ok" && ompSaved.items.length === 0 && ompSaved.skipped > 0) {
    notes.push("Saved sessions were present but unreadable.");
  } else if (ompSaved.state === "ok" && ompSaved.items.length > 0) {
    notes.push("Saved metadata only; transcripts stay out of the dashboard.");
  }
  if (ompSaved.truncated) notes.push("Saved scan was truncated.");
  if (ompLive.status === "not-configured") notes.push("OMP Sessions link is not configured.");
  else if (ompLive.status === "unavailable") {
    notes.push(
      ompLive.httpStatus === 403
        ? "The OMP gateway rejected this dashboard origin. Add it to http.trustedDashboardOrigins and restart the gateway."
        : `Live list unavailable at ${ompLive.gatewayUrl ?? "the configured gateway"}.`,
    );
  } else if (ompLive.status === "ok" && ompLive.items.length === 0) {
    notes.push("No live OMP sessions. Start OMP with collab.autoStart set to view or control.");
  }
  refs.ompNote.textContent = notes.filter(Boolean).join(" ") || "Live sessions come from the OMP Sessions gateway.";
}

async function copyResumeCommand(id, button) {
  const command = `omp --resume ${id}`;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
    await navigator.clipboard.writeText(command);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Copy failed";
  }
  setTimeout(() => {
    button.textContent = "Copy resume";
  }, 1500);
}

function renderOmpLive() {
  refs.ompLiveList.replaceChildren();
  if (ompLive.status === "loading" && ompLive.items.length === 0) {
    refs.ompLiveList.append(element("p", "empty-state", "Checking OMP Sessions gateway."));
  } else if (ompLive.status === "not-configured") {
    refs.ompLiveList.append(element("p", "empty-state", "OMP Sessions gateway is not configured."));
  } else if (ompLive.status === "unavailable" && ompLive.items.length === 0) {
    const suffix = Number.isFinite(ompLive.httpStatus) ? ` (HTTP ${ompLive.httpStatus})` : "";
    refs.ompLiveList.append(element("p", "empty-state", `Live gateway unavailable${suffix}.`));
  } else if (ompLive.items.length === 0) {
    refs.ompLiveList.append(element("p", "empty-state", "No live OMP sessions."));
  } else {
    for (const session of ompLive.items) {
      const card = element("article", "session-card");
      card.dataset.state = session.inputRequired ? "degraded" : "online";
      const top = element("div", "session-top");
      const title = element("h4", "session-title", textValue(session.title, "OMP session"));
      title.title = title.textContent;
      top.append(title);
      const tags = element("div", "session-tags");
      if (session.inputRequired) tags.append(element("span", "session-tag", "Input required"));
      if (session.busy === true) tags.append(element("span", "session-tag", "Working"));
      else if (session.busy === false) tags.append(element("span", "session-tag", "Idle"));
      if (session.canControl) tags.append(element("span", "session-tag", "Control"));
      else if (session.canView) tags.append(element("span", "session-tag", "View"));
      top.append(tags);
      const metaParts = [
        session.project,
        session.model,
        session.startedAt !== null ? formatLocalTime(session.startedAt) : null,
      ];
      card.append(top, element("p", "session-meta", metaParts.filter(Boolean).join(" · ") || "Live OMP session"));
      refs.ompLiveList.append(card);
    }
  }
  renderOmpMeta();
  renderOmpNote();
}

function renderOmpSessions(ompSessions) {
  const data = ompSessions && typeof ompSessions === "object" ? ompSessions : {};
  ompSaved = {
    state: typeof data.state === "string" ? data.state : "error",
    items: Array.isArray(data.items) ? data.items : [],
    total: typeof data.total === "number" && Number.isFinite(data.total) ? data.total : 0,
    truncated: data.truncated === true,
    skipped: typeof data.skipped === "number" && Number.isFinite(data.skipped) ? data.skipped : 0,
    link: typeof data.link === "string" && data.link.length > 0 ? data.link : null,
  };
  if (ompSaved.link) {
    refs.ompOpen.href = ompSaved.link;
    refs.ompOpen.hidden = false;
  } else {
    refs.ompOpen.removeAttribute("href");
    refs.ompOpen.hidden = true;
  }

  refs.ompSavedBody.replaceChildren();
  if (ompSaved.items.length === 0) {
    let message = "No saved OMP sessions.";
    if (ompSaved.state === "unavailable") message = "Session store is not mounted.";
    else if (ompSaved.state === "error") message = "Saved sessions could not be scanned.";
    else if (ompSaved.skipped > 0) message = "No readable saved sessions.";
    const row = element("tr", "empty-row");
    const cell = element("td", "empty-cell", message);
    cell.colSpan = 5;
    row.append(cell);
    refs.ompSavedBody.append(row);
  } else {
    for (const session of ompSaved.items) {
      const id = typeof session?.id === "string" ? session.id : "";
      const row = document.createElement("tr");
      const titleCell = element("td", "cell-name");
      const title = element("span", "session-title", textValue(session?.title, "Untitled session"));
      title.title = id ? `${title.textContent} (${id})` : title.textContent;
      titleCell.append(title);
      const actionCell = element("td", "cell-action");
      if (id) {
        const button = element("button", "inline-button", "Copy resume");
        button.type = "button";
        button.title = `omp --resume ${id}`;
        button.addEventListener("click", () => copyResumeCommand(id, button));
        actionCell.append(button);
      }
      row.append(
        titleCell,
        element("td", "cell-sender", textValue(session?.project, "Unknown project")),
        element("td", "cell-path", textValue(session?.model)),
        element("td", "cell-time", formatLocalTime(session?.updatedAt)),
        actionCell,
      );
      refs.ompSavedBody.append(row);
    }
  }
  renderOmpMeta();
  renderOmpNote();
}

function normalizeLiveSession(raw) {
  if (!raw || typeof raw !== "object") return null;
  const instanceId = typeof raw.instanceId === "string" ? raw.instanceId : "";
  if (!instanceId) return null;
  return {
    instanceId,
    title: textValue(raw.title, textValue(raw.cwdLabel, "OMP session")),
    project: textValue(raw.cwdLabel, ""),
    model: textValue(raw.model, ""),
    startedAt: parseDate(raw.startedAt),
    busy: typeof raw.busy === "boolean" ? raw.busy : null,
    inputRequired: raw.inputRequired === true,
    canView: raw.canView === true,
    canControl: raw.canControl === true,
  };
}

async function loadOmpLive(gatewayUrl) {
  if (!gatewayUrl) {
    ompLive = { status: "not-configured", items: [], gatewayUrl: null, httpStatus: null };
    renderOmpLive();
    return;
  }
  if (ompLive.items.length === 0) {
    ompLive = { status: "loading", items: [], gatewayUrl, httpStatus: null };
    renderOmpLive();
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(`${gatewayUrl}/api/v1/sessions`, {
      headers: { accept: "application/json" },
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    if (!response.ok) {
      ompLive = { status: "unavailable", items: [], gatewayUrl, httpStatus: response.status };
      renderOmpLive();
      return;
    }
    const payload = await response.json();
    const sessions = Array.isArray(payload?.sessions) ? payload.sessions.slice(0, 50) : [];
    ompLive = {
      status: "ok",
      items: sessions.map(normalizeLiveSession).filter(Boolean),
      gatewayUrl,
      httpStatus: 200,
    };
  } catch {
    ompLive = { status: "unavailable", items: [], gatewayUrl, httpStatus: null };
  } finally {
    clearTimeout(timeout);
  }
  renderOmpLive();
}

function renderOverview(data) {
  const bot = data?.bot ?? {};
  const config = data?.config ?? {};
  const profile = bot.profile ?? null;
  const state = typeof bot.state === "string" && Object.hasOwn(BOT_STATES, bot.state) ? bot.state : "unknown";
  const profileId = textValue(profile?.id, textValue(config.profileId, "No profile"));
  const model = textValue(profile?.model, textValue(config.model, "No model"));
  const reason = textValue(bot.reason, "No reason reported");

  const profileText = `${profileId} · ${model}`;
  refs.profileLine.textContent = profileText;
  refs.profileLine.title = profileText;
  refs.liveIndicator.dataset.state = state;
  refs.liveText.textContent = LIVE_LABELS[state];
  refs.lastUpdated.textContent = `Updated ${formatLocalTime(data?.generatedAt)}`;

  refs.botPanel.dataset.state = state;
  refs.botPill.dataset.state = state;
  refs.botPill.textContent = state.toUpperCase();
  refs.botReason.textContent = reason;
  refs.botUptime.textContent = formatAge(bot.uptimeMs);
  refs.botHeartbeat.textContent = formatAge(bot.heartbeatAgeMs);
  refs.botConnector.textContent = textValue(bot.connector);
  refs.botActive.textContent = formatNumber(bot.active);

  const totals = bot.totals ?? {};
  const totalRequests = typeof totals.received === "number" && Number.isFinite(totals.received) ? totals.received : 0;
  refs.botTotal.textContent = formatNumber(totalRequests);

  refs.statBot.dataset.state = state;
  refs.statBotValue.textContent = state.toUpperCase();
  refs.statBotSub.textContent = reason;
  refs.statRequestsValue.textContent = formatNumber(totalRequests);
  refs.statRequestsSub.textContent = `${formatNumber(bot.active)} active`;

  const services = Array.isArray(data?.services) ? data.services : [];
  const online = services.filter((service) => service?.state === "online").length;
  const degraded = services.filter((service) => service?.state === "degraded").length;
  refs.statServicesValue.textContent = `${online} online`;
  refs.statServicesSub.textContent = `${degraded} degraded · ${services.length} total`;

  const files = data?.files ?? {};
  const fileItems = Array.isArray(files.items) ? files.items : [];
  const fileTotal = typeof files.total === "number" && Number.isFinite(files.total) ? files.total : 0;
  refs.statFilesValue.textContent = formatNumber(fileTotal);
  refs.statFilesSub.textContent = `${fileItems.length} shown${files.truncated === true ? " · scan truncated" : ""}`;

  const requests = Array.isArray(data?.requests) ? data.requests : [];
  renderServers(services);
  renderRequests(requests);
  renderOmpSessions(data?.ompSessions);
  renderFiles(files);
}

function showError() {
  refs.errorBanner.textContent = "Unable to refresh the dashboard. Showing the last known state.";
  refs.errorBanner.hidden = false;
}

function clearError() {
  refs.errorBanner.hidden = true;
  refs.errorBanner.textContent = "";
}

let refreshTimer = null;
let refreshing = false;

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(loadOverview, REFRESH_MS);
}

async function loadOverview() {
  if (refreshing) return;
  refreshing = true;
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  refs.refreshButton.disabled = true;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch("/api/overview", {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!data || typeof data !== "object") throw new Error("Invalid overview payload");
    renderOverview(data);
    await loadOmpLive(data?.ompSessions?.link ?? null);
    clearError();
  } catch {
    showError();
  } finally {
    clearTimeout(timeout);
    refreshing = false;
    refs.refreshButton.disabled = false;
    scheduleRefresh();
  }
}

refs.refreshButton.addEventListener("click", () => {
  if (refreshing) return;
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  loadOverview();
});

loadOverview();

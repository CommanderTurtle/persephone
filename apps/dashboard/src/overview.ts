import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { resolveOmpSessionsLink, scanOmpSessions, type OmpSessionsSummary } from "./omp-sessions.ts";

export type TelemetryPhase = "starting" | "online" | "stopping";
export type TelemetryConnector = "connecting" | "ready" | "reconnecting" | "invalidated";
export type RequestStatus = "active" | "completed" | "failed" | "declined" | "rate_limited" | "deferred" | "stopped";
export type RequestSource = "message" | "slash" | "button" | "modal";

export interface TelemetryTotals {
  received: number;
  completed: number;
  failed: number;
  declined: number;
  rateLimited: number;
  deferred: number;
  stopped: number;
}

export interface TelemetryProfile {
  id: string;
  kind: string;
  model: string;
}

export interface TelemetryRecentRecord {
  id: string;
  at: number;
  source: RequestSource;
  label: string;
  status: RequestStatus;
  sender?: string;
  room?: string;
  summary?: string;
  durationMs?: number;
  detail?: string;
}

export interface Telemetry {
  version: 1;
  profile: TelemetryProfile;
  pid: number;
  startedAt: number;
  updatedAt: number;
  phase: TelemetryPhase;
  connector: TelemetryConnector;
  active: number;
  totals: TelemetryTotals;
  recent: TelemetryRecentRecord[];
}

export type BotState = "up" | "starting" | "degraded" | "stale" | "down" | "unknown";
export type RequestRecord = Omit<TelemetryRecentRecord, "status"> & { status: RequestStatus | "lost" };
export type ProbeState = ServiceStatus["state"];

export interface BotStatus {
  state: BotState;
  reason: string;
  profile: TelemetryProfile | null;
  heartbeatAgeMs: number | null;
  uptimeMs: number | null;
  active: number;
  totals: TelemetryTotals;
  connector: TelemetryConnector | null;
  phase: TelemetryPhase | null;
  lastSeenAt: number | null;
}

export interface OverviewConfig {
  profileId: string | null;
  kind: string | null;
  model: string | null;
  guildCount: number;
  roomCount: number;
  error?: string;
}

export interface ServiceStatus {
  id: string;
  name: string;
  state: "online" | "degraded" | "offline" | "unknown";
  latencyMs: number;
  detail: string;
  target: string;
}

export interface OverviewFile {
  rootId: string;
  rootLabel: string;
  path: string;
  name: string;
  sizeBytes: number;
  modifiedAt: number;
}

export interface OverviewFileRoot {
  id: string;
  label: string;
  available: boolean;
  count: number;
  truncated: boolean;
}

export interface OverviewFiles {
  items: OverviewFile[];
  total: number;
  truncated: boolean;
  roots: OverviewFileRoot[];
}

export interface Overview {
  generatedAt: number;
  bot: BotStatus;
  config: OverviewConfig;
  services: ServiceStatus[];
  requests: RequestRecord[];
  files: OverviewFiles;
  ompSessions: OmpSessionsSummary;
}

export interface FileRootDefinition {
  id: string;
  label: string;
  dir: string;
}

export interface ScanLimits {
  maxFiles?: number;
  maxDepth?: number;
  maxItems?: number;
}

export interface BuildOverviewOptions {
  env?: Record<string, string | undefined>;
  now?: number | (() => number);
  fetch?: typeof fetch;
  telemetryDir?: string;
  configPath?: string;
  modelsPath?: string;
  roots?: FileRootDefinition[];
  maxFiles?: number;
  maxDepth?: number;
  maxItems?: number;
  probeTimeoutMs?: number;
  ompSessionsDir?: string;
  ompSessionsUrl?: string | null;
  maxOmpSessions?: number;
}

const ZERO_TOTALS = (): TelemetryTotals => ({
  received: 0,
  completed: 0,
  failed: 0,
  declined: 0,
  rateLimited: 0,
  deferred: 0,
  stopped: 0,
});

const PHASES: Record<TelemetryPhase, true> = { starting: true, online: true, stopping: true };
const CONNECTORS: Record<TelemetryConnector, true> = {
  connecting: true,
  ready: true,
  reconnecting: true,
  invalidated: true,
};
const SOURCES: Record<RequestSource, true> = { message: true, slash: true, button: true, modal: true };
const REQUEST_STATUSES: Record<RequestStatus, true> = {
  active: true,
  completed: true,
  failed: true,
  declined: true,
  rate_limited: true,
  deferred: true,
  stopped: true,
};

const MCP_URL_KEYS = ["SEARXNG_URL", "SHELL_RUNNER_URL", "COMFY_BRIDGE_URL", "DRAW_RENDERER_URL"] as const;

type McpUrlKey = (typeof MCP_URL_KEYS)[number];
type McpEnv = Partial<Record<McpUrlKey, string>>;

const FRESH_MS = 15000;
const DOWN_MS = 60000;
const PROBE_TIMEOUT_MS = 2500;
const MAX_FILES = 5000;
const MAX_DEPTH = 6;
const MAX_ITEMS = 60;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function parseProfile(value: unknown): TelemetryProfile | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const profile = value as Record<string, unknown>;
  if (!isString(profile.id) || !isString(profile.kind) || !isString(profile.model)) return null;
  return { id: profile.id, kind: profile.kind, model: profile.model };
}

function parseTotals(value: unknown): TelemetryTotals | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const totalsValue = value as Record<string, unknown>;
  const keys: (keyof TelemetryTotals)[] = [
    "received",
    "completed",
    "failed",
    "declined",
    "rateLimited",
    "deferred",
    "stopped",
  ];
  const totals = ZERO_TOTALS();
  for (const key of keys) {
    const raw = totalsValue[key];
    if (!isNonNegativeNumber(raw)) return null;
    totals[key] = raw;
  }
  return totals;
}

function parseRecentRecord(value: unknown): TelemetryRecentRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isString(raw.id) || !isFiniteNumber(raw.at) || !isString(raw.label)) return null;
  if (typeof raw.source !== "string" || !Object.hasOwn(SOURCES, raw.source)) return null;
  if (typeof raw.status !== "string" || !Object.hasOwn(REQUEST_STATUSES, raw.status)) return null;

  const record: TelemetryRecentRecord = {
    id: raw.id,
    at: raw.at,
    source: raw.source as RequestSource,
    label: raw.label,
    status: raw.status as RequestStatus,
  };
  if (isString(raw.sender)) record.sender = raw.sender;
  if (isString(raw.room)) record.room = raw.room;
  if (isString(raw.summary)) record.summary = raw.summary;
  if (isNonNegativeNumber(raw.durationMs)) record.durationMs = raw.durationMs;
  if (isString(raw.detail)) record.detail = raw.detail;
  return record;
}

export function parseTelemetry(raw: unknown): Telemetry | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  const profile = parseProfile(value.profile);
  if (!profile) return null;
  if (!isNonNegativeNumber(value.pid) || !isFiniteNumber(value.startedAt) || !isFiniteNumber(value.updatedAt)) {
    return null;
  }
  if (typeof value.phase !== "string" || !Object.hasOwn(PHASES, value.phase)) return null;
  if (typeof value.connector !== "string" || !Object.hasOwn(CONNECTORS, value.connector)) return null;
  if (!isNonNegativeNumber(value.active)) return null;
  const totals = parseTotals(value.totals);
  if (!totals) return null;
  if (!Array.isArray(value.recent)) return null;

  const recent: TelemetryRecentRecord[] = [];
  for (const entry of value.recent) {
    const record = parseRecentRecord(entry);
    if (record) recent.push(record);
    if (recent.length === 50) break;
  }

  return {
    version: 1,
    profile,
    pid: value.pid,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    phase: value.phase as TelemetryPhase,
    connector: value.connector as TelemetryConnector,
    active: value.active,
    totals,
    recent,
  };
}

function classifyBot(telemetry: Telemetry, heartbeatAgeMs: number): { state: BotState; reason: string } {
  if (telemetry.phase === "stopping") return { state: "down", reason: "Stopped" };
  if (heartbeatAgeMs > DOWN_MS) return { state: "down", reason: "Heartbeat stale" };
  if (heartbeatAgeMs > FRESH_MS) return { state: "stale", reason: "Heartbeat delayed" };
  if (telemetry.connector === "connecting" || telemetry.phase === "starting") {
    return { state: "starting", reason: "Starting" };
  }
  if (telemetry.connector === "reconnecting") return { state: "degraded", reason: "Connector reconnecting" };
  if (telemetry.connector === "invalidated") {
    return { state: "down", reason: "Discord session invalidated" };
  }
  if (telemetry.phase === "online" && telemetry.connector === "ready") {
    return { state: "up", reason: "Online" };
  }
  return { state: "starting", reason: "Starting" };
}

export function deriveBot(telemetry: Telemetry | null, missingReason: string, now: number): BotStatus {
  if (!telemetry) {
    return {
      state: "unknown",
      reason: missingReason,
      profile: null,
      heartbeatAgeMs: null,
      uptimeMs: null,
      active: 0,
      totals: ZERO_TOTALS(),
      connector: null,
      phase: null,
      lastSeenAt: null,
    };
  }

  const heartbeatAgeMs = Math.max(0, now - telemetry.updatedAt);
  const uptime = now - telemetry.startedAt;
  const uptimeMs = uptime >= 0 ? uptime : null;
  const { state, reason } = classifyBot(telemetry, heartbeatAgeMs);

  return {
    state,
    reason,
    profile: { ...telemetry.profile },
    heartbeatAgeMs,
    uptimeMs,
    active: telemetry.active,
    totals: { ...telemetry.totals },
    connector: telemetry.connector,
    phase: telemetry.phase,
    lastSeenAt: telemetry.updatedAt,
  };
}

function resolveRequests(telemetry: Telemetry | null, botState: BotState): RequestRecord[] {
  if (!telemetry) return [];
  const activeLost = botState === "stale" || botState === "down" || botState === "unknown";
  return telemetry.recent.map((record) => {
    if (record.status === "active" && activeLost) return { ...record, status: "lost" };
    return record;
  });
}

function unquoteYaml(raw: string): string {
  let value = raw.trim();
  const commentAt = value.search(/\s+#/);
  if (commentAt >= 0) value = value.slice(0, commentAt).trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export interface ModelProvider {
  name: string;
  baseUrl: string | null;
  models: string[];
}

export function parseModelsYaml(text: string): ModelProvider[] {
  const providers: ModelProvider[] = [];
  let inProviders = false;
  let provider: ModelProvider | null = null;
  let providerIndent = -1;
  let inModels = false;
  let modelsIndent = -1;
  let itemIndent: number | null = null;
  let pendingId: string | null = null;

  const flushPending = () => {
    if (provider && pendingId) provider.models.push(pendingId);
    pendingId = null;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, "");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;

    if (indent === 0) {
      flushPending();
      inProviders = trimmed === "providers:";
      provider = null;
      providerIndent = -1;
      inModels = false;
      modelsIndent = -1;
      itemIndent = null;
      continue;
    }
    if (!inProviders) continue;

    if (!trimmed.startsWith("-") && trimmed.endsWith(":")) {
      if (!provider || indent <= providerIndent) {
        flushPending();
        const name = unquoteYaml(trimmed.slice(0, -1));
        provider = { name, baseUrl: null, models: [] };
        providers.push(provider);
        providerIndent = indent;
        inModels = false;
        modelsIndent = -1;
        itemIndent = null;
        continue;
      }
      if (trimmed === "models:") {
        flushPending();
        inModels = true;
        modelsIndent = indent;
        itemIndent = null;
        continue;
      }
      if (inModels && indent <= modelsIndent) {
        flushPending();
        inModels = false;
        itemIndent = null;
      }
      continue;
    }

    if (!provider) continue;

    if (trimmed.startsWith("baseUrl:")) {
      const value = unquoteYaml(trimmed.slice("baseUrl:".length));
      if (value) provider.baseUrl = value;
      continue;
    }

    if (trimmed.startsWith("-")) {
      if (!inModels) continue;
      if (itemIndent === null) itemIndent = indent;
      if (indent !== itemIndent) continue;
      flushPending();
      const rest = trimmed.slice(1).trim();
      if (rest.startsWith("id:")) pendingId = unquoteYaml(rest.slice("id:".length));
      continue;
    }

    if (inModels && itemIndent !== null && pendingId === null && trimmed.startsWith("id:")) {
      pendingId = unquoteYaml(trimmed.slice("id:".length));
    }
  }

  flushPending();
  return providers;
}

export function resolveModelBaseUrl(modelsText: string, model: string | null): string | null {
  if (!model) return null;
  const providers = parseModelsYaml(modelsText);
  const slash = model.indexOf("/");
  if (slash > 0) {
    const providerName = model.slice(0, slash);
    const modelId = model.slice(slash + 1);
    const match = providers.find((item) => item.name === providerName && item.models.includes(modelId));
    return match?.baseUrl ?? null;
  }
  const match = providers.find((item) => item.models.includes(model));
  return match?.baseUrl ?? null;
}

export interface ParsedConfig {
  profileId: string | null;
  kind: string | null;
  model: string | null;
  guildCount: number;
  roomCount: number;
  mcpEnv: McpEnv;
}

export function parseConfig(raw: unknown): ParsedConfig | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  if (!Array.isArray(root.profiles) || root.profiles.length === 0) return null;
  const profileValue = root.profiles[0];
  if (profileValue === null || typeof profileValue !== "object" || Array.isArray(profileValue)) return null;
  const profile = profileValue as Record<string, unknown>;

  const discordValue = profile.discord;
  const discord =
    discordValue !== null && typeof discordValue === "object" && !Array.isArray(discordValue)
      ? (discordValue as Record<string, unknown>)
      : null;
  const guilds = discord && Array.isArray(discord.guilds) ? discord.guilds : [];
  const rooms = Array.isArray(profile.rooms) ? profile.rooms : [];
  const mcpEnv: McpEnv = {};
  const mcpValue = profile.mcp;
  if (mcpValue !== null && typeof mcpValue === "object" && !Array.isArray(mcpValue)) {
    const envValue = (mcpValue as Record<string, unknown>).env;
    if (envValue !== null && typeof envValue === "object" && !Array.isArray(envValue)) {
      const env = envValue as Record<string, unknown>;
      for (const key of MCP_URL_KEYS) {
        const value = env[key];
        if (isString(value) && value.trim()) mcpEnv[key] = value;
      }
    }
  }

  return {
    profileId: isString(profile.id) ? profile.id : null,
    kind: isString(profile.kind) ? profile.kind : null,
    model: isString(profile.model) ? profile.model : null,
    guildCount: guilds.length,
    roomCount: rooms.length,
    mcpEnv,
  };
}

interface TelemetryRead {
  telemetry: Telemetry | null;
  reason: string;
}

async function readTelemetry(dir: string): Promise<TelemetryRead> {
  let text: string;
  try {
    text = await readFile(join(dir, "status.json"), "utf8");
  } catch (error) {
    const code = error instanceof Error && "code" in error && isString(error.code) ? error.code : "";
    return { telemetry: null, reason: code === "ENOENT" ? "No telemetry yet" : "Telemetry unreadable" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { telemetry: null, reason: "Telemetry unreadable" };
  }
  const telemetry = parseTelemetry(raw);
  if (!telemetry) return { telemetry: null, reason: "Telemetry unreadable" };
  return { telemetry, reason: "" };
}

interface ConfigRead {
  config: Omit<OverviewConfig, "error">;
  mcpEnv: McpEnv;
  error?: string;
}

const EMPTY_CONFIG = (): Omit<OverviewConfig, "error"> => ({
  profileId: null,
  kind: null,
  model: null,
  guildCount: 0,
  roomCount: 0,
});

async function readConfigFile(filePath: string): Promise<ConfigRead> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    return { config: EMPTY_CONFIG(), mcpEnv: {}, error: "Config unreadable" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { config: EMPTY_CONFIG(), mcpEnv: {}, error: "Config unreadable" };
  }
  const parsed = parseConfig(raw);
  if (!parsed) return { config: EMPTY_CONFIG(), mcpEnv: {}, error: "Config unreadable" };
  return {
    config: {
      profileId: parsed.profileId,
      kind: parsed.kind,
      model: parsed.model,
      guildCount: parsed.guildCount,
      roomCount: parsed.roomCount,
    },
    mcpEnv: parsed.mcpEnv,
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function safeDetail(value: unknown, maxLength = 120): string {
  if (!isString(value) || maxLength <= 0) return "";
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export interface ProbeResult {
  state: ServiceStatus["state"];
  latencyMs: number;
  detail: string;
  target: string;
}

export async function probeUrl(
  url: string,
  options: { fetch: typeof fetch; timeoutMs?: number },
): Promise<ProbeResult> {
  const target = hostOf(url);
  const started = Date.now();
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let response: Response;
    try {
      response = await options.fetch(url, {
        method: "GET",
        signal: controller.signal,
        redirect: "manual",
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      const message = error instanceof Error ? error.message : "";
      const timedOut =
        controller.signal.aborted || name === "TimeoutError" || name === "AbortError" || /timeout/i.test(message);
      return {
        state: "offline",
        latencyMs: Math.max(0, Date.now() - started),
        detail: timedOut ? "Timed out" : "Unreachable",
        target,
      };
    }

    const latencyMs = Math.max(0, Date.now() - started);
    if (response.status >= 200 && response.status < 400) {
      return { state: "online", latencyMs, detail: "OK", target };
    }
    if (response.status === 401 || response.status === 403) {
      return { state: "degraded", latencyMs, detail: "Auth required", target };
    }

    let detail = `HTTP ${response.status}`;
    try {
      let payload: unknown = null;
      if (typeof response.text === "function") {
        const body = await response.text();
        if (body) payload = JSON.parse(body);
      } else if (typeof response.json === "function") {
        payload = await response.json();
      }
      if (payload !== null && typeof payload === "object" && "detail" in payload) {
        const prefix = `${detail}: `;
        const safe = safeDetail(payload.detail, 120 - prefix.length);
        if (safe) detail = `${prefix}${safe}`;
      }
    } catch {
      // Non-JSON error bodies contribute only the status line.
    }
    return { state: "offline", latencyMs, detail, target };
  } finally {
    clearTimeout(timer);
  }
}

function joinUrl(base: string, path: string): string {
  const root = base.replace(/\/+$/, "");
  return path.startsWith("/") ? `${root}${path}` : `${root}/${path}`;
}

function pickUrl(key: McpUrlKey, fallback: string, mcpEnv: McpEnv, env: Record<string, string | undefined>): string {
  const configured = mcpEnv[key];
  if (configured) return configured;
  const fromEnv = env[key];
  if (fromEnv) return fromEnv;
  return fallback;
}

interface ServiceUrls {
  comfyui: string;
  comfyBridge: string;
  searxng: string;
  shellRunner: string;
  drawRenderer: string;
  persephoneWeb: string;
}

function resolveServiceUrls(mcpEnv: McpEnv, env: Record<string, string | undefined>): ServiceUrls {
  return {
    comfyui: env.COMFYUI_URL || "http://host.docker.internal:8188",
    comfyBridge: pickUrl("COMFY_BRIDGE_URL", "http://host.docker.internal:8189", mcpEnv, env),
    searxng: pickUrl("SEARXNG_URL", "http://searxng:8080", mcpEnv, env),
    shellRunner: pickUrl("SHELL_RUNNER_URL", "http://shell-runner:8090", mcpEnv, env),
    drawRenderer: pickUrl("DRAW_RENDERER_URL", "http://draw-renderer:8091", mcpEnv, env),
    persephoneWeb: env.OMP_SESSIONS_PROBE_URL || env.OMP_SESSIONS_URL || "http://host.docker.internal:4317",
  };
}

async function probeService(
  id: string,
  name: string,
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<ServiceStatus> {
  const result = await probeUrl(url, { fetch: fetchImpl, timeoutMs });
  return { id, name, ...result };
}

async function buildServices(args: {
  model: string | null;
  modelsText: string | null;
  urls: ServiceUrls;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<ServiceStatus[]> {
  const { model, modelsText, urls, fetchImpl, timeoutMs } = args;
  const baseUrl = modelsText && model ? resolveModelBaseUrl(modelsText, model) : null;
  const llmTask: Promise<ServiceStatus> = baseUrl
    ? probeService("llm", "LLM", joinUrl(baseUrl, "/models"), fetchImpl, timeoutMs)
    : Promise.resolve({
        id: "llm",
        name: "LLM",
        state: "unknown",
        latencyMs: 0,
        detail: "Model not in models.yml",
        target: "",
      });

  const tasks: Promise<ServiceStatus>[] = [
    llmTask,
    probeService("comfyui", "ComfyUI", joinUrl(urls.comfyui, "/system_stats"), fetchImpl, timeoutMs),
    probeService("comfy-bridge", "Comfy bridge", joinUrl(urls.comfyBridge, "/health"), fetchImpl, timeoutMs),
    probeService("searxng", "SearXNG", joinUrl(urls.searxng, "/"), fetchImpl, timeoutMs),
    probeService("shell-runner", "Shell runner", joinUrl(urls.shellRunner, "/health"), fetchImpl, timeoutMs),
    probeService("draw-renderer", "Draw renderer", joinUrl(urls.drawRenderer, "/health"), fetchImpl, timeoutMs),
    probeService("persephone-web", "Persephone web", joinUrl(urls.persephoneWeb, "/api/v1/health"), fetchImpl, timeoutMs),
  ];
  return Promise.all(tasks);
}

function defaultFileRoots(env: Record<string, string | undefined>): FileRootDefinition[] {
  return [
    { id: "shell", label: "Shell workspace", dir: env.SHELL_DIR || "/workspace" },
    { id: "comfyui", label: "ComfyUI output", dir: env.COMFY_OUTPUT_DIR || "/output" },
    { id: "wish", label: "Wish shelf", dir: env.WISH_SHELF_DIR || "/wish-shelf" },
  ];
}

interface PendingDirectory {
  dir: string;
  rel: string;
  depth: number;
}

export async function scanFiles(roots: FileRootDefinition[], limits: ScanLimits = {}): Promise<OverviewFiles> {
  const maxFiles = limits.maxFiles ?? MAX_FILES;
  const maxDepth = limits.maxDepth ?? MAX_DEPTH;
  const maxItems = limits.maxItems ?? MAX_ITEMS;

  const items: OverviewFile[] = [];
  const summaries: OverviewFileRoot[] = [];
  let total = 0;
  let truncated = false;

  for (const root of roots) {
    const summary: OverviewFileRoot = {
      id: root.id,
      label: root.label,
      available: true,
      count: 0,
      truncated: false,
    };
    summaries.push(summary);

    try {
      const info = await lstat(root.dir);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        summary.available = false;
        continue;
      }
    } catch {
      summary.available = false;
      continue;
    }

    if (truncated) {
      summary.truncated = true;
      continue;
    }

    const stack: PendingDirectory[] = [{ dir: root.dir, rel: "", depth: 0 }];
    while (stack.length > 0 && !truncated) {
      const current = stack.pop()!;
      let entries;
      try {
        entries = await readdir(current.dir, { withFileTypes: true });
      } catch {
        if (current.depth === 0) summary.available = false;
        continue;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));

      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const fullPath = join(current.dir, entry.name);
        const relPath = current.rel ? `${current.rel}/${entry.name}` : entry.name;

        if (entry.isDirectory()) {
          const relSegments = current.depth + 1;
          if (relSegments < maxDepth) {
            stack.push({ dir: fullPath, rel: relPath, depth: relSegments });
          }
          continue;
        }
        if (!entry.isFile()) continue;

        if (total >= maxFiles) {
          truncated = true;
          summary.truncated = true;
          break;
        }

        let info;
        try {
          info = await lstat(fullPath);
        } catch {
          continue;
        }
        if (!info.isFile()) continue;

        total += 1;
        summary.count += 1;
        items.push({
          rootId: root.id,
          rootLabel: root.label,
          path: relPath,
          name: entry.name,
          sizeBytes: info.size,
          modifiedAt: info.mtimeMs,
        });
      }
    }
  }

  items.sort((left, right) => {
    if (right.modifiedAt !== left.modifiedAt) return right.modifiedAt - left.modifiedAt;
    return left.path.localeCompare(right.path);
  });

  return {
    items: items.slice(0, maxItems),
    total,
    truncated,
    roots: summaries,
  };
}

function resolveNow(value: number | (() => number) | undefined): number {
  return typeof value === "function" ? value() : (value ?? Date.now());
}

export async function buildOverview(options: BuildOverviewOptions = {}): Promise<Overview> {
  const env = options.env ?? process.env;
  const now = resolveNow(options.now);
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const telemetryDir = options.telemetryDir ?? env.TELEMETRY_DIR ?? "/telemetry";
  const configPath = options.configPath ?? env.CONFIG_PATH ?? "/config/config.json";
  const modelsPath = options.modelsPath ?? env.MODELS_PATH ?? "/config/models.yml";
  const roots = options.roots ?? defaultFileRoots(env);
  const ompSessionsDir = options.ompSessionsDir ?? env.OMP_SESSIONS_DIR ?? "/omp-sessions";
  const ompSessionsLink = resolveOmpSessionsLink(options.ompSessionsUrl ?? env.OMP_SESSIONS_URL);

  const [telemetryRead, configRead, modelsText] = await Promise.all([
    readTelemetry(telemetryDir),
    readConfigFile(configPath),
    readFile(modelsPath, "utf8").catch(() => null),
  ]);

  const telemetry = telemetryRead.telemetry;
  const bot = deriveBot(telemetry, telemetryRead.reason, now);
  const requests = resolveRequests(telemetry, bot.state);
  const model = configRead.config.model ?? telemetry?.profile.model ?? null;
  const urls = resolveServiceUrls(configRead.mcpEnv, env);
  const [files, services, ompSessions] = await Promise.all([
    scanFiles(roots, {
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}),
    }),
    buildServices({
      model,
      modelsText,
      urls,
      fetchImpl,
      timeoutMs: options.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
    }),
    scanOmpSessions(ompSessionsDir, {
      link: ompSessionsLink,
      ...(options.maxOmpSessions !== undefined ? { maxItems: options.maxOmpSessions } : {}),
    }),
  ]);

  const config: OverviewConfig = configRead.error
    ? { ...configRead.config, error: configRead.error }
    : configRead.config;

  return {
    generatedAt: now,
    bot,
    config,
    services,
    requests,
    files,
    ompSessions,
  };
}

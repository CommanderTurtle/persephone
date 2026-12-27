import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type RequestSource = "message" | "slash" | "button" | "modal";
export type RequestStatus =
  | "active"
  | "completed"
  | "failed"
  | "declined"
  | "rate_limited"
  | "deferred"
  | "stopped";
export type FinishedStatus = Exclude<RequestStatus, "active">;
export type ConnectorState = "connecting" | "ready" | "reconnecting" | "invalidated";
export type TelemetryPhase = "starting" | "online" | "stopping";

export interface TelemetryTotals {
  received: number;
  completed: number;
  failed: number;
  declined: number;
  rateLimited: number;
  deferred: number;
  stopped: number;
}

export interface TelemetryRequest {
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

export interface TelemetrySnapshot {
  version: 1;
  profile: { id: string; kind: string; model: string };
  pid: number;
  startedAt: number;
  updatedAt: number;
  phase: TelemetryPhase;
  connector: ConnectorState;
  active: number;
  totals: TelemetryTotals;
  recent: TelemetryRequest[];
}

export interface TelemetryProfile {
  id: string;
  kind: string;
  model?: string | undefined;
}

export interface BeginRequestInput {
  source: RequestSource;
  label: string;
  sender?: string | undefined;
  room?: string | undefined;
  summary?: string | undefined;
}

export interface RequestHandle {
  finish(status: FinishedStatus, detail?: string): void;
}

const MAX_RECENT = 50;
const MAX_SUMMARY = 80;
const MAX_DETAIL = 120;
const MAX_SENDER = 60;
const STATUS_FILE = "status.json";
const NOOP_HANDLE: RequestHandle = { finish() {} };
const SOURCES: Record<RequestSource, true> = {
  message: true,
  slash: true,
  button: true,
  modal: true,
};
const STATUSES: Record<RequestStatus, true> = {
  active: true,
  completed: true,
  failed: true,
  declined: true,
  rate_limited: true,
  deferred: true,
  stopped: true,
};
const PHASES: Record<TelemetryPhase, true> = { starting: true, online: true, stopping: true };
const CONNECTORS: Record<ConnectorState, true> = {
  connecting: true,
  ready: true,
  reconnecting: true,
  invalidated: true,
};
const TOTAL_FIELDS: Record<FinishedStatus, keyof TelemetryTotals> = {
  completed: "completed",
  failed: "failed",
  declined: "declined",
  rate_limited: "rateLimited",
  deferred: "deferred",
  stopped: "stopped",
};

interface TelemetryState {
  statusPath: string;
  snapshot: TelemetrySnapshot;
  active: Map<string, RequestHandle>;
}

let state: TelemetryState | null = null;
let warnedWriteFailure = false;

function emptyTotals(): TelemetryTotals {
  return {
    received: 0,
    completed: 0,
    failed: 0,
    declined: 0,
    rateLimited: 0,
    deferred: 0,
    stopped: 0,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseRequest(raw: unknown): TelemetryRequest | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || !value.id) return null;
  if (!isFiniteNumber(value.at)) return null;
  if (typeof value.source !== "string" || !Object.hasOwn(SOURCES, value.source)) return null;
  if (typeof value.label !== "string") return null;
  if (typeof value.status !== "string" || !Object.hasOwn(STATUSES, value.status)) return null;
  if (value.sender !== undefined && typeof value.sender !== "string") return null;
  if (value.room !== undefined && typeof value.room !== "string") return null;
  if (value.summary !== undefined && typeof value.summary !== "string") return null;
  if (value.durationMs !== undefined && !isFiniteNumber(value.durationMs)) return null;
  if (value.detail !== undefined && typeof value.detail !== "string") return null;
  return {
    id: value.id,
    at: value.at,
    source: value.source as RequestSource,
    label: value.label,
    status: value.status as RequestStatus,
    ...(value.sender !== undefined ? { sender: value.sender } : {}),
    ...(value.room !== undefined ? { room: value.room } : {}),
    ...(value.summary !== undefined ? { summary: value.summary } : {}),
    ...(value.durationMs !== undefined ? { durationMs: value.durationMs } : {}),
    ...(value.detail !== undefined ? { detail: value.detail } : {}),
  };
}

export function parseTelemetrySnapshot(raw: unknown): TelemetrySnapshot | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  const profile = value.profile;
  if (profile === null || typeof profile !== "object" || Array.isArray(profile)) return null;
  const profileValue = profile as Record<string, unknown>;
  if (
    typeof profileValue.id !== "string" ||
    typeof profileValue.kind !== "string" ||
    typeof profileValue.model !== "string"
  )
    return null;
  if (!isFiniteNumber(value.pid) || !isFiniteNumber(value.startedAt) || !isFiniteNumber(value.updatedAt))
    return null;
  if (typeof value.phase !== "string" || !Object.hasOwn(PHASES, value.phase)) return null;
  if (typeof value.connector !== "string" || !Object.hasOwn(CONNECTORS, value.connector)) return null;
  if (!isFiniteNumber(value.active)) return null;
  if (value.totals === null || typeof value.totals !== "object" || Array.isArray(value.totals)) return null;
  const totalsValue = value.totals as Record<string, unknown>;
  const totals = emptyTotals();
  for (const field of Object.keys(totals) as (keyof TelemetryTotals)[]) {
    const count = totalsValue[field];
    if (!isFiniteNumber(count)) return null;
    totals[field] = count;
  }
  if (!Array.isArray(value.recent)) return null;
  const recent: TelemetryRequest[] = [];
  for (const item of value.recent.slice(0, MAX_RECENT)) {
    const request = parseRequest(item);
    if (!request) return null;
    recent.push(request);
  }
  return {
    version: 1,
    profile: { id: profileValue.id, kind: profileValue.kind, model: profileValue.model },
    pid: value.pid,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    phase: value.phase as TelemetryPhase,
    connector: value.connector as ConnectorState,
    active: value.active,
    totals,
    recent,
  };
}

function readPrior(statusPath: string): TelemetrySnapshot | null {
  try {
    return parseTelemetrySnapshot(JSON.parse(readFileSync(statusPath, "utf-8")));
  } catch {
    return null;
  }
}

function carryForward(prior: TelemetrySnapshot, profileId: string, now: number) {
  if (prior.profile.id !== profileId) return { totals: emptyTotals(), recent: [] as TelemetryRequest[] };
  const totals = { ...prior.totals };
  const recent = prior.recent.map((request) => ({ ...request }));
  let activeSeen = 0;
  for (const request of recent) {
    if (request.status !== "active") continue;
    activeSeen += 1;
    request.status = "failed";
    request.detail = "Interrupted by restart";
    request.durationMs = Math.max(0, now - request.at);
    totals.failed += 1;
  }
  totals.failed += Math.max(0, prior.active - activeSeen);
  return { totals, recent };
}

function persist(current: TelemetryState): void {
  current.snapshot.active = current.active.size;
  try {
    const temp = join(dirname(current.statusPath), `.${STATUS_FILE}.${process.pid}.tmp`);
    writeFileSync(temp, JSON.stringify(current.snapshot), { mode: 0o600 });
    renameSync(temp, current.statusPath);
    warnedWriteFailure = false;
  } catch (error) {
    if (!warnedWriteFailure) {
      warnedWriteFailure = true;
      console.error("Telemetry write failed:", error instanceof Error ? error.message : String(error));
    }
  }
}

export function isTelemetryEnabled(): boolean {
  return state !== null;
}

export function configureTelemetry(profile: TelemetryProfile, dirOverride?: string): void {
  const dir = dirOverride?.trim() || process.env.PERSEPHONE_TELEMETRY_DIR?.trim();
  if (!dir) {
    state = null;
    return;
  }
  const now = Date.now();
  const statusPath = join(dir, STATUS_FILE);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (!warnedWriteFailure) {
      warnedWriteFailure = true;
      console.error("Telemetry directory unavailable:", error instanceof Error ? error.message : String(error));
    }
  }
  const prior = readPrior(statusPath);
  const priorState = prior ? carryForward(prior, profile.id, now) : { totals: emptyTotals(), recent: [] };
  state = {
    statusPath,
    active: new Map(),
    snapshot: {
      version: 1,
      profile: { id: profile.id, kind: profile.kind, model: profile.model ?? "" },
      pid: process.pid,
      startedAt: now,
      updatedAt: now,
      phase: "starting",
      connector: "connecting",
      active: 0,
      totals: priorState.totals,
      recent: priorState.recent,
    },
  };
  persist(state);
}

function sanitizeText(value: string, max: number): string {
  const scrubbed = value
    .replace(/\s+/g, " ")
    .replace(/https?:\/\/[^@\s]+@/gi, "https://[redacted]@")
    .trim();
  if (scrubbed.length <= max) return scrubbed;
  if (max <= 1) return scrubbed.slice(0, Math.max(0, max));
  return `${scrubbed.slice(0, max - 1).trimEnd()}…`;
}

export function messageLabel(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("/")) {
    const token = trimmed.split(/\s+/, 1)[0] ?? "";
    if (token.length > 1) return token.toLowerCase().slice(0, 40);
  }
  return "message";
}

export function messageSummary(text: string): string {
  return sanitizeText(text, MAX_SUMMARY);
}

export function beginRequest(input: BeginRequestInput): RequestHandle {
  const current = state;
  if (!current) return NOOP_HANDLE;
  const now = Date.now();
  const sender = input.sender ? sanitizeText(input.sender, MAX_SENDER) : "";
  const room = input.room ? sanitizeText(input.room, 32) : "";
  const summary = input.summary ? sanitizeText(input.summary, MAX_SUMMARY) : "";
  const record: TelemetryRequest = {
    id: randomUUID(),
    at: now,
    source: input.source,
    label: sanitizeText(input.label, 60) || "request",
    status: "active",
    ...(sender ? { sender } : {}),
    ...(room ? { room } : {}),
    ...(summary ? { summary } : {}),
  };
  current.snapshot.recent.unshift(record);
  if (current.snapshot.recent.length > MAX_RECENT) current.snapshot.recent.length = MAX_RECENT;
  current.snapshot.totals.received += 1;
  current.snapshot.updatedAt = now;
  let finished = false;
  const handle: RequestHandle = {
    finish(status, detail) {
      if (finished || state !== current) return;
      finished = true;
      const finishedAt = Date.now();
      const saved = current.snapshot.recent.find((item) => item.id === record.id);
      if (saved && saved.status === "active") {
        saved.status = status;
        saved.durationMs = Math.max(0, finishedAt - saved.at);
        if (detail) {
          const cleanDetail = sanitizeText(detail, MAX_DETAIL);
          if (cleanDetail) saved.detail = cleanDetail;
        }
      }
      current.snapshot.totals[TOTAL_FIELDS[status]] += 1;
      current.active.delete(record.id);
      current.snapshot.updatedAt = finishedAt;
      persist(current);
    },
  };
  current.active.set(record.id, handle);
  persist(current);
  return handle;
}

export function touchTelemetry(): void {
  if (!state) return;
  state.snapshot.updatedAt = Date.now();
  persist(state);
}

export function markOnline(): void {
  if (!state || state.snapshot.phase === "stopping") return;
  state.snapshot.connector = "ready";
  state.snapshot.phase = "online";
  state.snapshot.updatedAt = Date.now();
  persist(state);
}

export function markReconnecting(): void {
  if (!state || state.snapshot.phase === "stopping") return;
  state.snapshot.connector = "reconnecting";
  state.snapshot.updatedAt = Date.now();
  persist(state);
}

export function markInvalidated(): void {
  if (!state || state.snapshot.phase === "stopping") return;
  state.snapshot.connector = "invalidated";
  state.snapshot.updatedAt = Date.now();
  persist(state);
}

export function markStopping(): void {
  const current = state;
  if (!current) return;
  for (const handle of [...current.active.values()]) handle.finish("stopped", "Bot stopped");
  current.snapshot.phase = "stopping";
  current.snapshot.updatedAt = Date.now();
  persist(current);
}

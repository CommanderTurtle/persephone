import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

export type OmpSessionsState = "ok" | "empty" | "unavailable" | "error";

export interface SavedOmpSession {
  id: string;
  title: string;
  project: string;
  model: string | null;
  startedAt: number | null;
  updatedAt: number;
}

export interface OmpSessionsSummary {
  link: string | null;
  state: OmpSessionsState;
  items: SavedOmpSession[];
  total: number;
  truncated: boolean;
  skipped: number;
  reason: string | null;
}

export interface OmpScanLimits {
  maxItems?: number;
  maxProjects?: number;
  maxCandidates?: number;
  maxParsedFiles?: number;
}

export interface OmpScanOptions extends OmpScanLimits {
  link?: string | null;
}

const DEFAULT_OMP_SESSIONS_URL = "http://127.0.0.1:4317";
const MAX_PROJECT_DIRS = 64;
const MAX_CANDIDATES = 500;
const MAX_ITEMS = 12;
const MAX_PARSED_FILES = 64;
const MAX_METADATA_BYTES = 16 * 1024;
const MAX_METADATA_LINES = 16;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const SESSION_FILENAME_PATTERN = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_([0-9a-z-]+)\.jsonl$/i;

interface Candidate {
  filePath: string;
  fileName: string;
  projectSlug: string;
  mtimeMs: number;
}

interface HeaderFields {
  title: string;
  titleUpdatedAt: number | null;
  sessionId: string;
  sessionTitle: string;
  cwd: string;
  startedAt: number | null;
  model: string;
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
}

function sanitizeLabel(raw: string, max: number): string {
  const cleaned = raw
    .normalize("NFC")
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ue000-\uf8ff\u{f0000}-\u{ffffd}\u{100000}-\u{10fffd}]/gu,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
  const points = Array.from(cleaned);
  return points.length > max ? points.slice(0, max).join("").trimEnd() : cleaned;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function filenameMetadata(fileName: string): { id: string; startedAt: number | null } | null {
  const match = SESSION_FILENAME_PATTERN.exec(fileName);
  if (!match) return null;
  const id = match[6] ?? "";
  if (!SESSION_ID_PATTERN.test(id)) return null;
  const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
  const startedAt = Date.parse(iso);
  return { id, startedAt: Number.isFinite(startedAt) ? startedAt : null };
}

function projectLabel(cwd: string, projectSlug: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  const last = parts.at(-1) ?? "";
  const parent = parts.at(-2)?.toLowerCase() ?? "";
  if (parent === "users" || parent === "home") return "Home";
  if (last && !/^[A-Za-z]:$/.test(last)) {
    const safe = sanitizeLabel(last, 80);
    if (safe) return safe;
  }
  const slug = sanitizeLabel(projectSlug.replace(/^-+|-+$/g, ""), 80);
  return slug || "Unknown project";
}

function parseHeader(text: string, fileName: string, projectSlug: string, mtimeMs: number): SavedOmpSession | null {
  const fields: HeaderFields = {
    title: "",
    titleUpdatedAt: null,
    sessionId: "",
    sessionTitle: "",
    cwd: "",
    startedAt: null,
    model: "",
  };
  const lines = text
    .replace(/^\ufeff/, "")
    .split(/\r?\n/)
    .slice(0, MAX_METADATA_LINES);
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const value = entry as Record<string, unknown>;
    if (value.type === "title") {
      if (typeof value.title === "string" && value.title.trim()) fields.title = value.title;
      const updated = parseTimestamp(value.updatedAt);
      if (updated !== null) fields.titleUpdatedAt = updated;
      continue;
    }
    if (value.type === "session") {
      if (typeof value.id === "string") fields.sessionId = value.id;
      if (typeof value.title === "string") fields.sessionTitle = value.title;
      if (typeof value.cwd === "string") fields.cwd = value.cwd;
      const started = parseTimestamp(value.timestamp);
      if (started !== null) fields.startedAt = started;
      continue;
    }
    if (value.type === "model_change" && typeof value.model === "string") {
      fields.model = value.model;
    }
  }

  const fallback = fields.sessionId ? null : filenameMetadata(fileName);
  const id = fields.sessionId || fallback?.id || "";
  if (!SESSION_ID_PATTERN.test(id)) return null;
  const title = sanitizeLabel(fields.title || fields.sessionTitle, 120) || "Untitled session";
  const model = sanitizeLabel(fields.model, 120) || null;
  const updatedAt = Math.max(mtimeMs, fields.titleUpdatedAt ?? 0);

  return {
    id,
    title,
    project: projectLabel(fields.cwd, projectSlug),
    model,
    startedAt: fields.startedAt ?? fallback?.startedAt ?? null,
    updatedAt,
  };
}

async function readHeaderPrefix(filePath: string): Promise<string | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.allocUnsafe(MAX_METADATA_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function resolveOmpSessionsLink(raw: string | null | undefined): string | null {
  const candidate = raw?.trim() || DEFAULT_OMP_SESSIONS_URL;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  if (url.protocol === "http:" && url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") return null;
  return url.origin;
}

function unavailableSummary(link: string | null, reason: string): OmpSessionsSummary {
  return { link, state: "unavailable", items: [], total: 0, truncated: false, skipped: 0, reason };
}

export async function scanOmpSessions(root: string, options: OmpScanOptions = {}): Promise<OmpSessionsSummary> {
  const link = options.link === undefined ? resolveOmpSessionsLink(undefined) : options.link;
  const maxItems = options.maxItems ?? MAX_ITEMS;
  const maxProjects = options.maxProjects ?? MAX_PROJECT_DIRS;
  const maxCandidates = options.maxCandidates ?? MAX_CANDIDATES;
  const maxParsedFiles = options.maxParsedFiles ?? MAX_PARSED_FILES;

  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return unavailableSummary(link, "Session store is not mounted.");
    if (code === "EACCES" || code === "EPERM") return unavailableSummary(link, "Session store is not readable.");
    return { ...unavailableSummary(link, "Saved sessions could not be scanned."), state: "error" };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return unavailableSummary(link, "Session store is not a directory.");
  }

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const code = errorCode(error);
    if (code === "EACCES" || code === "EPERM") return unavailableSummary(link, "Session store is not readable.");
    return { ...unavailableSummary(link, "Saved sessions could not be scanned."), state: "error" };
  }

  const projectDirs = entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
  const rootFiles = entries
    .filter(
      (entry) =>
        entry.isFile() && !entry.isSymbolicLink() && !entry.name.startsWith(".") && entry.name.endsWith(".jsonl"),
    )
    .map((entry) => entry.name)
    .sort();

  let truncated = projectDirs.length > maxProjects;
  const candidates: Candidate[] = [];
  let skipped = 0;

  for (const fileName of rootFiles) {
    if (candidates.length >= maxCandidates) {
      truncated = true;
      break;
    }
    const filePath = join(root, fileName);
    try {
      const info = await lstat(filePath);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      candidates.push({ filePath, fileName, projectSlug: "", mtimeMs: info.mtimeMs });
    } catch {
      skipped += 1;
    }
  }

  for (const project of projectDirs.slice(0, maxProjects)) {
    if (candidates.length >= maxCandidates) {
      truncated = true;
      break;
    }
    const projectPath = join(root, project);
    let files;
    try {
      files = await readdir(projectPath, { withFileTypes: true });
    } catch {
      skipped += 1;
      continue;
    }
    for (const entry of files) {
      if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith(".") || !entry.name.endsWith(".jsonl")) {
        continue;
      }
      if (candidates.length >= maxCandidates) {
        truncated = true;
        break;
      }
      const filePath = join(projectPath, entry.name);
      try {
        const info = await lstat(filePath);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        candidates.push({ filePath, fileName: entry.name, projectSlug: project, mtimeMs: info.mtimeMs });
      } catch {
        skipped += 1;
      }
    }
  }

  candidates.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.fileName.localeCompare(right.fileName);
  });

  if (candidates.length === 0) {
    return { link, state: "empty", items: [], total: 0, truncated, skipped, reason: null };
  }

  const items: SavedOmpSession[] = [];
  let parsedFiles = 0;
  for (const candidate of candidates) {
    if (items.length >= maxItems || parsedFiles >= maxParsedFiles) break;
    parsedFiles += 1;
    const header = await readHeaderPrefix(candidate.filePath);
    if (header === null) {
      skipped += 1;
      continue;
    }
    const session = parseHeader(header, candidate.fileName, candidate.projectSlug, candidate.mtimeMs);
    if (!session) {
      skipped += 1;
      continue;
    }
    items.push(session);
  }
  if (parsedFiles >= maxParsedFiles && items.length < maxItems && candidates.length > parsedFiles) {
    truncated = true;
  }
  items.sort((left, right) => {
    if (right.updatedAt !== left.updatedAt) return right.updatedAt - left.updatedAt;
    return left.id.localeCompare(right.id);
  });

  return {
    link,
    state: "ok",
    items,
    total: candidates.length,
    truncated,
    skipped,
    reason: null,
  };
}

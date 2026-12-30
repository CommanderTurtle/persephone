import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveOmpSessionsLink, scanOmpSessions } from "../src/omp-sessions.ts";
import { createHandler } from "../src/server.ts";

const tempDirs: string[] = [];

async function tempDir(prefix = "persephone-omp-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeAt(filePath: string, content: string, mtimeMs: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
  const at = new Date(mtimeMs);
  await utimes(filePath, at, at);
}

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("OMP sessions link", () => {
  test("accepts loopback and https origins and rejects unsafe forms", () => {
    expect(resolveOmpSessionsLink(undefined)).toBe("http://127.0.0.1:4317");
    expect(resolveOmpSessionsLink("http://127.0.0.1:4317/")).toBe("http://127.0.0.1:4317");
    expect(resolveOmpSessionsLink("http://[::1]:4317")).toBe("http://[::1]:4317");
    expect(resolveOmpSessionsLink("https://gateway.example.ts.net/")).toBe("https://gateway.example.ts.net");
    expect(resolveOmpSessionsLink("http://localhost:4317")).toBeNull();
    expect(resolveOmpSessionsLink("https://gateway.example.ts.net/path")).toBeNull();
    expect(resolveOmpSessionsLink("https://gateway.example.ts.net?x=1")).toBeNull();
    expect(resolveOmpSessionsLink("https://user:pass@gateway.example.ts.net")).toBeNull();
    expect(resolveOmpSessionsLink("javascript:alert(1)")).toBeNull();
    expect(resolveOmpSessionsLink("not a url")).toBeNull();
  });

  test("invalid gateway URLs are not added to the page CSP", async () => {
    const handler = createHandler({ env: { OMP_SESSIONS_URL: "http://localhost:4317" } });
    const response = await handler(new Request("http://dashboard.local/"));
    expect(response.headers.get("content-security-policy")).toContain("connect-src 'self';");
  });
});

describe("OMP saved session scan", () => {
  test("reads top-level metadata only and ignores nested subagent logs", async () => {
    const root = await tempDir();
    const projectDir = join(root, "-Projects-discord-bot-27b");
    const base = Date.UTC(2026, 0, 1);
    const first = join(projectDir, "2026-12-23T19-44-32-084Z_01a2a46f-1154-7422-bc60-e402ebcf5164.jsonl");
    await writeAt(
      first,
      [
        `{"type":"title","title":"${"\u{F02E9}"} WISH: Add dashboard","updatedAt":"2026-12-24T20:00:00.000Z"}`,
        '{"type":"session","version":3,"id":"01a2a46f-1154-7422-bc60-e402ebcf5164","timestamp":"2026-12-23T19:44:32.084Z","cwd":"C:\\\\Users\\\\osmar\\\\Projects\\\\discord-bot-27b"}',
        '{"type":"model_change","model":"muse-1gpu/muse-glimmer-1.5-30b-q4"}',
        ...Array.from({ length: 200 }, () => '{"type":"message","text":"SECRET_TRANSCRIPT"}'),
      ].join("\n"),
      base + 1000,
    );
    const second = join(projectDir, "2026-12-22T10-00-00-000Z_01a20000-0000-7000-8000-000000000002.jsonl");
    await writeAt(
      second,
      [
        '{"type":"title","title":""}',
        '{"type":"session","version":3,"id":"01a20000-0000-7000-8000-000000000002","timestamp":"2026-12-22T10:00:00.000Z","cwd":"C:\\\\Users\\\\osmar"}',
      ].join("\n"),
      base + 3000,
    );
    const third = join(projectDir, "2026-12-21T10-00-00-000Z_01a20000-0000-7000-8000-000000000003.jsonl");
    await writeAt(third, '{"type":"title","title":"Fallback session"}\n', base + 2000);
    const corrupt = join(projectDir, "2026-12-20T10-00-00-000Z_bad.jsonl");
    await writeAt(corrupt, '{"type":"title","title":"No session"}\n', base + 500);
    const nested = join(
      projectDir,
      "2026-12-23T19-44-32-084Z_01a2a46f-1154-7422-bc60-e402ebcf5164",
      "DesignSaved.jsonl",
    );
    await writeAt(
      nested,
      [
        '{"type":"title","title":"Nested subagent"}',
        '{"type":"session","id":"01a2a46f-1154-7422-bc60-e402ebcf9999","timestamp":"2026-12-25T01:00:00.000Z","cwd":"C:\\\\Users\\\\osmar\\\\Projects\\\\discord-bot-27b"}',
      ].join("\n"),
      base + 9000,
    );

    const result = await scanOmpSessions(root, { link: "http://127.0.0.1:4317" });
    expect(result).toMatchObject({
      link: "http://127.0.0.1:4317",
      state: "ok",
      total: 4,
      skipped: 1,
      truncated: false,
      reason: null,
    });
    expect(result.items).toHaveLength(3);
    expect(result.items[0]).toEqual({
      id: "01a2a46f-1154-7422-bc60-e402ebcf5164",
      title: "WISH: Add dashboard",
      project: "discord-bot-27b",
      model: "muse-1gpu/muse-glimmer-1.5-30b-q4",
      startedAt: Date.UTC(2026, 11, 23, 19, 44, 32, 84),
      updatedAt: Date.UTC(2026, 11, 24, 20, 0, 0),
    });
    expect(result.items[1]).toMatchObject({
      id: "01a20000-0000-7000-8000-000000000002",
      title: "Untitled session",
      project: "Home",
      model: null,
      startedAt: Date.UTC(2026, 11, 22, 10, 0, 0),
      updatedAt: base + 3000,
    });
    expect(result.items[2]).toMatchObject({
      id: "01a20000-0000-7000-8000-000000000003",
      title: "Fallback session",
      startedAt: Date.UTC(2026, 11, 21, 10, 0, 0),
      updatedAt: base + 2000,
    });
    expect(JSON.stringify(result)).not.toContain("SECRET_TRANSCRIPT");
    expect(JSON.stringify(result)).not.toContain("Nested subagent");
    expect(JSON.stringify(result)).not.toContain("C:\\\\Users");
  });

  test("reports missing, non-directory, and empty stores without throwing", async () => {
    const root = await tempDir();
    const missing = await scanOmpSessions(join(root, "missing"));
    expect(missing).toMatchObject({
      state: "unavailable",
      reason: "Session store is not mounted.",
      items: [],
      total: 0,
    });

    const fileRoot = join(root, "not-a-dir");
    await writeFile(fileRoot, "x", "utf8");
    const notDir = await scanOmpSessions(fileRoot);
    expect(notDir).toMatchObject({
      state: "unavailable",
      reason: "Session store is not a directory.",
    });

    const emptyRoot = join(root, "empty");
    await mkdir(emptyRoot);
    const empty = await scanOmpSessions(emptyRoot);
    expect(empty).toMatchObject({ state: "empty", items: [], total: 0, reason: null });
  });

  test("marks a candidate cap as truncated", async () => {
    const root = await tempDir();
    const project = join(root, "project");
    await mkdir(project);
    await writeAt(
      join(project, "2026-12-21T10-00-00-000Z_01a20000-0000-7000-8000-000000000003.jsonl"),
      '{"type":"session","id":"01a20000-0000-7000-8000-000000000003","timestamp":"2026-12-21T10:00:00.000Z","cwd":"C:\\\\work\\\\project"}\n',
      Date.UTC(2026, 0, 1),
    );
    await writeAt(
      join(project, "2026-12-22T10-00-00-000Z_01a20000-0000-7000-8000-000000000004.jsonl"),
      '{"type":"session","id":"01a20000-0000-7000-8000-000000000004","timestamp":"2026-12-22T10:00:00.000Z","cwd":"C:\\\\work\\\\project"}\n',
      Date.UTC(2026, 0, 2),
    );
    const result = await scanOmpSessions(root, { maxCandidates: 1 });
    expect(result.truncated).toBe(true);
    expect(result.total).toBe(1);
    expect(result.items).toHaveLength(1);
  });
});

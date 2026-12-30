import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildOverview, deriveBot, parseModelsYaml, probeUrl, resolveModelBaseUrl, scanFiles } from "../src/overview.ts";
import type { Telemetry, TelemetryTotals } from "../src/overview.ts";
import { createHandler } from "../src/server.ts";

const NOW = 1_760_000_000_000;
const MODEL_ID = "Muse-Glimmer-1.5-30B-UD-Q4_K_XL";
const CONFIGURED_MODEL = `muse/${MODEL_ID}`;
const SERVICE_NAMES = [
  "LLM",
  "ComfyUI",
  "Comfy bridge",
  "SearXNG",
  "Shell runner",
  "Draw renderer",
  "Persephone web",
];

const ZERO_TOTALS: TelemetryTotals = {
  received: 0,
  completed: 0,
  failed: 0,
  declined: 0,
  rateLimited: 0,
  deferred: 0,
  stopped: 0,
};

const DEFAULT_MODELS_YAML = [
  "providers:",
  "  muse:",
  "    baseUrl: http://llm.local:8081/v1",
  "    api: openai-completions",
  "    models:",
  `      - id: ${MODEL_ID}`,
  "        name: Muse Glimmer",
].join("\n");

const DEFAULT_CONFIG = {
  omp: "omp",
  root: "/state",
  profiles: [
    {
      id: "ozbot",
      kind: "discord-public",
      discord: { tokenEnv: "SECRET_TOKEN_ENV", guilds: ["g1", "g2"] },
      rooms: ["r1", "r2", "r3"],
      model: CONFIGURED_MODEL,
      modelEnv: ["SECRET_MODEL_KEY"],
      persona: "secret-persona-text",
      mcp: {
        env: {
          SEARXNG_URL: "http://searxng.test:8080",
          SHELL_RUNNER_URL: "http://shell.test:8090",
          COMFY_BRIDGE_URL: "http://bridge.test:8189",
          DRAW_RENDERER_URL: "http://draw.test:8091",
          OTHER_SECRET: "secret-mcp-value",
        },
      },
    },
  ],
};

const tempDirs: string[] = [];

async function createTempDir(prefix = "persephone-dash-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeTelemetry(overrides: Partial<Telemetry> = {}): Telemetry {
  return {
    version: 1,
    profile: { id: "ozbot", kind: "discord-public", model: CONFIGURED_MODEL },
    pid: 42,
    startedAt: NOW - 360_000,
    updatedAt: NOW - 2_000,
    phase: "online",
    connector: "ready",
    active: 1,
    totals: {
      received: 9,
      completed: 7,
      failed: 1,
      declined: 0,
      rateLimited: 1,
      deferred: 0,
      stopped: 0,
    },
    recent: [
      {
        id: "req-2",
        at: NOW - 3_000,
        source: "message",
        label: "Generate image",
        status: "active",
        sender: "alice",
        room: "general",
        summary: "wish pipeline",
      },
      {
        id: "req-1",
        at: NOW - 60_000,
        source: "slash",
        label: "status",
        status: "completed",
        sender: "bob",
        room: "general",
        summary: "ok",
        durationMs: 420,
      },
    ],
    ...overrides,
  };
}

function okFetch(): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

function serialize(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

interface WorkspaceSpec {
  telemetry?: unknown;
  config?: unknown;
  models?: string | null;
}

async function createWorkspace(spec: WorkspaceSpec = {}) {
  const root = await createTempDir();
  const telemetryDir = join(root, "telemetry");
  const configDir = join(root, "config");
  const shellDir = join(root, "shell");
  const comfyDir = join(root, "output");
  const wishDir = join(root, "wish");
  const ompSessionsDir = join(root, "omp-sessions");
  await Promise.all([
    mkdir(telemetryDir, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(shellDir, { recursive: true }),
    mkdir(comfyDir, { recursive: true }),
    mkdir(wishDir, { recursive: true }),
    mkdir(ompSessionsDir, { recursive: true }),
  ]);

  const configPath = join(configDir, "config.json");
  const modelsPath = join(configDir, "models.yml");

  if ("telemetry" in spec) {
    if (spec.telemetry !== null && spec.telemetry !== undefined) {
      await writeFile(join(telemetryDir, "status.json"), serialize(spec.telemetry));
    }
  } else {
    await writeFile(join(telemetryDir, "status.json"), JSON.stringify(makeTelemetry()));
  }

  if ("config" in spec) {
    if (spec.config !== null && spec.config !== undefined) {
      await writeFile(configPath, serialize(spec.config));
    }
  } else {
    await writeFile(configPath, JSON.stringify(DEFAULT_CONFIG));
  }

  if ("models" in spec) {
    if (spec.models !== null && spec.models !== undefined) await writeFile(modelsPath, spec.models);
  } else {
    await writeFile(modelsPath, DEFAULT_MODELS_YAML);
  }

  const env = {
    TELEMETRY_DIR: telemetryDir,
    CONFIG_PATH: configPath,
    MODELS_PATH: modelsPath,
    SHELL_DIR: shellDir,
    COMFY_OUTPUT_DIR: comfyDir,
    WISH_SHELF_DIR: wishDir,
    OMP_SESSIONS_DIR: ompSessionsDir,
    OMP_SESSIONS_URL: "http://127.0.0.1:4317",
  };
  return { root, telemetryDir, configPath, modelsPath, env };
}

async function writeFileWithMtime(filePath: string, content: string, mtimeSeconds: number) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
  const date = new Date(mtimeSeconds * 1000);
  await utimes(filePath, date, date);
}

describe("model base URL resolution", () => {
  test("resolves provider/model and bare model ids", () => {
    const yaml = [
      "providers:",
      "  muse:",
      "    baseUrl: http://muse.local:8081/v1 # primary",
      "    api: openai-completions",
      "    models:",
      "      - id: Muse-A",
      "        name: Muse A",
      "        input:",
      "          - text",
      "          - image",
      '      - id: "Muse-B"',
      "  other:",
      '    baseUrl: "http://other.local:8080/v1" # fallback',
      "    models:",
      '      - id: "Solo-C"',
    ].join("\n");

    const providers = parseModelsYaml(yaml);
    expect(providers.map((provider) => provider.name)).toEqual(["muse", "other"]);
    expect(providers[0]!.models).toEqual(["Muse-A", "Muse-B"]);
    expect(providers[1]!.baseUrl).toBe("http://other.local:8080/v1");

    expect(resolveModelBaseUrl(yaml, "muse/Muse-A")).toBe("http://muse.local:8081/v1");
    expect(resolveModelBaseUrl(yaml, "Muse-B")).toBe("http://muse.local:8081/v1");
    expect(resolveModelBaseUrl(yaml, "other/Solo-C")).toBe("http://other.local:8080/v1");
    expect(resolveModelBaseUrl(yaml, "Solo-C")).toBe("http://other.local:8080/v1");
    expect(resolveModelBaseUrl(yaml, "muse/Solo-C")).toBeNull();
    expect(resolveModelBaseUrl(yaml, "Missing")).toBeNull();
    expect(resolveModelBaseUrl(yaml, null)).toBeNull();
  });
});

describe("bot state derivation", () => {
  test("reports a healthy bot with heartbeat age and uptime", () => {
    const bot = deriveBot(makeTelemetry(), "", NOW);
    expect(bot).toEqual({
      state: "up",
      reason: "Online",
      profile: { id: "ozbot", kind: "discord-public", model: CONFIGURED_MODEL },
      heartbeatAgeMs: 2_000,
      uptimeMs: 360_000,
      active: 1,
      totals: {
        received: 9,
        completed: 7,
        failed: 1,
        declined: 0,
        rateLimited: 1,
        deferred: 0,
        stopped: 0,
      },
      connector: "ready",
      phase: "online",
      lastSeenAt: NOW - 2_000,
    });
  });

  test("applies fresh, stale, and down heartbeat thresholds", () => {
    const atAge = (ageMs: number) => deriveBot(makeTelemetry({ updatedAt: NOW - ageMs }), "", NOW);

    expect(atAge(15_000).state).toBe("up");
    expect(atAge(15_001)).toMatchObject({ state: "stale", reason: "Heartbeat delayed" });
    expect(atAge(60_000)).toMatchObject({ state: "stale", reason: "Heartbeat delayed" });
    expect(atAge(60_001)).toMatchObject({ state: "down", reason: "Heartbeat stale" });
  });

  test("handles stopping, starting, degraded, invalidated, and missing telemetry", () => {
    expect(deriveBot(makeTelemetry({ phase: "stopping" }), "", NOW)).toMatchObject({
      state: "down",
      reason: "Stopped",
    });
    expect(deriveBot(makeTelemetry({ phase: "starting" }), "", NOW).state).toBe("starting");
    expect(deriveBot(makeTelemetry({ connector: "connecting" }), "", NOW).state).toBe("starting");
    expect(deriveBot(makeTelemetry({ connector: "reconnecting" }), "", NOW)).toMatchObject({
      state: "degraded",
      reason: "Connector reconnecting",
    });
    expect(deriveBot(makeTelemetry({ connector: "invalidated" }), "", NOW)).toMatchObject({
      state: "down",
      reason: "Discord session invalidated",
    });

    expect(deriveBot(null, "No telemetry yet", NOW)).toEqual({
      state: "unknown",
      reason: "No telemetry yet",
      profile: null,
      heartbeatAgeMs: null,
      uptimeMs: null,
      active: 0,
      totals: ZERO_TOTALS,
      connector: null,
      phase: null,
      lastSeenAt: null,
    });
  });
});

describe("overview assembly", () => {
  test("marks active requests lost when the bot is stale or down", async () => {
    const upWorkspace = await createWorkspace();
    const up = await buildOverview({
      env: upWorkspace.env,
      now: NOW,
      fetch: okFetch(),
      probeTimeoutMs: 100,
    });
    expect(up.bot.state).toBe("up");
    expect(up.requests[0]!.status).toBe("active");
    expect(up.requests[1]!.status).toBe("completed");

    const staleWorkspace = await createWorkspace({
      telemetry: makeTelemetry({ updatedAt: NOW - 20_000 }),
    });
    const stale = await buildOverview({
      env: staleWorkspace.env,
      now: NOW,
      fetch: okFetch(),
      probeTimeoutMs: 100,
    });
    expect(stale.bot.state).toBe("stale");
    expect(stale.requests[0]!.status).toBe("lost");

    const downWorkspace = await createWorkspace({
      telemetry: makeTelemetry({ phase: "stopping" }),
    });
    const down = await buildOverview({
      env: downWorkspace.env,
      now: NOW,
      fetch: okFetch(),
      probeTimeoutMs: 100,
    });
    expect(down.bot.state).toBe("down");
    expect(down.requests[0]!.status).toBe("lost");
  });

  test("reports unknown for corrupt, version-mismatched, and missing telemetry", async () => {
    const corruptWorkspace = await createWorkspace({ telemetry: '{"version":1,' });
    const corrupt = await buildOverview({
      env: corruptWorkspace.env,
      now: NOW,
      fetch: okFetch(),
      probeTimeoutMs: 100,
    });
    expect(corrupt.bot).toMatchObject({
      state: "unknown",
      reason: "Telemetry unreadable",
      profile: null,
      heartbeatAgeMs: null,
      uptimeMs: null,
      active: 0,
      lastSeenAt: null,
    });
    expect(corrupt.bot.totals).toEqual(ZERO_TOTALS);
    expect(corrupt.requests).toEqual([]);

    const versionWorkspace = await createWorkspace({
      telemetry: { ...makeTelemetry(), version: 2 },
    });
    const versioned = await buildOverview({
      env: versionWorkspace.env,
      now: NOW,
      fetch: okFetch(),
      probeTimeoutMs: 100,
    });
    expect(versioned.bot).toMatchObject({
      state: "unknown",
      reason: "Telemetry unreadable",
      active: 0,
    });
    expect(versioned.bot.totals).toEqual(ZERO_TOTALS);
    expect(versioned.requests).toEqual([]);

    const missingWorkspace = await createWorkspace({ telemetry: null });
    const missing = await buildOverview({
      env: missingWorkspace.env,
      now: NOW,
      fetch: okFetch(),
      probeTimeoutMs: 100,
    });
    expect(missing.bot).toMatchObject({
      state: "unknown",
      reason: "No telemetry yet",
      active: 0,
    });
    expect(missing.bot.totals).toEqual(ZERO_TOTALS);
    expect(missing.requests).toEqual([]);
  });

  test("probes fixed services, resolves the model, and keeps config private", async () => {
    const workspace = await createWorkspace();
    const urls: string[] = [];
    const recordingFetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }) as unknown as typeof fetch;

    const overview = await buildOverview({
      env: workspace.env,
      now: NOW,
      fetch: recordingFetch,
      probeTimeoutMs: 100,
    });

    expect(overview.services.map((service) => service.name)).toEqual(SERVICE_NAMES);
    expect(overview.services[0]).toMatchObject({
      name: "LLM",
      state: "online",
      target: "llm.local:8081",
    });
    expect(urls).toContain("http://llm.local:8081/v1/models");
    expect(overview.services[1]).toMatchObject({
      name: "ComfyUI",
      state: "online",
      target: "host.docker.internal:8188",
    });
    expect(urls).toContain("http://host.docker.internal:8188/system_stats");
    expect(overview.services[2]!.target).toBe("bridge.test:8189");
    expect(overview.services[3]!.target).toBe("searxng.test:8080");
    expect(overview.services[4]!.target).toBe("shell.test:8090");
    expect(overview.services[5]!.target).toBe("draw.test:8091");
    expect(overview.services[6]).toMatchObject({
      id: "persephone-web",
      name: "Persephone web",
      state: "online",
      target: "127.0.0.1:4317",
    });
    expect(urls).toContain("http://127.0.0.1:4317/api/v1/health");
    expect(overview.config).toEqual({
      profileId: "ozbot",
      kind: "discord-public",
      model: CONFIGURED_MODEL,
      guildCount: 2,
      roomCount: 3,
    });
    expect(overview.ompSessions).toMatchObject({
      link: "http://127.0.0.1:4317",
      state: "empty",
      items: [],
      total: 0,
    });

    const serialized = JSON.stringify(overview);
    expect(serialized).not.toContain("secret-persona-text");
    expect(serialized).not.toContain("SECRET_TOKEN_ENV");
    expect(serialized).not.toContain("SECRET_MODEL_KEY");
    expect(serialized).not.toContain("secret-mcp-value");
    expect(serialized).not.toContain("http://searxng.test:8080");
  });

  test("falls back to env URLs and reports unknown model when config is unreadable", async () => {
    const workspace = await createWorkspace({
      config: "{ broken",
      telemetry: makeTelemetry({
        profile: { id: "ozbot", kind: "discord-public", model: "missing-model" },
      }),
    });
    const urls: string[] = [];
    const recordingFetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const overview = await buildOverview({
      env: {
        ...workspace.env,
        COMFYUI_URL: "http://comfy.local:8188",
        SHELL_RUNNER_URL: "http://shell.local:9990",
        OMP_SESSIONS_PROBE_URL: "http://gateway.local:4317",
      },
      now: NOW,
      fetch: recordingFetch,
      probeTimeoutMs: 100,
    });

    expect(overview.config.error).toBeTruthy();
    expect(overview.config).toMatchObject({
      profileId: null,
      kind: null,
      model: null,
      guildCount: 0,
      roomCount: 0,
    });
    expect(overview.services.map((service) => service.name)).toEqual(SERVICE_NAMES);
    expect(overview.services[6]).toMatchObject({
      id: "persephone-web",
      name: "Persephone web",
      state: "online",
      target: "gateway.local:4317",
    });
    expect(urls).toContain("http://gateway.local:4317/api/v1/health");
    expect(overview.services[0]).toMatchObject({
      name: "LLM",
      state: "unknown",
      detail: "Model not in models.yml",
    });
    expect(overview.services[1]!.target).toBe("comfy.local:8188");
    expect(overview.services[4]!.target).toBe("shell.local:9990");
    expect(urls).toContain("http://comfy.local:8188/system_stats");
    expect(urls).toContain("http://shell.local:9990/health");
    expect(urls).toContain("http://searxng:8080/");
  });
});

describe("probeUrl", () => {
  test("classifies online, auth-required, HTTP failure, and network outcomes", async () => {
    const calls: Array<{ url: string; method: string | undefined }> = [];
    const fetchFor = (status: number, body: string) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method });
        return new Response(body, { status });
      }) as unknown as typeof fetch;

    const online = await probeUrl("http://comfy.local:8188/system_stats", {
      fetch: fetchFor(200, "{}"),
      timeoutMs: 100,
    });
    expect(online).toMatchObject({ state: "online", detail: "OK", target: "comfy.local:8188" });
    expect(online.latencyMs).toBeGreaterThanOrEqual(0);
    expect(calls[0]).toEqual({ url: "http://comfy.local:8188/system_stats", method: "GET" });

    const redirected = await probeUrl("http://comfy.local:8188/system_stats", {
      fetch: fetchFor(302, ""),
      timeoutMs: 100,
    });
    expect(redirected).toMatchObject({ state: "online", detail: "OK" });

    for (const status of [401, 403]) {
      const result = await probeUrl("http://comfy.local:8188/system_stats", {
        fetch: fetchFor(status, ""),
        timeoutMs: 100,
      });
      expect(result).toMatchObject({
        state: "degraded",
        detail: "Auth required",
        target: "comfy.local:8188",
      });
    }

    const detailed = await probeUrl("http://comfy.local:8188/system_stats", {
      fetch: fetchFor(503, JSON.stringify({ detail: "queue full" })),
      timeoutMs: 100,
    });
    expect(detailed).toMatchObject({ state: "offline", detail: "HTTP 503: queue full" });

    const plain = await probeUrl("http://comfy.local:8188/system_stats", {
      fetch: fetchFor(502, "bad gateway"),
      timeoutMs: 100,
    });
    expect(plain).toMatchObject({ state: "offline", detail: "HTTP 502" });

    const long = await probeUrl("http://comfy.local:8188/system_stats", {
      fetch: fetchFor(500, JSON.stringify({ detail: "x".repeat(200) })),
      timeoutMs: 100,
    });
    expect(long.state).toBe("offline");
    expect(long.detail.length).toBeLessThanOrEqual(120);
    expect(long.detail).toBe(`HTTP 500: ${"x".repeat(110)}`);

    const unreachable = await probeUrl("http://comfy.local:8188/system_stats", {
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
      timeoutMs: 100,
    });
    expect(unreachable).toMatchObject({
      state: "offline",
      detail: "Unreachable",
      target: "comfy.local:8188",
    });
  });

  test("reports timed out probes", async () => {
    const fetchHanging = ((_input: string | URL | Request, init?: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      const abort = () => {
        const error = new Error("aborted");
        error.name = "TimeoutError";
        reject(error);
      };
      const signal = init?.signal;
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      return promise;
    }) as unknown as typeof fetch;

    const result = await probeUrl("http://slow.local:9000/health", {
      fetch: fetchHanging,
      timeoutMs: 20,
    });
    expect(result).toMatchObject({
      state: "offline",
      detail: "Timed out",
      target: "slow.local:9000",
    });
  });
});

describe("file scanning", () => {
  test("orders newest first, keeps relative paths, skips deep files, and flags missing roots", async () => {
    const root = await createTempDir("scan-");
    const shellDir = join(root, "shell");
    const comfyDir = join(root, "output");
    const missingDir = join(root, "missing");
    await mkdir(shellDir, { recursive: true });
    await mkdir(comfyDir, { recursive: true });

    const base = 1_700_000_000;
    await writeFileWithMtime(join(shellDir, "old.txt"), "a", base);
    await writeFileWithMtime(join(shellDir, "mid.txt"), "bb", base + 100);
    await writeFileWithMtime(join(shellDir, "nested", "new.txt"), "ccc", base + 300);
    await writeFileWithMtime(join(shellDir, "d1", "d2", "d3", "d4", "d5", "d6", "deep.txt"), "deep", base + 900);
    await writeFileWithMtime(join(comfyDir, "other.txt"), "dddd", base + 200);

    const result = await scanFiles(
      [
        { id: "shell", label: "Shell workspace", dir: shellDir },
        { id: "comfyui", label: "ComfyUI output", dir: comfyDir },
        { id: "wish", label: "Wish shelf", dir: missingDir },
      ],
      { maxItems: 3 },
    );

    expect(result.total).toBe(4);
    expect(result.truncated).toBe(false);
    expect(result.items.map((item) => item.name)).toEqual(["new.txt", "other.txt", "mid.txt"]);
    expect(result.items[0]).toMatchObject({
      rootId: "shell",
      rootLabel: "Shell workspace",
      path: "nested/new.txt",
      sizeBytes: 3,
    });
    expect(result.items[1]).toMatchObject({
      rootId: "comfyui",
      rootLabel: "ComfyUI output",
      path: "other.txt",
      sizeBytes: 4,
    });
    expect(result.items[0]!.modifiedAt).toBeGreaterThan(result.items[1]!.modifiedAt);
    expect(result.roots).toEqual([
      { id: "shell", label: "Shell workspace", available: true, count: 3, truncated: false },
      { id: "comfyui", label: "ComfyUI output", available: true, count: 1, truncated: false },
      { id: "wish", label: "Wish shelf", available: false, count: 0, truncated: false },
    ]);
  });

  test("returns at most 60 newest files and marks the file cap as truncated", async () => {
    const root = await createTempDir("limit-");
    const shellDir = join(root, "shell");
    await mkdir(shellDir, { recursive: true });
    const base = 1_700_000_000;
    for (let index = 0; index < 65; index += 1) {
      const name = `file-${String(index).padStart(2, "0")}.txt`;
      await writeFileWithMtime(join(shellDir, name), "x", base + index * 60);
    }

    const all = await scanFiles([{ id: "shell", label: "Shell workspace", dir: shellDir }]);
    expect(all.total).toBe(65);
    expect(all.truncated).toBe(false);
    expect(all.items).toHaveLength(60);
    expect(all.items[0]!.name).toBe("file-64.txt");
    expect(all.items[59]!.name).toBe("file-05.txt");

    const capped = await scanFiles([{ id: "shell", label: "Shell workspace", dir: shellDir }], {
      maxFiles: 3,
    });
    expect(capped.total).toBe(3);
    expect(capped.truncated).toBe(true);
    expect(capped.roots[0]).toMatchObject({ available: true, count: 3, truncated: true });
    expect(capped.items).toHaveLength(3);
  });
});

describe("HTTP handler", () => {
  test("serves overview, health, and static assets with required headers", async () => {
    const workspace = await createWorkspace();
    const handler = createHandler({
      env: workspace.env,
      now: NOW,
      fetch: okFetch(),
      probeTimeoutMs: 100,
      cacheTtlMs: 2000,
    });

    const health = await handler(new Request("http://dashboard.local/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const overviewResponse = await handler(new Request("http://dashboard.local/api/overview"));
    expect(overviewResponse.status).toBe(200);
    expect(overviewResponse.headers.get("content-type")).toContain("application/json");
    expect(overviewResponse.headers.get("cache-control")).toBe("no-store");
    const overview = await overviewResponse.json();
    expect(overview.generatedAt).toBe(NOW);
    expect(overview.bot.state).toBe("up");
    expect(overview.services.map((service: { name: string }) => service.name)).toEqual(SERVICE_NAMES);
    expect(overview.services[0]).toMatchObject({
      name: "LLM",
      state: "online",
      target: "llm.local:8081",
    });
    expect(overview.config).toEqual({
      profileId: "ozbot",
      kind: "discord-public",
      model: CONFIGURED_MODEL,
      guildCount: 2,
      roomCount: 3,
    });
    expect(overview.files.roots.map((root: { id: string }) => root.id)).toEqual(["shell", "comfyui", "wish"]);
    expect(overview.requests).toHaveLength(2);
    expect(overview.requests[0].status).toBe("active");
    const serialized = JSON.stringify(overview);
    expect(serialized).not.toContain("secret-persona-text");
    expect(serialized).not.toContain("SECRET_TOKEN_ENV");
    expect(serialized).not.toContain("SECRET_MODEL_KEY");
    expect(serialized).not.toContain("secret-mcp-value");

    const page = await handler(new Request("http://dashboard.local/"));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toBe(
      "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self' http://127.0.0.1:4317; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect((await page.text()).length).toBeGreaterThan(0);

    const headPage = await handler(new Request("http://dashboard.local/", { method: "HEAD" }));
    expect(headPage.status).toBe(200);
    expect(headPage.headers.get("content-security-policy")).toBe(page.headers.get("content-security-policy"));
    expect(await headPage.text()).toBe("");

    const script = await handler(new Request("http://dashboard.local/app.js"));
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("javascript");
    expect(await script.text()).not.toBe("");

    const styles = await handler(new Request("http://dashboard.local/styles.css"));
    expect(styles.status).toBe(200);
    expect(styles.headers.get("content-type")).toContain("text/css");
    expect(await styles.text()).not.toBe("");
  });

  test("rejects unsupported methods and unknown paths", async () => {
    const workspace = await createWorkspace();
    const handler = createHandler({
      env: workspace.env,
      now: NOW,
      fetch: okFetch(),
      probeTimeoutMs: 100,
    });

    const post = await handler(new Request("http://dashboard.local/api/overview", { method: "POST" }));
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    expect(post.headers.get("cache-control")).toBe("no-store");

    const put = await handler(new Request("http://dashboard.local/", { method: "PUT" }));
    expect(put.status).toBe(405);

    const missing = await handler(new Request("http://dashboard.local/does-not-exist"));
    expect(missing.status).toBe(404);

    const headMissing = await handler(new Request("http://dashboard.local/does-not-exist", { method: "HEAD" }));
    expect(headMissing.status).toBe(404);
    expect(await headMissing.text()).toBe("");
  });

  test("caches overview for the TTL and deduplicates concurrent builds", async () => {
    const workspace = await createWorkspace();
    let calls = 0;
    let clock = NOW;
    const countingFetch = (async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const handler = createHandler({
      env: workspace.env,
      now: () => clock,
      fetch: countingFetch,
      probeTimeoutMs: 100,
      cacheTtlMs: 2000,
    });

    const [first, second] = await Promise.all([
      handler(new Request("http://dashboard.local/api/overview")),
      handler(new Request("http://dashboard.local/api/overview")),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(calls).toBe(7);
    expect((await first.json()).generatedAt).toBe(NOW);
    expect((await second.json()).generatedAt).toBe(NOW);

    const cached = await handler(new Request("http://dashboard.local/api/overview"));
    expect(cached.status).toBe(200);
    expect(calls).toBe(7);

    clock = NOW + 2500;
    const refreshed = await handler(new Request("http://dashboard.local/api/overview"));
    expect(refreshed.status).toBe(200);
    expect(calls).toBe(14);
    expect((await refreshed.json()).generatedAt).toBe(NOW + 2500);

    const nearEdge = await handler(new Request("http://dashboard.local/api/overview"));
    expect(nearEdge.status).toBe(200);
    expect(calls).toBe(14);
  });
});

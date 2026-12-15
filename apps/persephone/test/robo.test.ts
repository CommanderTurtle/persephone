import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { explain } from "../src/cli.ts";
import { planRobo, runRobo, setupRobo } from "../src/robo.ts";
import { checkRoboKeys } from "../src/robo/compose.ts";
import { checkWorkers, review } from "../src/setup.ts";
import { parseSettings } from "../src/settings.ts";

const base = {
  repo: "Example/Widgets",
  botLogin: "sample-bot",
  gitAuthorEmail: "sample@example.org",
  model: "demo/model",
  port: 9876,
  allowGithubWrites: true,
  allowCodeExecution: true,
  githubTokenEnv: "ROBO_FIXTURE_PAT",
  webhookSecretEnv: "ROBO_FIXTURE_WEB",
  proxyHmacEnv: "ROBO_FIXTURE_HMAC",
};
const secrets = {
  ROBO_FIXTURE_PAT: "fixture-one-pat-".repeat(3),
  ROBO_FIXTURE_WEB: "fixture-two-web-".repeat(3),
  ROBO_FIXTURE_HMAC: "fixture-three-hmac-".repeat(3),
  ROBO_OTHER_PAT: "fixture-four-pat-".repeat(3),
  ROBO_OTHER_WEB: "fixture-five-web-".repeat(3),
  ROBO_OTHER_HMAC: "fixture-six-hmac-".repeat(3),
  ROBO_FIXTURE_EXTRA: "unrelated-fixture-secret",
};
const original = Object.fromEntries(Object.keys(secrets).map((key) => [key, process.env[key]]));
let tmp: string;
let root: string;
let options: typeof base & { modelsFile: string };
beforeEach(() => {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "robo test "));
  root = join(tmp, "state");
  options = { ...base, modelsFile: join(tmp, "models.yml") };
  writeFileSync(options.modelsFile, "providers: {}\n", { mode: 0o600 });
  Object.assign(process.env, secrets);
});
afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

test("offline planning isolates profiles, repositories and state roots without reading secrets or creating files", () => {
  delete process.env.ROBO_FIXTURE_PAT;
  const plan = planRobo("north", options, root);
  expect(plan.repo).toBe("example/widgets");
  expect(plan.webhook).toBe("http://127.0.0.1:9876/webhook/github");
  expect(plan.project).toBe(planRobo("north", { ...options, repo: plan.repo }, root).project);
  expect(
    new Set([
      plan.project,
      planRobo("south", options, root).project,
      planRobo("north", { ...options, repo: "example/other" }, root).project,
      planRobo("north", options, join(tmp, "second")).project,
    ]).size,
  ).toBe(4);
  expect(existsSync(root)).toBe(false);
});

test("unsafe paths, direct credentials, implicit authority and arbitrary environment overrides are rejected", () => {
  for (const override of [
    { allowCodeExecution: undefined },
    { allowGithubWrites: false },
    { releaseSentinel: true },
    { githubToken: secrets.ROBO_FIXTURE_PAT },
    { env: { GITHUB_TOKEN: "x" } },
    { repo: "org/one,org/two" },
    { repo: "owner/.." },
    { repo: "https://example.com/org/name" },
    { botLogin: "@bot" },
    { gitAuthorName: "Example $GITHUB_TOKEN" },
    { maintainers: ["alice,bob"] },
    { reviewerBots: ["Sample-Bot[bot]"] },
    { reviewerBots: ["*@random"] },
    { prReviewSkipBots: ["alice,bob"] },
    { model: [] },
    { model: ["safe", "--help"] },
    { model: "one,,two" },
    { provider: "$GITHUB_TOKEN" },
    { eventRetryDelaysSeconds: [0] },
    { questionAutocloseHours: -1 },
    { taskTimeoutSeconds: 0 },
    { nativesCacheMaxBytes: -1 },
    { rateLimitContributor: 0.5 },
    { rateLimitUnlimited: ["*"] },
    { issueIndexSyncSeconds: null },
    { maxEventHistory: 999 },
    { nativesCacheEnabled: "false" },
    { maxConcurrency: 0 },
    { port: "9876" },
    { port: 65536 },
    { prReview: "true" },
    { thinking: "bad" },
    { modelsFile: "models.yml" },
    { modelsFile: join(root, "state.yml") },
    { modelsFile: join(tmp, "$DOLLAR.yml") },
    { image: "$ENV:dev" },
    { githubTokenEnv: "bad-name" },
    { proxyHmacEnv: base.githubTokenEnv },
  ]) {
    expect(() => planRobo("north", { ...options, ...override }, root)).toThrow();
  }
  expect(() => setupRobo("../north", options, root)).toThrow();
  expect(() => setupRobo("north", { ...options, modelsFile: join(tmp, "absent.yml") }, root)).toThrow();
  expect(existsSync(root)).toBe(false);
});

test("review policy belongs only to its worker; an adjacent profile keeps the image defaults", () => {
  const policy = {
    ...options,
    gitAuthorName: "Example Helper",
    prReview: true,
    prReviewSkipBots: ["@Mirror[bot]"],
    reviewerBots: ["CodeRabbitAI[bot]"],
    maintainers: ["Alice"],
    model: ["gateway/one", "gateway/two"],
    provider: "gateway",
    questionAutoclose: true,
    questionAutocloseHours: 2.5,
    rateLimitDefault: 0,
    rateLimitContributor: 8,
    rateLimitUnlimited: ["Bob"],
    rateLimitWindowSeconds: 600,
    taskTimeoutSeconds: 900,
    taskTimeoutHardGraceSeconds: 30,
    taskCompletionMaxReminders: 0,
    requestTimeoutSeconds: 60,
    maxEventHistory: 100000,
    eventMaxRetries: 2,
    eventRetryDelaysSeconds: [10, 120],
    issueIndexSyncSeconds: 0,
    nativesCacheEnabled: true,
    nativesCacheMaxEntriesPerRepo: 2,
    nativesCacheMaxBytes: 2147483648,
    nativesCacheGcIntervalSeconds: 450,
    reclaimWorkspaceCaches: false,
    questionAutocloseScanSeconds: 90,
  };
  const { profiles } = parseSettings(
    stringify({ profiles: [{ id: "north", kind: "robomp", options: policy }] }),
  );
  const profile = profiles[0]!;
  if (profile.kind !== "robomp") throw new Error("Expected RoboOMP profile");
  const plan = setupRobo(profile.id, profile.options, root);
  const summary = explain(profile, root);
  expect(summary).toMatchObject({
    project: plan.project,
    repository: "example/widgets",
    prReview: true,
    maintainers: ["alice"],
    overrides: { reviewerBots: ["coderabbitai[bot]"], prReviewSkipBots: ["mirror"] },
  });
  expect(JSON.stringify(summary)).not.toContain("ROBO_FIXTURE");
  const services = JSON.parse(readFileSync(plan.manifest, "utf8")).services;
  const worker = services.robomp.environment;
  expect(worker).toMatchObject({
    ROBOMP_MODEL: "gateway/one,gateway/two",
    ROBOMP_GIT_AUTHOR_NAME: "Example Helper",
    ROBOMP_PROVIDER: "gateway",
    ROBOMP_PR_REVIEW_ENABLED: "true",
    ROBOMP_PR_REVIEW_SKIP_BOTS: "mirror",
    ROBOMP_REVIEWER_BOTS: "coderabbitai[bot]",
    ROBOMP_MAINTAINER_LOGINS: "alice",
    ROBOMP_QUESTION_AUTOCLOSE_ENABLED: "true",
    ROBOMP_QUESTION_AUTOCLOSE_HOURS: "2.5",
    ROBOMP_RATE_LIMIT_DEFAULT: "0",
    ROBOMP_RATE_LIMIT_CONTRIBUTOR: "8",
    ROBOMP_RATE_LIMIT_UNLIMITED: "bob",
    ROBOMP_RATE_LIMIT_WINDOW_SECONDS: "600",
    ROBOMP_TASK_TIMEOUT_SECONDS: "900",
    ROBOMP_TASK_TIMEOUT_HARD_GRACE_SECONDS: "30",
    ROBOMP_TASK_COMPLETION_MAX_REMINDERS: "0",
    ROBOMP_REQUEST_TIMEOUT_SECONDS: "60",
    ROBOMP_MAX_EVENT_HISTORY: "100000",
    ROBOMP_EVENT_MAX_RETRIES: "2",
    ROBOMP_EVENT_RETRY_DELAYS_SECONDS: "10,120",
    ROBOMP_ISSUE_INDEX_SYNC_SECONDS: "0",
    ROBOMP_NATIVES_CACHE_ENABLED: "true",
    ROBOMP_NATIVES_CACHE_MAX_ENTRIES_PER_REPO: "2",
    ROBOMP_NATIVES_CACHE_MAX_BYTES: "2147483648",
    ROBOMP_NATIVES_CACHE_GC_INTERVAL_SECONDS: "450",
    ROBOMP_RECLAIM_WORKSPACE_CACHES: "false",
    ROBOMP_QUESTION_AUTOCLOSE_SCAN_SECONDS: "90",
  });
  expect(services["gh-proxy"].environment.ROBOMP_REVIEWER_BOTS).toBeUndefined();
  expect(planRobo("north", { ...options, model: "gateway/one, gateway/two" }, root).model).toBe(
    worker.ROBOMP_MODEL,
  );
  const other = setupRobo("south", southOptions(), root);
  const south = JSON.parse(readFileSync(other.manifest, "utf8")).services.robomp.environment;
  expect(south.ROBOMP_REVIEWER_BOTS).toBeUndefined();
  expect(south.ROBOMP_PR_REVIEW_ENABLED).toBe("false");
  expect(south.ROBOMP_PROVIDER).toBeUndefined();
  expect(south.ROBOMP_GIT_AUTHOR_NAME).toBe(options.botLogin);
  expect(south.ROBOMP_MODEL).toBe("demo/model");
});

function southOptions() {
  return {
    ...options,
    repo: "Example/Other",
    port: 9877,
    githubTokenEnv: "ROBO_OTHER_PAT",
    webhookSecretEnv: "ROBO_OTHER_WEB",
    proxyHmacEnv: "ROBO_OTHER_HMAC",
  };
}

test("the same GitHub bot may serve several repos; webhook and proxy credentials cannot cross roles", () => {
  const north = { kind: "robomp", id: "north", options } as const;
  const check = (overrides: Record<string, unknown> = {}) =>
    review([north, { kind: "robomp", id: "south", options: { ...southOptions(), ...overrides } }], root);
  const shared = check({ githubTokenEnv: base.githubTokenEnv });
  expect(() => checkRoboKeys(shared, "values")).not.toThrow();
  expect(() => check({ githubTokenEnv: base.githubTokenEnv, botLogin: "someone-else" })).toThrow("distinct");
  expect(() => check({ githubTokenEnv: base.webhookSecretEnv })).toThrow("distinct");
  expect(() => check({ proxyHmacEnv: base.githubTokenEnv })).toThrow("distinct");
  expect(() => check({ webhookSecretEnv: base.proxyHmacEnv })).toThrow("distinct");
  expect(() => check({ port: base.port })).toThrow("Duplicate listener");
  const separate = check({ botLogin: "someone-else" });
  process.env.ROBO_OTHER_PAT = secrets.ROBO_FIXTURE_PAT;
  expect(() => checkWorkers(separate, false)).toThrow("distinct");
  process.env.ROBO_OTHER_PAT = secrets.ROBO_OTHER_PAT;
  process.env.ROBO_OTHER_WEB = secrets.ROBO_FIXTURE_HMAC;
  expect(() => checkWorkers(separate, true)).toThrow("distinct");
  expect(() => checkRoboKeys([separate[0]!], "values")).not.toThrow();
  expect(existsSync(root)).toBeFalse();
});

test("batch serve checks every selected manifest before starting a single worker", () => {
  const north = setupRobo("north", options, root);
  const south = setupRobo("south", southOptions(), root);
  const drift = planRobo("south", { ...southOptions(), reviewerBots: ["other"] }, root);
  expect(() => checkWorkers([north, drift], true)).toThrow("setup");
  writeFileSync(join(dirname(south.manifest), "running"), south.project);
  expect(() => checkWorkers([north, south], true)).toThrow("locked");
  expect(existsSync(join(dirname(north.manifest), "running"))).toBeFalse();
});

test("setup does not follow an aliased state root, even when its children do not exist", () => {
  const outside = join(tmp, "elsewhere");
  mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, root, "junction");
  expect(() => setupRobo("north", options, join(root, "nested"))).toThrow();
  expect(existsSync(join(outside, "nested"))).toBe(false);
});

test("setup stages the stock two-service deployment, without mounting source, secrets or the host home", () => {
  const plan = setupRobo("north", options, root);
  expect(setupRobo("north", options, root)).toEqual(plan);
  const bytes = readFileSync(plan.manifest, "utf8");
  for (const secret of Object.values(secrets)) {
    expect(bytes + JSON.stringify(plan)).not.toContain(secret);
  }
  const spec = JSON.parse(bytes);
  expect(spec.name).toBe(plan.project);
  const { robomp: worker, "gh-proxy": proxy } = spec.services;
  expect(worker.command).toEqual(["python", "-m", "robomp", "serve"]);
  expect(proxy.command).toEqual(["python", "-m", "robomp.proxy", "serve"]);
  expect(worker.environment).toMatchObject({
    ROBOMP_REPO_ALLOWLIST: "example/widgets",
    ROBOMP_RELEASE_SENTINEL_ENABLED: "false",
    ROBOMP_PR_REVIEW_ENABLED: "false",
    ROBOMP_QUESTION_AUTOCLOSE_ENABLED: "false",
    ROBOMP_GH_PROXY_URL: "http://gh-proxy:8081",
    ROBOMP_OMP_COMMAND: "omp",
    PI_ROOT: "/pi",
  });
  expect(worker.environment.GITHUB_TOKEN).toBeUndefined();
  expect(proxy.environment.GITHUB_TOKEN).toContain("PERSEPHONE_GITHUB_PAT");
  expect(proxy.environment.GITHUB_WEBHOOK_SECRET).toBeUndefined();
  expect(proxy.environment.ROBOMP_GH_PROXY_HMAC_KEY).toBe(worker.environment.ROBOMP_GH_PROXY_HMAC_KEY);
  expect(worker.ports).toEqual(["127.0.0.1:9876:8080"]);
  expect(proxy.ports).toBeUndefined();
  expect(spec.networks.channel.internal).toBeTrue();
  expect(proxy.volumes).toEqual(["data:/data"]);
  expect(worker.volumes).toEqual([
    "data:/data",
    {
      type: "bind",
      read_only: true,
      bind: { create_host_path: false },
      source: options.modelsFile,
      target: "/srv/agent-home-stage/.omp/agent/models.yml",
    },
  ]);
});

const fake = (exitEarly = false, cleanupFailure = false) => [
  process.execPath,
  "--no-env-file",
  "-e",
  `
    const args = process.argv.slice(1);
    const env = process.env;
    const mode = args.includes("up") ? "up" : "down";
    const manifest = JSON.parse(await Bun.stdin.text());
    const report = {
      args, project: manifest.name, cwd: process.cwd(), disabled: env.COMPOSE_DISABLE_ENV_FILE,
      bounded: !Object.keys(env).some(k => k.startsWith("ROBO_")) && !env.DOCKER_HOST && !env.COMPOSE_FILE,
      secrets: [env.PERSEPHONE_GITHUB_PAT, env.PERSEPHONE_PROXY_HMAC, env.PERSEPHONE_WEBHOOK_SECRET]
        .map(value => value?.split("-")[1]),
    };
    require("node:fs").writeFileSync(mode + ".json", JSON.stringify(report));
    if (mode === "up") {
      if (${exitEarly}) process.exit(1);
      await Bun.sleep(4000);
    } else if (${cleanupFailure}) process.exit(1);
  `,
];

test("serve rejects setup drift, absent files and aliased keys before spawning", async () => {
  const signal = new AbortController().signal;
  const run = () => runRobo("north", options, root, signal, fake());
  await expect(run()).rejects.toThrow("setup");
  const plan = setupRobo("north", options, root);
  delete process.env.ROBO_FIXTURE_PAT;
  await expect(run()).rejects.toThrow("ROBO_FIXTURE_PAT");
  process.env.ROBO_FIXTURE_PAT = secrets.ROBO_FIXTURE_WEB;
  await expect(run()).rejects.toThrow("distinct");
  process.env.ROBO_FIXTURE_PAT = secrets.ROBO_FIXTURE_PAT;
  await expect(runRobo("north", { ...options, port: 9999 }, root, signal, fake())).rejects.toThrow("setup");
  writeFileSync(plan.manifest, "{}");
  await expect(run()).rejects.toThrow("setup");
  expect(existsSync(join(dirname(plan.manifest), "up.json"))).toBe(false);
});

async function waitForStart(cwd: string) {
  const report = join(cwd, "up.json");
  for (let i = 0; i < 200 && !existsSync(report); i++) await Bun.sleep(15);
  return JSON.parse(readFileSync(report, "utf8"));
}

test("simultaneous repositories launch with different keys and stop independently", async () => {
  const south = southOptions();
  const one = setupRobo("north", options, root);
  const two = setupRobo("south", south, root);
  const firstDir = dirname(one.manifest);
  const secondDir = dirname(two.manifest);
  const first = new AbortController();
  const second = new AbortController();
  const jobs = [
    runRobo("north", options, root, first.signal, fake()),
    runRobo("south", south, root, second.signal, fake()),
  ];
  try {
    const [a, b] = await Promise.all([waitForStart(firstDir), waitForStart(secondDir)]);
    expect(a).toMatchObject({ project: one.project, bounded: true, secrets: ["one", "three", "two"] });
    expect(b).toMatchObject({ project: two.project, bounded: true, secrets: ["four", "six", "five"] });
    first.abort();
    await jobs[0];
    expect(existsSync(join(firstDir, "running"))).toBeFalse();
    expect(existsSync(join(secondDir, "running"))).toBeTrue();
    expect(existsSync(join(secondDir, "down.json"))).toBeFalse();
  } finally {
    first.abort();
    second.abort();
    await Promise.all(jobs);
  }
  expect(existsSync(join(secondDir, "running"))).toBeFalse();
});

test("foreground serve constrains the real child environment, prevents duplicate ownership and drains on abort", async () => {
  const plan = setupRobo("north", options, root);
  const cwd = dirname(plan.manifest);
  const control = new AbortController();
  const serve = runRobo("north", options, root, control.signal, fake());
  try {
    const up = await waitForStart(cwd);
    expect(up).toMatchObject({
      project: plan.project,
      bounded: true,
      disabled: "1",
      secrets: ["one", "three", "two"],
    });
    expect(up.args).toEqual([
      "compose",
      "--project-name",
      plan.project,
      "--project-directory",
      cwd,
      "-f",
      "-",
      "up",
      "--no-build",
      "--pull",
      "never",
      "--abort-on-container-exit",
    ]);
    await expect(runRobo("north", options, root, control.signal, fake())).rejects.toThrow("locked");
    expect(() => setupRobo("north", { ...options, repo: "other/owner" }, root)).toThrow("running");
  } finally {
    control.abort();
    await serve;
  }
  const down = JSON.parse(readFileSync(join(cwd, "down.json"), "utf8"));
  expect(down.project).toBe(plan.project);
  expect(down.args.slice(-3)).toEqual(["down", "--timeout", "35"]);
  expect(existsSync(join(cwd, "running"))).toBe(false);
});

test("child exit triggers cleanup; failed cleanup keeps the ownership marker", async () => {
  const plan = setupRobo("north", options, root);
  const signal = new AbortController().signal;
  const marker = join(dirname(plan.manifest), "running");
  await expect(runRobo("north", options, root, signal, fake(true))).rejects.toThrow("unexpectedly");
  expect(existsSync(marker)).toBe(false);
  await expect(runRobo("north", options, root, signal, fake(true, true))).rejects.toThrow("cleanup");
  expect(readFileSync(marker, "utf8").trim()).toBe(plan.project);
});

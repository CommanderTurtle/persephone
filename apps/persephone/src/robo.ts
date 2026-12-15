import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { composeFile, supervise } from "./robo/compose.ts";
import { modelPool, policyKeys, workerPolicy } from "./robo/policy.ts";

type Options = Record<string, unknown>;
const keys = new Set([
  ...policyKeys,
  "repo",
  "botLogin",
  "gitAuthorName",
  "gitAuthorEmail",
  "port",
  "model",
  "modelsFile",
  "image",
  "githubTokenEnv",
  "webhookSecretEnv",
  "proxyHmacEnv",
  "allowGithubWrites",
  "allowCodeExecution",
  "maxConcurrency",
  "maintainers",
  "thinking",
  "prReview",
  "questionAutoclose",
]);
const login = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const envName = /^[A-Z_][A-Z0-9_]{0,95}$/;

function match(value: unknown, pattern: RegExp, field: string) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("Invalid RoboOMP " + field);
  return value;
}

function flag(value: unknown, field: string) {
  if (value !== undefined && typeof value !== "boolean") throw new Error("Invalid RoboOMP " + field);
  return value === true;
}

function integer(value: unknown, min: number, max: number, field: string) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error("Invalid RoboOMP " + field);
  }
  return value;
}

function absolute(value: unknown, field: string) {
  // Compose interpolates '$' even inside quoted strings. Never accept UNC mounts or drive-relative paths.
  const path = match(value, /^[^$\x00-\x1f]{1,4096}$/, field);
  if (!isAbsolute(path) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path))) {
    throw new Error("RoboOMP " + field + " must be an absolute local path");
  }
  return resolve(path);
}

/** Structural review only. No reads of the filesystem, credentials or Docker. */
export function planRobo(id: string, options: Options, root: string) {
  match(id, /^[a-z][a-z0-9-]{0,47}$/, "profile id");
  if (Object.keys(options).some((key) => !keys.has(key))) throw new Error("Unknown RoboOMP option");
  if (options.allowGithubWrites !== true || options.allowCodeExecution !== true) {
    throw new Error("RoboOMP requires explicit allowGithubWrites and allowCodeExecution");
  }
  const repo = match(options.repo, /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/i, "repo").toLowerCase();
  const [owner, name] = repo.split("/");
  if (!owner || !login.test(owner) || name === "." || name === "..") throw new Error("Invalid RoboOMP repo");
  const botLogin = match(options.botLogin, login, "botLogin").toLowerCase();
  const gitAuthorName =
    options.gitAuthorName === undefined
      ? botLogin
      : match(options.gitAuthorName, /^(?=\S)[^\x00-\x1f$<>\x7f]{1,128}$/u, "gitAuthorName").trimEnd();
  const gitAuthorEmail = match(
    options.gitAuthorEmail,
    /^[a-z0-9._+-]{1,64}@[a-z0-9.-]{1,190}$/i,
    "gitAuthorEmail",
  );
  const model = modelPool(options.model);
  const image = match(
    options.image === undefined ? "robomp:dev" : options.image,
    /^(?=.{1,255}$)[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::[\w][\w.-]{0,127}|@sha256:[a-f0-9]{64})$/,
    "image",
  );
  const port = integer(options.port, 1024, 65535, "port");
  const maxConcurrency = integer(
    options.maxConcurrency === undefined ? 1 : options.maxConcurrency,
    1,
    32,
    "maxConcurrency",
  );
  const thinking = match(
    options.thinking === undefined ? "high" : options.thinking,
    /^(off|low|medium|high|xhigh|max)$/,
    "thinking",
  );
  const entries = options.maintainers === undefined ? [] : options.maintainers;
  if (!Array.isArray(entries) || entries.length > 100) throw new Error("Invalid RoboOMP maintainers");
  const maintainers = entries.map((item) => match(item, login, "maintainers").toLowerCase());
  const githubTokenEnv = match(options.githubTokenEnv, envName, "githubTokenEnv");
  const webhookSecretEnv = match(options.webhookSecretEnv, envName, "webhookSecretEnv");
  const proxyHmacEnv = match(options.proxyHmacEnv, envName, "proxyHmacEnv");
  if (new Set([githubTokenEnv, webhookSecretEnv, proxyHmacEnv]).size !== 3) {
    throw new Error("Use three distinct RoboOMP secret references");
  }

  const state = absolute(root, "state root");
  const modelsFile = absolute(options.modelsFile, "modelsFile");
  const fromState = relative(state, modelsFile);
  if (
    state === parse(state).root ||
    !/\.ya?ml$/i.test(modelsFile) ||
    (!isAbsolute(fromState) && !/^\.\.[\\/]/.test(fromState))
  ) {
    throw new Error("Use private state and a separate model YAML file outside that state");
  }

  // Reusing a profile name for another repository must not replay the old queue.
  const key = JSON.stringify([process.platform === "win32" ? state.toLowerCase() : state, id, repo]);
  const project = "persephone-" + createHash("sha256").update(key).digest("hex").slice(0, 24);
  return {
    id,
    repo,
    project,
    image,
    port,
    webhook: "http://127.0.0.1:" + port + "/webhook/github",
    manifest: join(state, "robomp." + id, "compose.json"),
    modelsFile,
    botLogin,
    gitAuthorName,
    gitAuthorEmail,
    model,
    policy: workerPolicy(options, botLogin),
    thinking,
    maintainers,
    maxConcurrency,
    githubTokenEnv,
    webhookSecretEnv,
    proxyHmacEnv,
    prReview: flag(options.prReview, "prReview"),
    questionAutoclose: flag(options.questionAutoclose, "questionAutoclose"),
    allowGithubWrites: true,
    allowCodeExecution: true,
    releaseSentinel: false,
  };
}

export type RoboPlan = ReturnType<typeof planRobo>;

// Validate existing ancestors before creating any children. Recursive mkdir on a
// missing path below a junction would otherwise write outside the chosen tree.
function ensureDirectory(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    if (relative(path, realpathSync(path)) !== "") throw new Error("Use a canonical RoboOMP state path");
    return;
  }
  const parent = dirname(path);
  if (parent === path) throw new Error("Invalid RoboOMP state root");
  ensureDirectory(parent);
  mkdirSync(path, { mode: 0o700 });
}

export function checkRoboModels(plan: RoboPlan) {
  try {
    const info = lstatSync(plan.modelsFile);
    if (
      !info.isFile() ||
      info.size < 1 ||
      info.size > 1024 * 1024 ||
      relative(plan.modelsFile, realpathSync(plan.modelsFile)) !== "" ||
      (process.platform !== "win32" && info.mode & 0o022)
    )
      throw new Error();
  } catch {
    throw new Error("RoboOMP modelsFile must be a canonical, trusted, nonempty YAML file (max 1 MiB)");
  }
}

function checkPaths(plan: RoboPlan, create: boolean) {
  const directory = dirname(plan.manifest);
  checkRoboModels(plan);
  for (const path of [dirname(directory), directory]) {
    if (create) ensureDirectory(path);
    const dir = lstatSync(path);
    if (
      !dir.isDirectory() ||
      relative(path, realpathSync(path)) !== "" ||
      (process.platform !== "win32" && (dir.mode & 0o077 || dir.uid !== process.getuid?.()))
    ) {
      throw new Error("RoboOMP state must use private, canonical directories");
    }
  }
}

// Never store expanded credentials. Setup is local-only; it does not start or pull anything.
export function setupRobo(id: string, options: Options, root: string) {
  const plan = planRobo(id, options, root);
  checkPaths(plan, true);
  if (lstatSync(join(dirname(plan.manifest), "running"), { throwIfNoEntry: false })) {
    throw new Error("Stop the running RoboOMP profile before changing setup");
  }
  const temp = plan.manifest + "." + randomUUID();
  writeFileSync(temp, composeFile(plan), { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, plan.manifest);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  return plan;
}

export function preparedRobo(plan: RoboPlan) {
  const manifest = composeFile(plan);
  try {
    checkPaths(plan, false);
    const file = lstatSync(plan.manifest);
    if (
      !file.isFile() ||
      file.size !== Buffer.byteLength(manifest) ||
      readFileSync(plan.manifest, "utf8") !== manifest
    )
      throw new Error();
  } catch {
    throw new Error("Check modelsFile and run persephone setup for this RoboOMP profile before serving");
  }
  if (lstatSync(join(dirname(plan.manifest), "running"), { throwIfNoEntry: false }))
    throw new Error("RoboOMP profile locked; check its Compose project and running marker");
  return manifest;
}

export async function runRobo(
  id: string,
  options: Options,
  root: string,
  signal: AbortSignal,
  docker: readonly string[] = ["docker"],
): Promise<void> {
  if (signal.aborted) return;
  const plan = planRobo(id, options, root);
  // Serve the regenerated manifest on stdin, never a mutable file from disk.
  await supervise(plan, preparedRobo(plan), signal, docker);
}

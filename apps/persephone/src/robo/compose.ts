import { unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RoboPlan } from "../robo.ts";
import { workerEnvironment } from "./policy.ts";

const hmac = "${PERSEPHONE_PROXY_HMAC:?required}";
const health = (endpoint: string) => ({
  test: ["CMD", "curl", "-fsS", "http://127.0.0.1:" + endpoint],
  interval: "5s",
  timeout: "3s",
  retries: 12,
});

// Do not extend upstream's compose file: it has fixed container names, a wildcard
// host binding, development bind mounts and automatic .env interpolation.
export function composeFile(p: RoboPlan) {
  const service = {
    image: p.image,
    pull_policy: "never",
    security_opt: ["no-new-privileges:true"],
    stop_grace_period: "35s",
  };
  const paths = {
    ROBOMP_WORKSPACE_ROOT: "/data/workspaces",
    ROBOMP_SQLITE_PATH: "/data/robomp.sqlite",
    ROBOMP_LOG_DIR: "/data/logs",
  };
  return (
    JSON.stringify(
      {
        name: p.project,
        "x-persephone": {
          githubTokenEnv: p.githubTokenEnv,
          webhookSecretEnv: p.webhookSecretEnv,
          proxyHmacEnv: p.proxyHmacEnv,
        },
        services: {
          "gh-proxy": {
            ...service,
            command: ["python", "-m", "robomp.proxy", "serve"],
            healthcheck: health("8081/healthz"),
            networks: ["proxy", "channel"],
            volumes: ["data:/data"],
            environment: {
              ...paths,
              GITHUB_TOKEN: "${PERSEPHONE_GITHUB_PAT:?required}",
              ROBOMP_GH_PROXY_HMAC_KEY: hmac,
              ROBOMP_GH_PROXY_BIND_HOST: "0.0.0.0",
              ROBOMP_GH_PROXY_BIND_PORT: "8081",
              ROBOMP_MAX_CONCURRENCY: String(p.maxConcurrency),
            },
          },
          robomp: {
            ...service,
            command: ["python", "-m", "robomp", "serve"],
            depends_on: { "gh-proxy": { condition: "service_healthy" } },
            healthcheck: health("8080/readyz"),
            networks: ["worker", "channel"],
            extra_hosts: ["llm-gateway.internal:host-gateway"],
            ports: ["127.0.0.1:" + p.port + ":8080"],
            volumes: [
              "data:/data",
              {
                type: "bind",
                source: p.modelsFile,
                target: "/srv/agent-home-stage/.omp/agent/models.yml",
                read_only: true,
                bind: { create_host_path: false },
              },
            ],
            environment: {
              ...paths,
              // Official Dockerfile.robomp extends the self-contained pi-runtime image.
              PI_ROOT: "/pi",
              ROBOMP_OMP_COMMAND: "omp",
              ROBOMP_GH_PROXY_URL: "http://gh-proxy:8081",
              ROBOMP_GH_PROXY_HMAC_KEY: hmac,
              GITHUB_WEBHOOK_SECRET: "${PERSEPHONE_WEBHOOK_SECRET:?required}",
              ROBOMP_BIND_HOST: "0.0.0.0",
              ROBOMP_BIND_PORT: "8080",
              ROBOMP_REPO_ALLOWLIST: p.repo,
              ROBOMP_BOT_LOGIN: p.botLogin,
              ROBOMP_GIT_AUTHOR_NAME: p.gitAuthorName,
              ROBOMP_GIT_AUTHOR_EMAIL: p.gitAuthorEmail,
              ROBOMP_MODEL: p.model,
              ROBOMP_THINKING: p.thinking,
              ROBOMP_MAX_CONCURRENCY: String(p.maxConcurrency),
              ROBOMP_MAINTAINER_LOGINS: p.maintainers.join(","),
              ROBOMP_PR_REVIEW_ENABLED: String(p.prReview),
              ROBOMP_QUESTION_AUTOCLOSE_ENABLED: String(p.questionAutoclose),
              ...workerEnvironment(p.policy),
              ROBOMP_RELEASE_SENTINEL_ENABLED: "false",
            },
          },
        },
        networks: { worker: {}, proxy: {}, channel: { internal: true } },
        volumes: { data: {} },
      },
      null,
      2,
    ) + "\n"
  );
}

function secret(name: string, min: number) {
  const value = process.env[name];
  if (!value || value.length < min || value.length > 4096 || /[\s\x00-\x1f]/.test(value)) {
    throw new Error("Missing or invalid RoboOMP secret in " + name);
  }
  return value;
}

function credentials(plan: RoboPlan) {
  const pat = secret(plan.githubTokenEnv, 20);
  const webhook = secret(plan.webhookSecretEnv, 32);
  const proxy = secret(plan.proxyHmacEnv, 32);
  if (new Set([pat, webhook, proxy]).size !== 3) throw new Error("Use distinct RoboOMP secrets");
  return { pat, webhook, proxy };
}

// The same bot can serve multiple repositories. Only its PAT may be shared;
// webhook and proxy keys must not authenticate deliveries for another profile.
export function checkRoboKeys(plans: readonly RoboPlan[], mode: "references" | "values") {
  const identities = new Map<string, string>();
  for (const plan of plans) {
    const { pat, webhook, proxy } =
      mode === "values"
        ? credentials(plan)
        : { pat: plan.githubTokenEnv, webhook: plan.webhookSecretEnv, proxy: plan.proxyHmacEnv };
    if (identities.has(pat) && identities.get(pat) !== plan.botLogin)
      throw new Error("Use distinct RoboOMP credentials for different identities and roles");
    identities.set(pat, plan.botLogin);
    for (const key of [webhook, proxy]) {
      if (identities.has(key)) throw new Error("Use distinct webhook and HMAC secrets per RoboOMP instance");
      identities.set(key, "");
    }
  }
}

function environment(plan: RoboPlan, cwd: string) {
  const { pat, webhook, proxy } = credentials(plan);
  const env: Record<string, string> = {
    HOME: cwd,
    DOCKER_CONFIG: join(cwd, "docker"),
    COMPOSE_DISABLE_ENV_FILE: "1",
    PERSEPHONE_GITHUB_PAT: pat,
    PERSEPHONE_WEBHOOK_SECRET: webhook,
    PERSEPHONE_PROXY_HMAC: proxy,
  };
  // Use the local daemon, not an inherited remote context or credentials helper.
  for (const key of ["PATH", "SystemRoot", "ProgramFiles", "TEMP", "TMP"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

export async function supervise(
  plan: RoboPlan,
  manifest: string,
  signal: AbortSignal,
  docker: readonly string[],
) {
  const cwd = dirname(plan.manifest);
  const env = environment(plan, cwd);
  const args = [...docker, "compose", "--project-name", plan.project, "--project-directory", cwd, "-f", "-"];
  const compose = (...command: string[]) => {
    try {
      return Bun.spawn([...args, ...command], {
        cwd,
        env,
        stdin: Buffer.from(manifest),
        stdout: "ignore",
        stderr: "ignore",
      });
    } catch {
      throw new Error("Could not launch Docker Compose; check the local Docker CLI");
    }
  };
  // Never let one supervisor's shutdown stop another instance. A hard crash
  // leaves a visible lock; an administrator must reconcile the project first.
  const lock = join(cwd, "running");
  try {
    writeFileSync(lock, plan.project + "\n", { flag: "wx", mode: 0o600 });
  } catch {
    throw new Error("RoboOMP profile locked; check its Compose project and running marker");
  }
  let release = true;
  try {
    const child = compose("up", "--no-build", "--pull", "never", "--abort-on-container-exit");
    release = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function stop() {
      child.kill("SIGTERM");
      timer = setTimeout(() => child.kill("SIGKILL"), 40_000);
    }
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    try {
      await child.exited.catch(() => null);
    } finally {
      signal.removeEventListener("abort", stop);
      clearTimeout(timer);
    }
    // Terminating a Windows CLI process need not stop the containers.
    const down = compose("down", "--timeout", "35");
    const deadline = setTimeout(() => down.kill("SIGKILL"), 50_000);
    try {
      if ((await down.exited) !== 0) throw new Error("Check RoboOMP containers: Compose cleanup failed");
      release = true;
    } finally {
      clearTimeout(deadline);
    }
    if (!signal.aborted) {
      throw new Error(
        "RoboOMP stopped unexpectedly; verify the local image, Compose v2, model file and port",
      );
    }
  } finally {
    if (release) unlinkSync(lock);
  }
}

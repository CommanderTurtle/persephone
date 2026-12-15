import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { type Agent, type Profile, secret } from "./config.ts";
import type { Secret, Transport } from "./platform.ts";
import { bubblesFlags } from "./platforms/private-settings.ts";
import { bluebubbles } from "./platforms/bluebubbles.ts";
import { discord } from "./platforms/discord.ts";
import { discussions } from "./platforms/discussions.ts";
import { signal } from "./platforms/signal.ts";
import { slack } from "./platforms/slack.ts";
import { teams } from "./platforms/teams.ts";
import { checkRoboModels, planRobo, preparedRobo, type RoboPlan } from "./robo.ts";
import { checkRoboKeys } from "./robo/compose.ts";

export function transport(p: Agent, read: Secret): Transport {
  if (p.kind === "discord-public") return discord(p.discord, read, false);
  if (p.kind === "discussions") return discussions(p, read);
  if (p.transport.type === "discord") return discord(p.transport.options, read, p.direct);
  return { slack, signal, bluebubbles, teams }[p.transport.type](p.transport.options, read);
}

export function review(profiles: Profile[], root: string) {
  const ports = new Set<unknown>();
  const workers: RoboPlan[] = [];
  function reserve(port: unknown) {
    if (ports.has(port)) throw new Error("Duplicate listener port");
    ports.add(port);
  }
  for (const p of profiles) {
    if (p.kind === "robomp") {
      const r = planRobo(p.id, p.options, root);
      reserve(r.port);
      workers.push(r);
    } else {
      transport(p, () => "validation-only-placeholder");
      if (p.kind === "personal" && p.transport.type === "bluebubbles" && p.transport.options.hermes) {
        const flags = bubblesFlags.parse(p.transport.options.hermes);
        if (
          flags.inbound !== "poll" &&
          ["127.0.0.1", "[::1]", "localhost"].includes(new URL(String(p.transport.options.url)).hostname)
        )
          reserve(flags.webhook_port);
      }
      if (p.kind === "personal" && p.transport.type === "teams") reserve(p.transport.options.port ?? 3978);
    }
  }
  checkRoboKeys(workers, "references");
  return workers;
}

export function checkWorkers(workers: RoboPlan[], serving: boolean) {
  checkRoboKeys(workers, "values");
  // Catch a stale setup in any selected profile before another can go live.
  if (serving) workers.forEach(preparedRobo);
  else workers.forEach(checkRoboModels);
  if (workers.length && !Bun.which("docker")) throw new Error("Docker missing");
}

function inside(dir: string, target: string) {
  const rel = relative(dir, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export function check(p: Agent, root: string, configFile: string) {
  transport(p, secret);
  p.modelEnv.forEach(secret);
  if (p.gate?.keyEnv) secret(p.gate.keyEnv);
  if (p.kind === "discord-public" && p.computer) {
    if (p.computer.driver === "docker" && !Bun.which("docker"))
      throw new Error("The desktop requires Docker");
    if (p.computer.driver === "omarchy" && !Bun.which(p.computer.bridge))
      throw new Error("Missing Omarchy VM launcher");
  }
  const paths =
    p.kind === "personal" ? [p.cwd] : p.kind === "discussions" ? [p.tree] : Object.values(p.shelves);
  if (
    p.kind !== "personal" &&
    (paths.length || (p.kind === "discord-public" && p.memoryDays)) &&
    !Bun.which("rg")
  )
    throw new Error("Install ripgrep for shelf search");
  for (const path of paths) {
    if (!lstatSync(path).isDirectory() || relative(path, realpathSync(path)))
      throw new Error("Bad working directory or shelf");
    if (
      p.kind !== "personal" &&
      (inside(path, root) ||
        inside(root, path) ||
        inside(path, resolve(configFile)) ||
        inside(path, realpathSync(configFile)))
    )
      throw new Error("A public shelf must be separate from gateway state and configuration");
  }
}

#!/usr/bin/env bun
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { agent } from "./agent.ts";
// The wish app's machine-wide GPU handoff: while it is taken, a public profile answers its own way.
import { busy } from "../../ai/wish-upon-a-star/supervisor/state.ts";
import { prepare, runApp, type AppHandle } from "./apps.ts";
import { readManifest } from "./manifest.ts";
import { stringify } from "yaml";
import { Pairing } from "./pairing.ts";
import { parseProfiles, readSettings } from "./settings.ts";
import { secret, type Profile } from "./config.ts";
import { Gateway, split } from "./gateway.ts";
import { checkOmp } from "./launch.ts";
import { resolvedCommandNames } from "./platforms/public-commands.ts";
import { planRobo, runRobo, setupRobo } from "./robo.ts";
import { check, checkWorkers, review, transport } from "./setup.ts";
import { State } from "./state.ts";

const help = [
  "Persephone · foreground messaging gateway for your installed OMP",
  "Usage: persephone [--config FILE] COMMAND [PROFILE ...]",
  "",
  "  init                 create private YAML (or --config file.json); never overwrites",
  "  list                 show named profiles (no network or credentials)",
  "  plan [PROFILE ...]   explain grants and exposure, without loading keys",
  "  doctor [PROFILE ...] validate paths, required secrets and OMP version",
  "  pairing list ID      show pending and approved fingerprints",
  "  pairing approve ID CODE | pairing revoke ID FINGERPRINT",
  "  send ID              deliver stdin to configured home_channel",
  "  setup PROFILE        prepare one RoboOMP Compose file (never pulls or starts)",
  "  serve [NAME ...]     run the listed services, or every enabled one, until Ctrl+C",
  "  --config APP.yml serve   start one standalone Discord app (plan or doctor to check)",
  "  --config MANIFEST.json   serve every enabled service the manifest lists; NAME picks some",
  "  web [--dev-localhost] run the separate OMP Sessions web gateway; see web --help",
  "",
  "Examples: persephone plan helper   |   persephone serve personal helper",
  "Default: ~/.config/persephone/config.yaml (or legacy .json); see apps/persephone/README.md",
].join("\n");

export function explain(p: Profile, root: string) {
  if (p.kind === "robomp") {
    const r = planRobo(p.id, p.options, root);
    return {
      id: p.id,
      kind: p.kind,
      repository: r.repo,
      project: r.project,
      bot: r.botLogin,
      listener: r.webhook,
      workers: r.maxConcurrency,
      model: r.model,
      thinking: r.thinking,
      maintainers: r.maintainers,
      prReview: r.prReview,
      questionAutoclose: r.questionAutoclose,
      releaseSentinel: r.releaseSentinel,
      overrides: r.policy,
      permissions: ["execute repository code", "write through GitHub proxy"],
      image: r.image,
    };
  }
  const common = {
    id: p.id,
    kind: p.kind,
    model: p.model ?? "installed default",
    timeout: p.timeout,
    cooldown: p.cooldown,
    concurrency: p.concurrency,
    approvedSenders: p.allow?.length ?? "public",
    systemOne: !!p.gate,
    gateCategories: p.gate?.categories ? p.gate.categories.success : undefined,
  };
  if (p.kind === "personal")
    return {
      ...common,
      transport: p.transport.type,
      direct: p.direct,
      rooms: p.messaging?.allRooms ? "all" : p.rooms.length,
      ...(p.messaging
        ? {
            allowAllUsers: p.messaging.allUsers,
            unauthorizedDM: p.messaging.unauthorized_dm_behavior,
            homeConfigured: !!p.messaging.home,
            dmAdmins: p.messaging.allow_admin_from.length,
            groupAdmins: p.messaging.group_allow_admin_from.length,
            busyInputMode: p.messaging.busy_input_mode,
            allowedRoles:
              p.transport.type === "discord" ? p.transport.options.allowedRoles?.length : undefined,
          }
        : {}),
      access: p.access,
      gatedAccess: p.gate ? p.gatedAccess ?? p.access : undefined,
      selectedGateUsers: p.gateUsers?.length,
      sessionStore: p.sessionStore,
      subagents: p.access === "native-with-subagents",
      session: p.messaging
        ? {
            groupPerUser: p.messaging.group_sessions_per_user,
            threadPerUser: p.messaging.thread_sessions_per_user,
          }
        : "durable per sender and conversation",
    };
  return {
    ...common,
    session: "ephemeral",
    subagents: false,
    ...(p.kind === "discussions"
      ? { repository: p.repo, shelves: ["repo"], reply: true }
      : {
          rooms: p.rooms.length,
          shelves: Object.keys(p.shelves),
          retentionDays: p.memoryDays,
          reactions: p.reactions,
          cards: p.cards,
          drawings: p.drawings,
          animatedDrawings: p.drawings && !!Bun.which("avifenc"),
          computer: p.computer ? { ...p.computer, sharedScreenshots: true } : false,
          controllers: p.mcp ? { servers: p.mcp.only, builtinTools: p.mcp.tools } : false,
          slashCommands: p.slashCommands ? resolvedCommandNames(p.slashCommands) : [],
          rateWindow: p.limit ?? false,
        }),

  };
}

async function serve(
  selected: Profile[],
  root: string,
  omp: string,
  apps: AppHandle[] = [],
  telemetryDir?: string,
) {
  const stop = new AbortController();
  const halt = () => stop.abort();
  process.once("SIGINT", halt);
  process.once("SIGTERM", halt);
  const idle = () =>
    new Promise<void>((done) => {
      if (stop.signal.aborted) return done();
      stop.signal.addEventListener("abort", () => done(), { once: true });
    });
  // A public profile that names `renderBusy` asks the wish app's machine-wide handoff whether the GPU
  // is taken. A handoff directory this connector cannot read is not the connector's problem to fail
  // on: answer as if it were free, and say once, loudly, why the check is off.
  let renderProbe = true;
  const renderHeld = () => {
    try {
      return busy();
    } catch (e) {
      if (renderProbe)
        console.error("Not checking whether the image GPU is busy: " + (e instanceof Error ? e.message : String(e)));
      renderProbe = false;
      return false;
    }
  };
  const tasks = [
    ...selected.map(async (p) => {
    try {
      if (p.kind === "robomp") return await runRobo(p.id, p.options, root, stop.signal);
      const io = transport(p, secret);
      const state = new State(root, p);
      const pairs =
        p.kind === "personal" && p.messaging && !p.messaging.allUsers ? new Pairing(root, p) : undefined;
      const gateway = new Gateway(p, io, state, agent(omp, p, state, io), undefined, pairs, renderHeld, telemetryDir);
      await gateway.listen(stop.signal);
    } catch (e) {
      if (!stop.signal.aborted) {
        console.error(
          p.id +
            ": stopped unexpectedly (" +
            (e instanceof Error ? e.message : String(e)) +
            "). Check credentials, state ownership, profile locks and connector setup.",
        );
        process.exitCode = 1;
        halt();
      }
      }
    }),
    ...apps.map(async (a) => {
      try {
        const close = await a.start();
        console.log(a.name + " ready. Ctrl+C to stop.");
        await idle();
        await close();
      } catch (e) {
        if (!stop.signal.aborted) {
          // The application's own message already says what to check; adding the gateway's
          // guidance on top only repeats it behind a doubled period.
          console.error(a.name + ": stopped unexpectedly (" + (e instanceof Error ? e.message : String(e)) + ").");
          process.exitCode = 1;
          halt();
        }
      }
    }),
  ];
  await Promise.all(tasks);
  process.off("SIGINT", halt);
  process.off("SIGTERM", halt);
}

function defaultPath() {
  const dir = join(homedir(), ".config/persephone");
  const paths = ["config.yaml", "config.yml", "config.json"].map((name) => join(dir, name));
  const present = paths.filter((file) => lstatSync(file, { throwIfNoEntry: false }));
  if (present.length > 1) throw new Error("Multiple configuration files; select one with --config");
  return present[0] ?? paths[0]!;
}

function pairing(root: string, profiles: Profile[], args: string[]) {
  const [command, id, value] = args;
  const p = profiles.find((p) => p.id === id);
  if (
    p?.kind !== "personal" ||
    !p.messaging ||
    !command ||
    !["list", "approve", "revoke"].includes(command) ||
    (command === "list" ? args.length !== 2 : args.length !== 3)
  )
    throw new Error("Usage: pairing list ID | approve ID CODE | revoke ID FINGERPRINT");
  const pairs = new Pairing(root, p);
  try {
    if (command === "list") return console.log(JSON.stringify(pairs.list(), null, 2));
    if (command === "approve") {
      if (!pairs.approve(value!)) throw new Error("Invalid, locked or expired request");
      return console.log("Approved for " + p.id + " (" + p.access + ").");
    }
    if (!pairs.revoke(value!)) throw new Error("Unknown pairing fingerprint");
    return console.log("Pairing revoked.");
  } finally {
    pairs.close();
  }
}

async function deliver(p: Profile) {
  if (p.kind !== "personal" || !p.messaging?.home)
    throw new Error("Set home_channel on a messaging profile first");
  const io = transport(p, secret);
  if (!io.sendHome) throw new Error("Home delivery unavailable");
  if (process.stdin.isTTY) throw new Error("Pipe the message on stdin");
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 64000) throw new Error("Home delivery is limited to 64000 characters");
  }
  if (!text.trim()) throw new Error("No input");
  const signal = AbortSignal.timeout(60000);
  try {
    for (const chunk of split(text)) await io.sendHome(p.messaging.home, chunk, signal);
  } catch {
    throw new Error("Home delivery failed. Check before retrying; delivery may be partial.");
  }
}

export async function main(argv: string[]) {
  if (argv[0] === "web") {
    const { web } = await import("./web.ts");
    return web(argv.slice(1));
  }
  const {
    positionals: [command, ...names],
    values,
  } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { config: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (!command || values.help) return console.log(help);
  const path = resolve(values.config ?? defaultPath());
  if (command === "init" && !names.length) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const starter = {
      omp: "omp",
      profiles: [
        {
          id: "personal",
          kind: "personal",
          cwd: process.cwd(),
          sessionStore: "workspace",
          access: "chat",
          allow: ["YOUR_DISCORD_USER_ID"],
          direct: true,
          rooms: [],
          transport: { type: "discord", options: { tokenEnv: "PERSONAL_DISCORD_TOKEN" } },
        },
      ],
    };
    const contents = path.endsWith(".json")
      ? JSON.stringify(starter, null, 2) + "\n"
      : stringify({
          omp: "omp",
          persephone: { cwd: process.cwd(), access: "chat", sessionStore: "workspace" },
          platforms: {
            discord: {
              enabled: true,
              allowed_users: ["YOUR_DISCORD_USER_ID"],
              rooms: [],
              require_mention: true,
              auto_thread: true,
            },
          },
        });
    writeFileSync(path, contents, { flag: "wx", mode: 0o600 });
    console.log("Created " + path + ". Replace the placeholder sender before serving.");
    return;
  }
  if (
    !["list", "plan", "doctor", "setup", "serve", "pairing", "send"].includes(command) ||
    (command !== "pairing" && new Set(names).size !== names.length) ||
    (["setup", "send"].includes(command) && names.length !== 1)
  )
    throw new Error("Invalid command or profile selection; see --help");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new Error("Cannot read configuration file");
  }
  const settings = readSettings(raw);
  if (Object.hasOwn(settings, "app")) return runApp(settings, dirname(path), command, names);
  if (Object.hasOwn(settings, "services")) return runManifest(settings, path, command, names);
  const { profiles, omp, root = join(homedir(), ".local/state/persephone"), telemetryDir } = parseProfiles(settings);
  await run(
    profiles.map((profile) => ({ profile, file: path })),
    root,
    omp,
    command,
    names,
    [],
    telemetryDir,
  );
}
// A manifest names the services this machine serves and points at the file that defines each.
// Profile documents merge into one profile set, so the rules about unique ids, unique Discord
// credentials and one state root keep holding across files; an `app:` document joins as a service
// addressable by the name the manifest gave it. `enabled: false` leaves a service out of every
// command, which is how a bot sits out a day without its configuration moving.
async function runManifest(settings: Record<string, unknown>, file: string, command: string, names: string[]) {
  const manifest = readManifest(settings, file);
  const sources: { profile: Profile; file: string }[] = [];
  const apps: AppHandle[] = [];
  const claimed = new Map<string, string>();
  const claim = (id: string, owner: string) => {
    const prior = claimed.get(id);
    // A service may carry the name of the profile inside its own file; only a second owner is a
    // collision, since `serve NAME` would then have two things to start.
    if (prior && prior !== owner) throw new Error(owner + ": " + id + " is already used by " + prior);
    claimed.set(id, owner);
  };
  let root = manifest.root;
  let omp = manifest.omp;
  let telemetryDir: string | undefined;
  for (const service of manifest.services) {
    claim(service.name, service.name);
    if (!service.enabled) continue;
    let text: string;
    try {
      text = readFileSync(service.path, "utf8");
    } catch {
      throw new Error(service.name + ": cannot read " + service.path);
    }
    const document = readSettings(text);
    if (Object.hasOwn(document, "services"))
      throw new Error(service.name + ": a manifest cannot list another manifest");
    if (Object.hasOwn(document, "app")) {
      apps.push(await prepare(document, dirname(service.path), service.name));
      continue;
    }
    const parsed = parseProfiles(document);
    if (parsed.root) {
      if (root && root !== parsed.root)
        throw new Error(
          service.name + ": services served together need one state root (" + root + " and " + parsed.root + ")",
        );
      root = parsed.root;
    }
    if (parsed.telemetryDir) {
      if (telemetryDir && telemetryDir !== parsed.telemetryDir)
        throw new Error(
          service.name + ": services served together need one telemetry directory",
        );
      telemetryDir = parsed.telemetryDir;
    }
    // Compare declarations, never defaults: parseProfiles answers "omp" for a file that never
    // mentions the key, so a custom OMP beside a file that omits it would look like a conflict.
    if (Object.hasOwn(document, "omp")) {
      if (omp !== "omp" && omp !== parsed.omp)
        throw new Error(
          service.name + ": services served together need one OMP command (" + omp + " and " + parsed.omp + ")",
        );
      omp = parsed.omp;
    }
    for (const profile of parsed.profiles) {
      claim(profile.id, service.name);
      sources.push({ profile, file: service.path });
    }
  }
  await run(sources, root ?? join(homedir(), ".local/state/persephone"), omp, command, names, apps, telemetryDir);
}

// Messaging profiles and Discord applications are services here: a name on the command line picks
// from either, and one service failing stops the rest the way one profile already does today.
async function run(
  sources: { profile: Profile; file: string }[],
  root: string,
  omp: string,
  command: string,
  names: string[],
  apps: AppHandle[] = [],
  telemetryDir?: string,
) {
  const profiles = sources.map((s) => s.profile);
  const ids = new Set([...profiles.map((p) => p.id), ...apps.map((a) => a.name)]);
  if (names.length && !names.every((n) => ids.has(n))) throw new Error("Unknown profile");
  const picked = names.length ? sources.filter((s) => names.includes(s.profile.id)) : sources;
  const selected = picked.map((s) => s.profile);
  const chosen = names.length ? apps.filter((a) => names.includes(a.name)) : apps;
  if (command === "serve" && !selected.length && !chosen.length)
    throw new Error("Invalid command or profile selection; see --help");
  const workers = review(profiles, root);
  if (command === "pairing") return pairing(root, profiles, names);
  if (["send", "setup"].includes(command) && !selected.length)
    throw new Error(command + " needs a messaging profile, not a Discord application");
  if (command === "send") return deliver(selected[0]!);
  if (command === "list") {
    selected.forEach((p) => console.log(p.id + "\t" + p.kind));
    chosen.forEach((a) => console.log(a.name + "\tapp:" + a.app));
    return;
  }
  if (command === "plan")
    return console.log(
      JSON.stringify(
        [
          ...selected.map((p) => explain(p, root)),
          ...chosen.map((a) => ({ id: a.name, kind: "app", app: a.app })),
        ],
        null,
        2,
      ),
    );
  if (command === "setup") {
    const p = selected[0]!;
    if (p.kind !== "robomp") throw new Error("Only RoboOMP needs setup");
    setupRobo(p.id, p.options, root);
    return console.log("Prepared " + p.id + "; review with plan before serving.");
  }
  checkWorkers(names.length ? workers.filter((w) => names.includes(w.id)) : workers, command === "serve");
  const tokens = new Set<string>();
  for (const { profile: p, file } of picked) {
    if (p.kind === "robomp") continue;
    check(p, root, file);
    const bot =
      p.kind === "discord-public"
        ? p.discord
        : p.kind === "personal" && p.transport.type === "discord"
          ? p.transport.options
          : undefined;
    if (bot) {
      const token = secret(bot.tokenEnv);
      if (tokens.has(token)) throw new Error("Discord bots must not share credentials");
      tokens.add(token);
    }
  }
  chosen.forEach((a) => a.doctor());
  if (selected.some((p) => p.kind !== "robomp")) console.log("OMP " + checkOmp(omp));
  if (command === "doctor") return console.log("Local prerequisites OK. No connections attempted.");
  console.log(
    "Starting " + [...selected.map((p) => p.id), ...chosen.map((a) => a.name)].join(", ") + "; Ctrl+C to stop.",
  );
  await serve(selected, root, omp, chosen, telemetryDir);
}

if (import.meta.main) {
  if (process.platform !== "win32") process.umask(0o077);
  main(process.argv.slice(2)).catch((error) => {
    const safe = error instanceof Error && !("code" in error) && error.constructor === Error;
    console.error(
      safe ? error.message : "Check arguments, private file permissions and configuration. Use --help.",
    );
    process.exitCode = 1;
  });
}

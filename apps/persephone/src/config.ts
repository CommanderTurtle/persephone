import { isAbsolute } from "node:path";
import { personalDiscord } from "./platforms/discord-settings.ts";
import { z } from "zod";
import type { Message, Secret } from "./platform.ts";

const id = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const token = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);
const unique = (items: string[]) => items.length === new Set(items).size;
const exact = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((v) => v !== "*");
const ids = z.array(exact).min(1).refine(unique);
const path = z.string().refine(isAbsolute, "Use an absolute path");
const seconds = z.int().min(1).max(86400);
const url = z.url().refine((raw) => {
  const u = new URL(raw);
  return (
    !u.username &&
    !u.password &&
    !u.search &&
    !u.hash &&
    (u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(u.hostname)))
  );
});
const category = z.strictObject({ id, criteria: exact, instruction: exact.optional() });
const systemOne = z
  .strictObject({
    url,
    keyEnv: token.optional(),
    model: exact.default("jev-latest"),
    instructions: z.string().min(1).max(4000),
    // Only consulted without `categories`: with them, the chosen id is the verdict and this floor is
    // not consulted at all.
    minNoul: z.number().min(0).max(1).default(0.5),

    categories: z
      .strictObject({
        entries: z.array(category).min(2).max(32).refine((c) => unique(c.map((e) => e.id))),
        success: z.array(id).min(1).refine(unique),
      })
      .refine(
        (c) => c.success.every((s) => c.entries.some((e) => e.id === s)),
        "Every success category needs a matching entry",
      )
      .optional(),
    tones: z
      .array(z.strictObject({ id, criteria: exact, instruction: exact }))
      .max(16)
      .default([]),
  })
  .refine(
    (g) => g.tones.length !== 1 && unique(g.tones.map((t) => t.id)),
    "Use zero or at least two unique tones",
  );
const discord = z.strictObject({
  tokenEnv: token,
  guilds: ids.optional(),
  messageContent: z.boolean().default(false),
});
const model = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:/@+-]{0,250}$/);
const instruction = z.string().trim().min(1).max(16000);
const messaging = z.strictObject({
  busy_input_mode: z.enum(["queue", "steer", "interrupt"]).default("queue"),
  allow_admin_from: z.array(exact).default([]),
  group_allow_admin_from: z.array(exact).default([]),
  user_allowed_commands: z.array(z.string().regex(/^[\w-]+$/)).default([]),
  group_user_allowed_commands: z.array(z.string().regex(/^[\w-]+$/)).default([]),
  group_allow_from: z.array(exact).optional(),
  allRooms: z.boolean().default(false),
  allUsers: z.boolean().default(false),
  unauthorized_dm_behavior: z.enum(["ignore", "pair", "decline"]).default("pair"),
  unauthorized_dm_decline_message: z.string().trim().max(1800).default(""),
  group_sessions_per_user: z.boolean().default(true),
  thread_sessions_per_user: z.boolean().default(false),
  reset_triggers: z
    .array(z.string().regex(/^\/[\w-]{1,32}$/))
    .max(12)
    .default(["/new", "/reset"]),
  home: z.strictObject({ id: exact, threadId: exact.optional() }).optional(),
  allow_silence: z.boolean().default(false),
  channel_prompts: z.record(exact, instruction).default({}),
  channel_overrides: z
    .record(
      exact,
      z.strictObject({
        model: model.optional(),
        provider: z
          .string()
          .regex(/^[\w.-]+$/)
          .optional(),
        system_prompt: instruction.optional(),
        allow_silence: z.boolean().optional(),
      }),
    )
    .default({}),
  personalities: z.record(id, instruction).default({}),
  models: z.array(model).max(128).default([]),
});

const base = {
  id,
  persona: z.string().min(1).max(16000).default("You are Persephone. {{tone}}"),
  model: model.optional(),
  timeout: seconds.default(180),
  cooldown: seconds.default(60),
  modelEnv: z.array(token).refine(unique).default([]),
  concurrency: z.int().min(1).max(16).default(2),
  gate: systemOne.optional(),
};
const access = z.enum(["chat", "read-host", "edit-host", "native-with-subagents"]);
const personal = z
  .strictObject({
    ...base,
    kind: z.literal("personal"),
    cwd: path,
    sessionStore: z.enum(["private", "workspace"]).default("private"),
    access: access.default("chat"),
    gateUsers: ids.optional(),
    gatedAccess: access.optional(),
    allow: z.array(exact).refine(unique),
    messaging: messaging.optional(),
    rooms: z.array(exact).default([]),
    direct: z.boolean().default(true),
    transport: z.union([
      z.strictObject({ type: z.literal("discord"), options: personalDiscord }),
      z.strictObject({
        type: z.enum(["slack", "signal", "bluebubbles", "teams"]),
        options: z.record(z.string(), z.unknown()),
      }),
    ]),
  })
  .superRefine((p, ctx) => {
    if ((p.gateUsers || p.gatedAccess) && !p.gate)
      ctx.addIssue({ code: "custom", message: "Configure a gate before selecting gated senders or tools" });
    if (p.gatedAccess && access.options.indexOf(p.gatedAccess) > access.options.indexOf(p.access))
      ctx.addIssue({ code: "custom", message: "A gate may only reduce access" });
    if (
      !p.allow.length &&
      !p.messaging &&
      !(p.transport.type === "discord" && p.transport.options.allowedRoles?.length)
    )
      ctx.addIssue({ code: "custom", message: "Provide an allowlist" });
    if (p.messaging?.allUsers && p.access !== "chat")
      ctx.addIssue({ code: "custom", message: "Open access is limited to chat" });
    if (p.messaging?.allRooms && p.rooms.length)
      ctx.addIssue({ code: "custom", message: "Use either a room list or all rooms" });
  });
const dockerGuest = z.strictObject({
  driver: z.literal("docker"),
  image: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_./-]*(?::[\w.-]{1,128}|@sha256:[a-f0-9]{64})$/)
    .default("persephone-desktop:local"),
  network: z
    .string()
    .regex(/^(none|persephone-[a-z0-9-]{1,50})$/)
    .default("none"),
  runtime: z.enum(["default", "runsc"]).default("default"),
  allowGuestExecution: z.literal(true),
});
const computer = z.discriminatedUnion("driver", [
  dockerGuest,
  z.strictObject({
    driver: z.literal("omarchy"),
    bridge: path,
    allowGuestExecution: z.literal(true),
  }),
]);
// A controller profile keeps OMP's own MCP children and names its built-ins by hand,
// because --no-tools unloads MCP as well. mcp.env is for non-secret child configuration;
// credentials stay in modelEnv.
const mcpServer = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u);
// --tools filters built-ins only: naming an MCP tool there is accepted and ignored, because MCP
// arrives per server through mcp.only. Refuse the prefix instead of silently losing the intent.
const builtinTool = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/u)
  .refine((name) => !name.startsWith("mcp__"), "MCP tools arrive per server through mcp.only");
const baseEnv =
  /^(?:PATH|HOME|LANG|LC_ALL|TMPDIR|TMP|TEMP|USERPROFILE|APPDATA|LOCALAPPDATA|SystemRoot|WINDIR|PATHEXT|XDG_[A-Z_]+)$/u;
const mcp = z.strictObject({
  only: z.array(mcpServer).min(1).max(8).refine(unique),
  tools: z.array(builtinTool).max(24).refine(unique).default([]),
  passChannelId: z.boolean().default(false),
  env: z
    .record(
      z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,63}$/u)
        .refine((name) => !baseEnv.test(name), "The launcher owns base environment keys"),
      z.string().min(1).max(512).refine((value) => !/[\0\r\n]/u.test(value)),
    )
    .refine((env) => Object.keys(env).length <= 16, "mcp.env holds at most 16 entries")
    .optional(),
});
const slashName = z.string().regex(/^[a-z0-9_-]{1,32}$/);
const commandToggle = z.union([z.boolean(), slashName]);
const serviceUrl = z.url().refine((raw) => {
  const u = new URL(raw);
  return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
}, "Use an http or https URL without credentials");
const publicSlashCommands = z
  .strictObject({
    displayName: z.string().trim().min(1).max(64).optional(),
    modelsPath: path.optional(),
    services: z
      .strictObject({
        searxngUrl: serviceUrl.optional(),
        shellRunnerUrl: serviceUrl.optional(),
        comfyBridgeUrl: serviceUrl.optional(),
        drawRendererUrl: serviceUrl.optional(),
      })
      .optional(),
    commands: z.strictObject({
      help: commandToggle.optional(),
      model: commandToggle.optional(),
      status: commandToggle.optional(),
      ask: commandToggle.optional(),
      search: commandToggle.optional(),
      weather: commandToggle.optional(),
      draw: commandToggle.optional(),
      loras: commandToggle.optional(),
      workflow: commandToggle.optional(),
      imagine: commandToggle.optional(),
      upscale: commandToggle.optional(),
    }),
  })
  .superRefine((cfg, ctx) => {
    const seen = new Map<string, string>();
    for (const [key, value] of Object.entries(cfg.commands)) {
      if (!value) continue;
      const name = typeof value === "string" ? value : key;
      const prev = seen.get(name);
      if (prev) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate slash command name /${name} (${prev} and ${key})`,
          path: ["commands", key],
        });
      } else {
        seen.set(name, key);
      }
    }
  });
export type PublicSlashCommands = z.output<typeof publicSlashCommands>;
export type PublicCommandKey = keyof PublicSlashCommands["commands"];
const limit = z.strictObject({
  minutes: z.int().min(1).max(1440),
  maxPerWindow: z.int().min(1).max(1000),
});
const publicBot = z
  .strictObject({
    ...base,
    kind: z.literal("discord-public"),
    discord: discord.extend({
      guilds: ids,
      historyBackfill: z.boolean().default(false),
      historyBackfillLimit: z.int().min(0).max(100).default(50),
      // The connector only types when asked, and a public turn can run a minute, so this defaults on.
      typingIndicator: z.boolean().default(true),
      allowedBotIds: z.array(z.string().regex(/^[1-9]\d{0,19}$/)).max(100).optional(),
      includeAttachments: z.boolean().default(false),
    }),
    rooms: ids,
    allow: ids.optional(),

    shelves: z.record(id, path).default({}),
    memoryDays: z.int().min(0).max(365).default(0),
    reactions: z.boolean().default(true),
    cards: z.boolean().default(false),
    drawings: z.boolean().default(false),
    computer: computer.optional(),
    mcp: mcp.optional(),
    slashCommands: publicSlashCommands.optional(),
    limit: limit.optional(),
    // A second service on this machine — the wish bot's GPU handoff — stops the model this profile
    // answers from for the length of a render. While it has it, an addressed message is answered with
    // this sentence instead of a turn that could only fail, and the message is kept so the room can be
    // told a follow-up is needed; the same words from the same person are kept once, so a repeat does
    // not read as a second request. Absent, and this connector never asks what else is using the box.
    renderBusy: z.string().trim().min(1).max(1800).optional(),
  })
  .refine((p) => !Object.hasOwn(p.shelves, "discord"), "discord is reserved for channel memory");
const board = z.strictObject({
  ...base,
  kind: z.literal("discussions"),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  tree: path,
  tokenEnv: token,
  login: z.string().regex(/^[a-zA-Z0-9-]+(?:\[bot\])?$/),
  allow: ids.optional(),
  pollSeconds: seconds.min(15).default(60),
  reply: z.literal(true),
});
const robo = z.strictObject({ id, kind: z.literal("robomp"), options: z.record(z.string(), z.unknown()) });
export const config = z
  .strictObject({
    omp: z.string().min(1).default("omp"),
    root: path.optional(),
    telemetryDir: path.optional(),
    profiles: z.array(z.discriminatedUnion("kind", [personal, publicBot, board, robo])).min(1),
  })
  .superRefine(({ profiles }, ctx) => {
    const invalid = (message: string) => ctx.addIssue({ code: "custom", message });
    if (!unique(profiles.map((p) => p.id))) invalid("Use unique profile IDs");
    const bots = profiles.flatMap((p) => {
      if (p.kind === "discord-public") return [p.discord.tokenEnv];
      if (p.kind === "personal" && p.transport.type === "discord") return [p.transport.options.tokenEnv];
      return [];
    });
    if (!unique(bots)) invalid("Each Discord profile needs its own bot and token");
    const secrets = new Set<string>([
      "PERSEPHONE_TEAMS_CLIENT_SECRET",
      "SLACK_APP_TOKEN",
      "SLACK_BOT_TOKEN",
      "BLUEBUBBLES_PASSWORD",
    ]);
    function visit(value: unknown) {
      if (!value || typeof value !== "object") return;
      for (const [key, v] of Object.entries(value)) {
        if (key.endsWith("Env") && typeof v === "string") secrets.add(v);
        else visit(v);
      }
    }
    visit(profiles);
    for (const p of profiles) {
      if (p.kind === "robomp") continue;
      for (const name of p.modelEnv) {
        if (secrets.has(name) || !/^[A-Z0-9_]+_(API_KEY|API_TOKEN|ACCESS_TOKEN|AUTH_TOKEN)$/.test(name))
          invalid(
            "modelEnv is only for provider API credentials, never connector secrets or runtime overrides",
          );
      }
    }
  });
export type Config = z.output<typeof config>;
export type Profile = Config["profiles"][number];
export type Agent = Exclude<Profile, { kind: "robomp" }>;
export type Personal = Extract<Agent, { kind: "personal" }>;
export type Public = Extract<Agent, { kind: "discord-public" }>;
export type Board = Extract<Agent, { kind: "discussions" }>;
export type Discord = z.output<typeof discord>;
export const secret: Secret = (name) => {
  const value = process.env[name];
  if (!value?.trim() || /[\r\n\0]/.test(value))
    throw new Error("Missing or invalid environment variable: " + name);
  return value;
};

export function routed(p: Agent, m: Message): boolean {
  if (!m.id || !m.sender || !m.room || !m.text.trim() || m.text.length > 24000) return false;
  if (p.kind === "discussions") return !m.direct && m.addressed && m.room === p.repo;
  if (m.direct) return p.kind === "personal" && p.direct;
  const guilds =
    p.kind === "discord-public"
      ? p.discord.guilds
      : p.transport.type === "discord"
        ? p.transport.options.guilds
        : undefined;
  if (!m.addressed || (guilds && (!m.guild || !guilds.includes(m.guild)))) return false;
  if (p.rooms.includes(m.room)) return true;
  return (
    p.kind === "personal" &&
    (!!p.messaging?.allRooms || (p.transport.type === "discord" && !!m.thread && p.rooms.includes(m.thread)))
  );
}

export function admitted(p: Agent, m: Message): boolean {
  if (!routed(p, m)) return false;
  if (p.kind === "personal" && !m.direct && p.messaging?.group_allow_from)
    return listed(p.messaging.group_allow_from, m);
  if (!p.allow || p.allow.includes(m.sender)) return true;
  if (p.kind !== "personal") return false;
  if (p.messaging?.allUsers) return true;
  switch (p.transport.type) {
    case "discord":
      return (
        (m.direct ? !!p.transport.options.dmRoleAuthGuild : !!m.guild) &&
        !!p.transport.options.allowedRoles?.length &&
        m.roleGranted === true
      );
    case "signal":
      return !!m.senderAlt && p.allow.includes(m.senderAlt);
    default:
      return false;
  }
}

export function listed(users: string[], m: Message) {
  return users.includes(m.sender) || (!!m.senderAlt && users.includes(m.senderAlt));
}

export function needsGate(p: Personal, m: Message) {
  if (!p.gateUsers) return true;
  const trusted = (!m.direct && p.messaging?.group_allow_from) || p.allow;
  return listed(p.gateUsers, m) || !listed(trusted, m);
}

export function conversation(m: Message, p?: Agent) {
  const policy = p?.kind === "personal" && p.messaging;
  const shared =
    policy && !m.direct && !(m.thread ? policy.thread_sessions_per_user : policy.group_sessions_per_user);
  const scope = [m.guild ?? "", m.room, m.thread ?? "", shared ? null : m.sender];
  if (p?.kind === "personal" && p.gateUsers && needsGate(p, m)) scope.push("gated");
  return JSON.stringify(scope);
}

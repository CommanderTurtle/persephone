import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { z } from "zod";
import { config, type Config } from "./config.ts";
import { discordSettings } from "./platforms/discord-settings.ts";
import { privateSettings } from "./platforms/private-settings.ts";
import { teamsSettings } from "./platforms/teams-settings.ts";
import type { Options } from "./platform.ts";

type Env = Record<string, string | undefined>;
const transports = ["discord", "slack", "teams", "signal", "bluebubbles"] as const;
type Platform = (typeof transports)[number];
const forbidden = new Set(["__proto__", "constructor", "prototype"]);

function invalid(): never {
  throw new Error("Invalid mapping or identifier");
}
function mapping(v: unknown): Options {
  if (v === undefined) return {};
  if (!v || typeof v !== "object" || Array.isArray(v)) invalid();
  return { ...(v as Options) };
}

// Preserve snowflakes and the + on Signal numbers. Only plain data is accepted.
function yaml(raw: string): unknown {
  const doc = parseDocument(raw, { intAsBigInt: true, strict: true, logLevel: "silent" });
  if (doc.errors.length || doc.warnings.length) invalid();
  function read(node: unknown, depth: number): unknown {
    if (depth > 32) invalid();
    if (isScalar(node)) {
      const v = node.value;
      if (typeof v === "bigint") {
        if (!node.source || !/^[+-]?\d+$/.test(node.source)) invalid();
        return !Number.isSafeInteger(Number(v)) || node.source !== String(v) ? node.source : Number(v);
      }
      if (typeof v === "number" && !Number.isFinite(v)) invalid();
      return v;
    }
    if (isSeq(node)) return node.items.map((n) => read(n, depth + 1));
    if (isMap(node)) {
      const entries: Options = {};
      for (const pair of node.items) {
        if (!isScalar(pair.key)) invalid();
        const k = read(pair.key, depth + 1);
        if (typeof k !== "string" && typeof k !== "number") invalid();
        const key = String(k);
        if (forbidden.has(key) || key === "<<" || Object.hasOwn(entries, key)) invalid();
        entries[key] = read(pair.value, depth + 1);
      }
      return entries;
    }
    return invalid();
  }
  return read(doc.contents, 0);
}

function take(fields: Options, ...keys: string[]) {
  const present = keys.filter((k) => Object.hasOwn(fields, k));
  if (present.length > 1) invalid();
  const key = present[0];
  if (!key) return;
  const v = fields[key];
  delete fields[key];
  if (v === null) invalid();
  return v;
}

function flag(v: unknown, fallback = false) {
  if (v === undefined) return fallback;
  if (typeof v === "boolean") return v;
  if (typeof v !== "string" && typeof v !== "number") invalid();
  if (/^(true|1|yes|on)$/i.test(String(v))) return true;
  if (/^(false|0|no|off)$/i.test(String(v))) return false;
  return invalid();
}

function identifier(v: unknown) {
  if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  if (typeof v !== "string" || !v.trim() || /\$\{|[\r\n\0]/.test(v)) return invalid();
  return v.trim();
}

function ids(v: unknown, type: Platform) {
  if (v === undefined || v === "") return [];
  const items = typeof v === "string" ? v.split(",") : Array.isArray(v) ? v : [v];
  return items.map((item) => {
    const s = identifier(item);
    if (type === "discord") return s.replace(/^<[@#]!?(\d+)>$|^user:(\d+)$/, "$1$2");
    if (type === "teams" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(s)) return s.toLowerCase();
    return s;
  });
}

function home(type: Platform, v: unknown) {
  if (v === undefined || v === "") return;
  if (typeof v !== "object") return { id: identifier(v) };
  const { platform, chat_id, name: _, thread_id, ...unknown } = mapping(v);
  if ((platform !== undefined && platform !== type) || Object.keys(unknown).length) invalid();
  return { id: identifier(chat_id), threadId: thread_id == null ? undefined : identifier(thread_id) };
}
const controls = [
  "busy_input_mode",
  "unauthorized_dm_behavior",
  "unauthorized_dm_decline_message",
  "thread_sessions_per_user",
  "group_sessions_per_user",
  "reset_triggers",
  "allow_silence",
  "personalities",
  "models",
];
function policy(source: Options) {
  const result: Options = {};
  for (const k of controls) {
    const v = take(source, k);
    if (v !== undefined) result[k] = v;
  }
  return result;
}
function credentials(fields: Options) {
  for (const [from, to] of Object.entries({
    token: "tokenEnv",
    api_key: "apiKeyEnv",
    password: "passwordEnv",
    app_token: "appTokenEnv",
    bot_token: "botTokenEnv",
    client_secret: "clientSecretEnv",
  })) {
    const raw = take(fields, from);
    if (raw === undefined) continue;
    const name = typeof raw === "string" && raw.match(/^\$\{([A-Z_][A-Z0-9_]*)\}$/)?.[1];
    if (!name || Object.hasOwn(fields, to)) invalid();
    fields[to] = name;
  }
}
function platformProfile(type: Platform, input: unknown, common: Options, defaults: Options, env: Env) {
  const fields = mapping(input);
  if (!flag(take(fields, "enabled"), true)) return;
  const extra = mapping(take(fields, "extra"));
  if (Object.keys(extra).some((key) => Object.hasOwn(fields, key))) invalid();
  Object.assign(fields, extra);
  const prefix = type.toUpperCase() + "_";
  const allowed = take(fields, "allowed_users", "allow_from");
  const users = new Set([
    ...ids(allowed ?? env[prefix + "ALLOWED_USERS"], type),
    ...ids(env.GATEWAY_ALLOWED_USERS, type),
  ]);
  const wildcard = users.delete("*");
  const allow = [...users];
  const channels =
    take(fields, "allowed_channels", "allowed_chats", "rooms") ?? env[prefix + "ALLOWED_CHANNELS"];
  const rooms = ids(channels, type).map((room) => (type === "signal" ? room.replace(/^group:/, "") : room));
  const explicitHome = take(fields, "home_channel");
  const destination = home(type, explicitHome ?? env[prefix + "HOME_CHANNEL"]);
  const thread = env[prefix + "HOME_CHANNEL_THREAD_ID"];
  const explicitAll = take(fields, "allow_all_users") ?? env[prefix + "ALLOW_ALL_USERS"];
  const allUsers = wildcard || flag(explicitAll, !allow.length && flag(env.GATEWAY_ALLOW_ALL_USERS));
  const local = mapping(take(fields, "persephone"));
  const gateUsers = local.gateUsers ?? defaults.gateUsers;
  const group = take(fields, "group_allow_from");
  const commands = (field: string) => ids(take(fields, field), type).map((key) => key.replace(/^\/+/, "").toLowerCase());
  const p = {
    id: type,
    cwd: process.cwd(),
    ...defaults,
    ...local,
    ...(gateUsers !== undefined ? { gateUsers: ids(gateUsers, type) } : {}),
    kind: "personal",
    direct: flag(take(fields, "direct"), true),
    allow,
    rooms,
    messaging: {
      ...common,
      ...policy(fields),
      allow_admin_from: ids(take(fields, "allow_admin_from"), type),
      group_allow_admin_from: ids(take(fields, "group_allow_admin_from"), type),
      user_allowed_commands: commands("user_allowed_commands"),
      group_user_allowed_commands: commands("group_user_allowed_commands"),
      ...(group !== undefined ? { group_allow_from: ids(group, type) } : {}),
      allUsers,
      allRooms: channels === undefined || channels === "",
      home:
        destination && !explicitHome && thread
          ? { ...destination, threadId: identifier(thread) }
          : destination,
      channel_overrides: take(fields, "channel_overrides"),
      channel_prompts: take(fields, "channel_prompts"),
    },
  };
  credentials(fields);
  const options =
    type === "teams"
      ? teamsSettings(fields, env)
      : type === "discord"
        ? discordSettings(fields, env)
        : privateSettings(type, fields, env);
  return { ...p, transport: { type, options } };
}

export function readSettings(raw: string): Options {
  try {
    if (raw.length > 1024 * 1024) invalid();
    return mapping(yaml(raw));
  } catch {
    throw new Error("Cannot read configuration YAML/JSON. Use unique keys and plain data.");
  }
}

export function parseSettings(raw: string, env: Env = process.env): Config {
  return parseProfiles(readSettings(raw), env);
}

export function parseProfiles(input: Options, env: Env = process.env): Config {
  const profiles = take(input, "profiles") ?? [];
  if (!Array.isArray(profiles)) throw new Error("Expected a profiles list");
  const defaults = mapping(take(input, "persephone"));
  const gateway = mapping(take(input, "gateway"));
  const platforms = mapping(take(input, "platforms"));
  const nestedPlatforms = mapping(take(gateway, "platforms"));
  if (Object.keys(nestedPlatforms).some((name) => Object.hasOwn(platforms, name)))
    throw new Error("Duplicate platform settings");
  Object.assign(platforms, nestedPlatforms);
  const shared = { ...policy(input), ...policy(gateway) };
  if (Object.keys(gateway).length) throw new Error("Unsupported gateway setting");
  for (const type of transports) {
    const native = take(input, type);
    const nested = take(platforms, type);
    if (native === undefined && nested === undefined) continue;
    try {
      if (native !== undefined && nested !== undefined) invalid();
      const p = platformProfile(type, native ?? nested, shared, defaults, env);
      if (p) profiles.push(p);
    } catch (cause) {
      // Paths, never values: an inline credential that failed to interpolate must not be
      // echoed back through the launcher.
      const detail =
        cause instanceof z.ZodError
          ? "check " + [...new Set(cause.issues.map((i) => i.path.join(".") || type))].join(", ")
          : cause instanceof Error && cause.message
            ? cause.message
            : "check fields, IDs and environment references";
      throw new Error("Invalid " + type + " settings. " + detail + ".");
    }
  }
  if (Object.keys(platforms).length) throw new Error("Unsupported messaging platform");
  const parsed = config.safeParse({ ...input, profiles });
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.slice(0, 3).join(".") || "profile policy");
    throw new Error("Invalid configuration: " + [...new Set(fields)].join(", "));
  }
  return parsed.data;
}

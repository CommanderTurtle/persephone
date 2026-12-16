import { z } from "zod";
import type { Options } from "../platform.ts";
import { origin } from "./private.ts";

type Environment = Record<string, string | undefined>;
type Platform = "slack" | "signal" | "bluebubbles";
const flag = z.union([z.boolean(), z.stringbool()]);
const item = z.string().trim().min(1).max(512);
const name = z.string().regex(/^[A-Z_][A-Z_0-9]{0,127}$/);
const list = z.preprocess((raw) => {
  if (typeof raw !== "string") return raw;
  if (raw.trimStart().startsWith("[")) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}, z.array(item).max(4096));
const reply = z.enum(["off", "first", "all"]).default("first");
const patterns = list.pipe(z.array(item).max(32));
const prompts = z.array(z.strictObject({ title: item.max(75), message: item })).max(4);
export const slackFlags = z.strictObject({
  require_mention: flag.default(true),
  strict_mention: flag.default(false),
  thread_require_mention: flag.default(false),
  thread_followup_silence: flag.default(false),
  ignore_other_user_mentions: flag.default(false),
  disable_dms: flag.default(false),
  mention_patterns: patterns.default([]),
  free_response_channels: list.default([]),
  require_mention_channels: list.default([]),
  ignored_channels: list.default([]),
  api_human_users: list.default([]),
  allow_bots: z.enum(["none", "mentions", "all"]).default("none"),
  reply_to_mode: reply,
  reply_in_thread: flag.default(true),
  reply_broadcast: flag.default(false),
  dm_top_level_threads_as_sessions: flag.default(true),
  reactions: flag.default(true),
  reaction_triggers: z
    .preprocess(
      (raw) => {
        if (typeof raw === "string") {
          if (/^(?:false|no|0|off)$/i.test(raw)) return false;
          if (/^(?:true|yes|1|on|all|\*)$/i.test(raw)) return true;
        }
        return raw;
      },
      z.union([z.boolean(), list]),
    )
    .optional(),
  unfurl_media: flag.optional(),
  unfurl_links: flag.optional(),
  typing_status_text: item.max(100).default("is thinking..."),
  typing_indicator: flag.default(true),
  rich_blocks: flag.default(false),
  feedback_buttons: z.literal(false).optional(),
  native_task_cards: z.literal(false).optional(),
  cron_continuable_surface: z.literal("thread").optional(),
  assistant_thread_titles: flag.default(true),
  suggested_prompts: z.union([prompts, z.strictObject({ title: item.max(75), prompts })]).optional(),
});
export const signalFlags = z.strictObject({
  account_uuid: z.string().regex(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i).optional(),
  group_allowed_users: list.default([]),
  ignore_stories: flag.default(true),
  typing_indicator: flag.default(true),
  require_mention: flag.default(false),
  reactions: flag.default(true),
  reply_to_mode: reply,
});
export const bubblesFlags = z.strictObject({
  require_mention: flag.default(false),
  mention_patterns: patterns.default([String.raw`(?<![\w@])@?hermes(?:\s+agent)?\b[,:\-]?`]),
  send_read_receipts: flag.default(true),
  typing_indicator: flag.default(true),
  reply_to_mode: reply,
  webhook_host: z.enum(["127.0.0.1", "::1", "localhost"]).default("127.0.0.1"),
  webhook_port: z.coerce.number().int().min(1).max(65535).default(8645),
  webhook_path: z
    .string()
    .regex(/^\/?[\w-]+(?:\/[\w-]+)*$/)
    .default("/bluebubbles-webhook"),
  inbound: z.enum(["webhook", "poll"]).optional(),
});

function overrides(type: Platform, fields: Options, env: Environment, keys: string[]) {
  const result = { ...fields };
  for (const key of keys) {
    const value = env[(type + "_" + key).toUpperCase()]?.trim();
    if (value) result[key] = value;
  }
  return result;
}

export function privateSettings(type: Platform, fields: Options, env: Environment): Options {
  // Never dereference credentials here: plans, hashes and parse errors must not contain their values.
  try {
    if (type === "slack") {
      const { appTokenEnv, botTokenEnv, tokenEnv, ...flags } = fields;
      if (tokenEnv !== undefined && botTokenEnv !== undefined) throw new Error();
      return {
        appTokenEnv: name.parse(appTokenEnv ?? "SLACK_APP_TOKEN"),
        botTokenEnv: name.parse(botTokenEnv ?? tokenEnv ?? "SLACK_BOT_TOKEN"),
        hermes: slackFlags.parse(overrides(type, flags, env, Object.keys(slackFlags.shape))),
      };
    }
    if (type === "signal") {
      const { account, http_url, mention, ...flags } = overrides(type, fields, env, [
        "account",
        "http_url",
        ...Object.keys(signalFlags.shape),
      ]);
      return {
        account: z
          .string()
          .regex(/^\+[1-9]\d{6,14}$/)
          .parse(account),
        url: origin(http_url, 8080),
        ...(mention === undefined ? {} : { mention }),
        hermes: signalFlags.parse(flags),
      };
    }
    const { passwordEnv, server_url, poll_ms, mention, ...flags } = overrides(type, fields, env, [
      "server_url",
      ...Object.keys(bubblesFlags.shape),
    ]);
    return {
      passwordEnv: name.parse(passwordEnv ?? "BLUEBUBBLES_PASSWORD"),
      url: origin(server_url, 1234),
      ...(poll_ms === undefined ? {} : { pollMs: poll_ms }),
      ...(mention === undefined ? {} : { mention }),
      hermes: bubblesFlags.parse(flags),
    };
  } catch {
    throw new Error(
      "Invalid " + type + " messaging setting; check platform keys, types and environment names",
    );
  }
}

export function mentions(patterns: string[]) {
  try {
    return patterns.map((pattern) => new RegExp(pattern.replace(/^\(\?i\)/, ""), "iu"));
  } catch {
    throw new Error("Invalid mention_patterns expression");
  }
}

export function replyChunk(mode: "off" | "first" | "all", index = 0) {
  return mode === "all" || (mode === "first" && index === 0);
}

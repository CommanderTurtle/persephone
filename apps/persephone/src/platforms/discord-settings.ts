import { z } from "zod";

const snowflake = z.string().regex(/^[1-9]\d{0,19}$/);
const channelList = z.array(z.union([snowflake, z.literal("*")])).max(1000);
const mentionPolicy = z.strictObject({
  everyone: z.boolean(),
  roles: z.boolean(),
  users: z.boolean(),
  replied_user: z.boolean(),
});

// Only the Hermes reader supplies the new defaults. Existing JSON and the
// separate public connector must not silently gain intents, pings, or threads.
export const personalDiscord = z
  .strictObject({
    tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
    guilds: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(512)
          .refine((id) => id !== "*"),
      )
      .min(1)
      .refine((ids) => ids.length === new Set(ids).size)
      .optional(),
    messageContent: z.boolean().default(false),
    commandSyncPolicy: z.enum(["safe", "off", "bulk"]).optional(),
    requireMention: z.boolean().optional(),
    threadRequireMention: z.boolean().optional(),
    ignoreNoMention: z.boolean().optional(),
    freeResponseChannels: channelList.optional(),
    ignoredChannels: channelList.optional(),
    noThreadChannels: channelList.optional(),
    autoThread: z.boolean().optional(),
    freeResponseAutoThread: z.boolean().optional(),
    allowedRoles: z.array(snowflake).max(1000).optional(),
    dmRoleAuthGuild: snowflake.optional(),
    allowBots: z.enum(["none", "mentions", "all"]).optional(),
    allowedBotIds: z.array(snowflake).max(100).optional(),
    botsRequireInlineMention: z.boolean().optional(),
    includeAttachments: z.boolean().optional(),
    reactions: z.boolean().optional(),
    typingIndicator: z.boolean().optional(),
    historyBackfill: z.boolean().optional(),
    historyBackfillLimit: z.int().min(0).max(100).optional(),
    replyToMode: z.enum(["off", "first", "all"]).optional(),
    allowMentions: mentionPolicy.optional(),
  })
  .refine(
    (o) =>
      !o.dmRoleAuthGuild || (o.allowedRoles?.length && (!o.guilds || o.guilds.includes(o.dmRoleAuthGuild))),
    "DM role authorization needs allowed roles and a permitted guild",
  );

export type PersonalDiscord = z.output<typeof personalDiscord>;
const flag = z.union([
  z.boolean(),
  z.stringbool(),
  z.literal(1).transform(() => true),
  z.literal(0).transform(() => false),
]);

function csv(input: unknown) {
  const values =
    typeof input === "string"
      ? input.trim()
        ? input.split(",")
        : []
      : Array.isArray(input)
        ? input
        : [input];
  return z.array(z.union([z.string().trim(), z.int().positive().transform(String)])).parse(values);
}

export function discordSettings(
  fields: Record<string, unknown>,
  env: Record<string, string | undefined>,
): PersonalDiscord {
  const remaining = new Set(Object.keys(fields));
  function read(key: string, fallback: unknown) {
    remaining.delete(key);
    if (Object.hasOwn(fields, key)) return fields[key];
    return env["DISCORD_" + key.toUpperCase()]?.trim() || fallback;
  }
  const enabled = (key: string, fallback: boolean) => flag.parse(read(key, fallback));
  const custom = z
    .strictObject({
      everyone: flag.optional(),
      roles: flag.optional(),
      users: flag.optional(),
      replied_user: flag.optional(),
    })
    .parse(fields.allow_mentions === undefined ? {} : fields.allow_mentions);
  const ping = (key: keyof typeof custom, fallback: boolean) =>
    custom[key] ?? flag.parse(env["DISCORD_ALLOW_MENTION_" + key.toUpperCase()]?.trim() || fallback);
  remaining.delete("allow_mentions");
  remaining.delete("tokenEnv");
  remaining.delete("botTokenEnv");
  if (fields.tokenEnv !== undefined && fields.botTokenEnv !== undefined)
    throw new Error("Choose a single Discord token reference");
  const guilds = read("guilds", undefined);
  const dmGuild = read("dm_role_auth_guild", "");
  const reply = read("reply_to_mode", "first");
  const limit = read("history_backfill_limit", 50);
  const settings = personalDiscord.parse({
    tokenEnv: fields.tokenEnv ?? fields.botTokenEnv ?? "DISCORD_BOT_TOKEN",
    ...(guilds === undefined ? {} : { guilds: csv(guilds) }),
    messageContent: enabled("message_content", true),
    commandSyncPolicy: read("command_sync_policy", "safe"),
    requireMention: enabled("require_mention", true),
    threadRequireMention: enabled("thread_require_mention", false),
    ignoreNoMention: enabled("ignore_no_mention", true),
    freeResponseChannels: csv(read("free_response_channels", [])),
    ignoredChannels: csv(read("ignored_channels", [])),
    noThreadChannels: csv(read("no_thread_channels", [])),
    autoThread: enabled("auto_thread", true),
    freeResponseAutoThread: enabled("free_response_auto_thread", false),
    allowedRoles: csv(read("allowed_roles", [])),
    ...(dmGuild === ""
      ? {}
      : {
          dmRoleAuthGuild: typeof dmGuild === "number" ? String(z.int().positive().parse(dmGuild)) : dmGuild,
        }),
    allowBots: read("allow_bots", "none"),
    ...(Object.hasOwn(fields, "allowed_bot_ids")
      ? { allowedBotIds: csv(read("allowed_bot_ids", [])) }
      : {}),
    botsRequireInlineMention: enabled("bots_require_inline_mention", true),
    ...(Object.hasOwn(fields, "include_attachments")
      ? { includeAttachments: enabled("include_attachments", false) }
      : {}),
    reactions: enabled("reactions", true),
    typingIndicator: enabled("typing_indicator", true),
    historyBackfill: enabled("history_backfill", true),
    historyBackfillLimit: typeof limit === "string" && /^\d+$/.test(limit) ? Number(limit) : limit,
    replyToMode: reply === false ? "off" : reply,
    allowMentions: {
      everyone: ping("everyone", false),
      roles: ping("roles", false),
      users: ping("users", true),
      replied_user: ping("replied_user", true),
    },
  });
  if (remaining.size) throw new Error("Unknown Discord messaging option");
  return settings;
}

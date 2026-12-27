// SPDX-License-Identifier: AGPL-3.0-only
import { once } from "node:events";
import { resolve } from "node:path";
import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  PermissionFlagsBits,
  type GuildMember,
} from "discord.js";
import { z } from "zod";
import { commandSet, manage, type Managed, type Rank } from "./commands.ts";
import { Store } from "./store.ts";

export const config = z
  .strictObject({
    token_env: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
      .default("DISCORD_TOKEN"),
    database: z.string().trim().min(1).max(4096).default("data/countku-discord.sqlite"),
    guild_id: z
      .string()
      .regex(/^[1-9]\d{16,19}$/)
      .optional(),
    register_commands: z.boolean().default(true),
    // Channels Countku answers in, by ID. Omit it and every channel the guild shows the bot is a
    // counting channel; name them and no other channel counts, reacts or takes a slash command.
    channels: z
      .array(z.string().regex(/^[1-9]\d{16,19}$/))
      .min(1)
      .max(128)
      .optional(),
    // How long a moderator's ❌ suspends a designated griefer's protection, in minutes (1-1440).
    grief_suspension_minutes: z.int().min(1).max(1440).default(15),
    // The Countku rank: a guild role earned by one correct count, dropped by itself once the
    // window passes without another. Switching this to false later leaves role_id inert and
    // stops the timer, so ranks already held linger until the feature is switched on again,
    // where the first pass clears whatever ran out. role_id is required while this is true, and
    // the role must be an ordinary one: Discord never lets a bot assign a managed bot role.
    role_enabled: z.boolean().default(false),
    role_id: z
      .string()
      .regex(/^[1-9]\d{16,19}$/)
      .optional(),
    role_window_hours: z.int().min(1).max(72).default(24),
    role_sweep_minutes: z.int().min(1).max(240).default(5),
    // The member who owns this instance: they may run /countku, /chat and /griefer without Manage
    // Server, and they are the only one who may /trophy somebody else's rank. Anyone may give up
    // their own. Independent of the rank: it governs these commands whether or not there is one.
    admin_user_id: z
      .string()
      .regex(/^[1-9]\d{16,19}$/)
      .optional(),
  })
  .refine((settings) => !settings.role_enabled || settings.role_id !== undefined, {
    message: "role_id is required when role_enabled is true",
    path: ["role_id"],
  });

function reset(previous: number, reason: string) {
  return {
    content: (`Count reset at **${previous}**. Next number is **1**. ` + reason).slice(0, 2000),
    allowedMentions: { parse: [], repliedUser: false },
  };
}

// One correct count opens the window. The role goes on only where it is missing, and a role the
// bot cannot add never costs a player their checkmark.
async function earn(
  client: Client,
  store: Store,
  guild: string,
  user: string,
  member: GuildMember | null,
  rank: Rank,
) {
  store.earn(guild, user);
  try {
    // The member rides on the message; only a gateway that didn't share one costs a lookup.
    const known = member ?? (await (await guildOf(client, guild))?.members.fetch(user));
    if (known && !known.roles.cache.has(rank.role)) await known.roles.add(rank.role, "Countku");
  } catch {
    console.error("Countku could not add its rank role; check Manage Roles and role position.");
  }
}

async function guildOf(client: Client, guild: string) {
  return client.guilds.cache.get(guild) ?? (await client.guilds.fetch(guild).catch(() => undefined));
}

// The window closes itself: each pass takes the role off anyone who has not counted since, then
// clears the row. A row survives only when the removal itself failed, so the next pass retries
// instead of losing sight of a rank the member still wears. A member who left the server has
// nothing to take off, so their row simply goes.
async function sweep(client: Client, store: Store, rank: Rank) {
  let unreachable = false;
  for (const row of store.expired(Date.now(), rank.windowMs)) {
    const known = await guildOf(client, row.guild_id);
    const member = await known?.members.fetch(row.user_id).catch(() => undefined);
    try {
      if (member?.roles.cache.has(rank.role)) await member.roles.remove(rank.role, "Countku");
    } catch {
      unreachable = true;
      continue;
    }
    store.strip(row.guild_id, row.user_id);
  }
  if (unreachable)
    console.error("Countku could not remove its rank role; check Manage Roles and role position.");
}

// A rank switched off between runs must not leave a dead /trophy in the command list. Only our
// own command goes; unrelated application commands stay untouched.
async function prune(client: Client, guildId?: string) {
  const list = await client.application!.commands.fetch(guildId ? { guildId } : {});
  for (const stale of list.filter((command) => command.name === "trophy").values()) await stale.delete();
}

export function listen(client: Client, store: Store, guildId?: string, managed?: Managed) {
  const queues = new Map<string, Promise<void>>();
  let stopping = false;
  const accept = (guild: string | null) => !stopping && (!guildId || guild === guildId);
  const scoped = (channel: string) => !managed?.channels || managed.channels.includes(channel);

  // Serialize replies too: an immediate ❌ must not overtake the protection reply's ID.
  function enqueue(channel: string, perform: () => Promise<void>) {
    const tail = queues.get(channel) ?? Promise.resolve();
    const pending = tail
      .then(perform)
      .catch(() => console.error("Countku Discord event failed."))
      .finally(() => {
        if (queues.get(channel) === pending) queues.delete(channel);
      });
    queues.set(channel, pending);
  }

  client.on(Events.MessageCreate, (message) => {
    const { guildId, channelId, author } = message;
    if (!guildId || !accept(guildId) || !scoped(channelId) || author.bot || message.webhookId) return;
    enqueue(channelId, async () => {
      const result = store.count(channelId, guildId, author.id, message.id, message.content);
      switch (result.kind) {
        case "correct":
          await message.react("✅");
          // The rank arrives silently: a correct count never prints a private line.
          if (managed?.rank)
            await earn(client, store, guildId, author.id, message.member, managed.rank);
          break;
        case "reset":
          await message.react("❌");
          await message.reply(reset(result.previous, result.error));
          break;
        case "protected": {
          const reply = await message.reply({
            content: `<@${author.id}> grief protection system activated. your count is invinsibil to his griefs (which are in vain btw)`,
            allowedMentions: { parse: [], users: [author.id], repliedUser: false },
          });
          store.remember(channelId, author.id, reply.id);
        }
      }
    });
  });

  client.on(Events.MessageReactionAdd, ({ message, emoji }, user) => {
    const { guild, channelId, id } = message;
    if (!guild || !accept(guild.id) || !scoped(channelId) || user.bot || emoji.id || emoji.name !== "❌")
      return;
    enqueue(channelId, async () => {
      if (!store.pending(channelId, id)) return;
      // Re-check the reacting member, even on an uncached reply after restart.
      const member = await guild.members.fetch({ user: user.id, force: true });
      const channel = message.channel;
      const canModerate =
        member.permissions.has(PermissionFlagsBits.ManageGuild) ||
        ("permissionsFor" in channel &&
          channel.permissionsFor(member)?.has(PermissionFlagsBits.ManageMessages));
      if (member.user.bot || !canModerate) return;
      const minutes = managed?.suspensionMinutes ?? 15;
      const result = store.override(channelId, guild.id, id, member.id);
      if (result)
        await message.reply(
          reset(
            result.previous,
            `<@${result.user}>'s grief protection is suspended for ${minutes} minutes.`,
          ),
        );
    });
  });

  client.on(Events.InteractionCreate, (input) => {
    if (
      !input.isChatInputCommand() ||
      input.user.bot ||
      !accept(input.guildId) ||
      !commandSet(managed?.rank !== undefined).some((command) => command.name === input.commandName)
    )
      return;
    const channel = input.options.getChannel("channel")?.id ?? input.channelId;
    // A channel: option pointing outside the configured list is refused rather than answered.
    // /trophy is exempt: the rank is a guild-wide thing and Discord lists the command guild-wide,
    // so a member who has just counted elsewhere must be able to hand it back wherever they are.
    if (input.commandName !== "trophy" && !scoped(channel)) return;
    enqueue(channel, async () => {
      await manage(input, store, managed);
    });
  });
  client.on(Events.Error, () => console.error("Countku Discord connection failed."));
  return async () => {
    stopping = true;
    await Promise.all(queues.values());
  };
}

export async function start(
  settings: z.output<typeof config>,
  directory: string,
): Promise<() => Promise<void>> {
  const token = process.env[settings.token_env]?.trim();
  if (!token) throw new Error("Missing Countku bot token");
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMessageReactions,
    ],
    partials: [Partials.Message, Partials.Reaction, Partials.User],
    allowedMentions: { parse: [], repliedUser: false },
  });
  const store = new Store(
    resolve(directory, settings.database),
    settings.grief_suspension_minutes * 60_000,
  );
  // The schema keeps role_id alongside role_enabled, so the rank is either fully configured or
  // not configured at all; an id left behind by a switch back to false stays inert.
  const rank: Rank | undefined =
    settings.role_enabled && settings.role_id
      ? { role: settings.role_id, windowMs: settings.role_window_hours * 60 * 60_000 }
      : undefined;
  const managed: Managed = {
    rank,
    admin: settings.admin_user_id,
    channels: settings.channels,
    suspensionMinutes: settings.grief_suspension_minutes,
  };
  const drain = listen(client, store, settings.guild_id, managed);
  let sweeping = false;
  const timer = rank
    ? setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        void sweep(client, store, rank)
          .catch(() => console.error("Countku rank sweep failed."))
          .finally(() => (sweeping = false));
      }, settings.role_sweep_minutes * 60_000)
    : undefined;
  timer?.unref();
  async function stop() {
    clearInterval(timer);
    try {
      await drain();
      await client.destroy();
    } finally {
      store.close();
    }
  }

  try {
    await client.login(token);
    if (!client.isReady()) await once(client, Events.ClientReady, { signal: AbortSignal.timeout(30_000) });
    // Ranks that ran out while the service was stopped go first, off the startup path.
    if (rank) void sweep(client, store, rank).catch(() => console.error("Countku rank sweep failed."));
    if (settings.register_commands) {
      // Upsert only our commands; never bulk-delete unrelated application commands.
      for (const command of commandSet(settings.role_enabled))
        await client.application!.commands.create(command, settings.guild_id);
      if (!rank) await prune(client, settings.guild_id).catch(() => undefined);
    }
    return stop;
  } catch {
    await stop();
    throw new Error("Could not start Countku; check the bot token, intents and command permissions.");
  }
}

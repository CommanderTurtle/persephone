// SPDX-License-Identifier: AGPL-3.0-only
import { once } from "node:events";
import { resolve } from "node:path";
import { Client, Events, GatewayIntentBits, Partials, PermissionFlagsBits } from "discord.js";
import { z } from "zod";
import { commands, manage } from "./commands.ts";
import { Store } from "./store.ts";

export const config = z.strictObject({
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
});

function reset(previous: number, reason: string) {
  return {
    content: (`Count reset at **${previous}**. Next number is **1**. ` + reason).slice(0, 2000),
    allowedMentions: { parse: [], repliedUser: false },
  };
}

export function listen(client: Client, store: Store, guildId?: string) {
  const queues = new Map<string, Promise<void>>();
  let stopping = false;
  const accept = (guild: string | null) => !stopping && (!guildId || guild === guildId);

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
    if (!guildId || !accept(guildId) || author.bot || message.webhookId) return;
    enqueue(channelId, async () => {
      const result = store.count(channelId, guildId, author.id, message.id, message.content);
      switch (result.kind) {
        case "correct":
          await message.react("✅");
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
    if (!guild || !accept(guild.id) || user.bot || emoji.id || emoji.name !== "❌") return;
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
      const result = store.override(channelId, guild.id, id, member.id);
      if (result)
        await message.reply(
          reset(result.previous, `<@${result.user}>'s grief protection is suspended for 15 minutes.`),
        );
    });
  });

  client.on(Events.InteractionCreate, (input) => {
    if (
      !input.isChatInputCommand() ||
      input.user.bot ||
      !accept(input.guildId) ||
      !commands.some((command) => command.name === input.commandName)
    )
      return;
    const channel = input.options.getChannel("channel")?.id ?? input.channelId;
    enqueue(channel, async () => {
      await manage(input, store);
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
  const store = new Store(resolve(directory, settings.database));
  const drain = listen(client, store, settings.guild_id);
  async function stop() {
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
    if (settings.register_commands) {
      // Upsert only our commands; never bulk-delete unrelated application commands.
      for (const command of commands) await client.application!.commands.create(command, settings.guild_id);
    }
    return stop;
  } catch {
    await stop();
    throw new Error("Could not start Countku; check the bot token, intents and command permissions.");
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Client, Events, GatewayIntentBits, MessageType, Options, type Message } from "discord.js";
import { z } from "zod";
import { haiku } from "./haiku.ts";

export const config = z.strictObject({
  token_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
  allowed_channels: z
    .array(z.string().regex(/^[1-9][0-9]{0,19}$/))
    .min(1)
    .max(128),
  cooldown_seconds: z.int().min(0).max(3600).default(30),
  state_dir: z.string().trim().min(1).max(4096).optional(),
});

function signature(author: string) {
  return "\n— <@" + author + ">\n-# `haikusbot opt out` · Reply with `haikusbot delete` to remove this poem.";
}

export function listener(settings: z.output<typeof config>, db: Database) {
  db.run("CREATE TABLE IF NOT EXISTS opt_out (bot TEXT, author TEXT, PRIMARY KEY (bot, author))");
  const muted = db.query("SELECT 1 FROM opt_out WHERE bot = ? AND author = ?");
  const mute = db.query("INSERT OR IGNORE INTO opt_out VALUES (?, ?)");
  const unmute = db.query("DELETE FROM opt_out WHERE bot = ? AND author = ?");
  const nextPoem = new Map<string, number>();

  return async function receive(message: Message) {
    if (
      !message.guildId ||
      !settings.allowed_channels.includes(message.channelId) ||
      message.system ||
      message.author.bot ||
      message.webhookId ||
      (message.type !== MessageType.Default && message.type !== MessageType.Reply)
    )
      return;
    const author = message.author.id;
    const bot = message.client.user.id;
    const command = message.content.trim().toLowerCase().replace(/\s+/g, " ");
    const reply = (content: string) =>
      message.reply({
        content,
        allowedMentions: { parse: [], repliedUser: false },
        failIfNotExists: true,
      });

    // Commands always work, even for opted-out authors and during a cooldown.
    if (command === "haikusbot opt out" || command === "haikusbot opt in") {
      const out = command === "haikusbot opt out";
      (out ? mute : unmute).run(bot, author);
      await reply(out ? "I’ll skip your messages. Send `haikusbot opt in` to resume." : "You’re back in.");
      return;
    }
    if (command === "haikusbot delete") {
      if (
        message.type !== MessageType.Reply ||
        !message.reference?.messageId ||
        message.reference.channelId !== message.channelId
      )
        return;
      // Only this bot can publish the attribution. Verify it on Discord,
      // even after a restart or if the author removed the original post.
      const poem = await message.fetchReference();
      if (
        poem.author.id === bot &&
        poem.type === MessageType.Reply &&
        !poem.webhookId &&
        poem.channelId === message.channelId &&
        poem.content.endsWith(signature(author))
      ) {
        await poem.delete();
      }
      return;
    }

    const now = performance.now();
    if ((nextPoem.get(message.channelId) ?? 0) > now) return;
    const lines = haiku(message.content);
    if (!lines || muted.get(bot, author)) return;
    nextPoem.set(message.channelId, now + settings.cooldown_seconds * 1000);
    await reply(lines.map((line) => "*" + line + "*").join("\n") + signature(author));
  };
}

export async function start(
  settings: z.output<typeof config>,
  directory: string,
): Promise<() => Promise<void>> {
  const token = process.env[settings.token_env]?.trim();
  if (!token) throw new Error("Set the Discord bot credential named by token_env.");
  const state = settings.state_dir
    ? resolve(directory, settings.state_dir)
    : join(homedir(), ".local", "state", "persephone", "haikusbot");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const db = new Database(join(state, "opt-outs.sqlite"), { create: true });
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
  });
  const stop = async () => {
    client.removeAllListeners(Events.MessageCreate);
    db.close();
    await client.destroy();
  };
  try {
    const receive = listener(settings, db);
    client.on(Events.Error, () => console.error("Haikusbot gateway error."));
    client.on(Events.MessageCreate, (message) => {
      void receive(message).catch(() => console.error("Haikusbot could not process a message."));
    });
    await client.login(token);
    return stop;
  } catch {
    await stop();
    throw new Error("Haikusbot startup failed. Check state, token and Message Content Intent.");
  }
}

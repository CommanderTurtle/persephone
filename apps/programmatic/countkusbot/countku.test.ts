// SPDX-License-Identifier: AGPL-3.0-only
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Events, MessageFlags, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { commands } from "./commands.ts";
import { attempt, casualChat, emptySession } from "./count.ts";
import { config, listen, start } from "./index.ts";
import { Store } from "./store.ts";

const one = "The sine of zero / minus three point zero plus / one plus one plus two";
const two = "Two minus three point / zero zero zero plus / one plus one plus one";
const alice = "123456789012345678";
const bob = "234567890123456789";
let game: Store;
let temp: string | undefined;

afterEach(() => {
  game?.close();
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

test("strict YAML keeps tokens out of config and rejects missing credentials before opening SQLite", async () => {
  const example = await Bun.file(join(import.meta.dir, "../../../docs/yamls/countku-example.yaml")).text();
  const { app, ...options } = Bun.YAML.parse(example) as Record<string, unknown>;
  expect(app).toBe("countkusbot");
  expect(config.parse(options).token_env).toBe("COUNTKU_DISCORD_TOKEN");
  expect(config.safeParse({ token: "synthetic-countku-token" }).success).toBeFalse();
  expect(config.safeParse({ token_env: "token.value" }).success).toBeFalse();
  expect(config.safeParse({ guild_id: 123 }).success).toBeFalse();
  const absent = "MISSING_COUNTKU_" + crypto.randomUUID().replaceAll("-", "");
  temp = mkdtempSync(join(tmpdir(), "countku-"));
  await expect(start(config.parse({ token_env: absent }), temp)).rejects.toThrow("Missing Countku");
  expect(await Bun.file(join(temp, "data", "countku-discord.sqlite")).exists()).toBeFalse();
});

test("5-7-5, grammar, variant locks and values are separate gates", () => {
  expect(attempt(one.replaceAll("/", ""), 1, emptySession).session).toContain('"zero":"zero"');
  expect(attempt(one, 1, '{"locks":{"zero":"zed"}}').error).toContain("Variant lock");
  expect(attempt(two, 1, emptySession).error).toBe("Expected 1, received 2");
  expect(attempt("one plus two", 1, emptySession).error).toContain("5-7-5 failed");
  expect(
    attempt("the influence of / under the influence of / the influence of", 1, emptySession).error,
  ).toContain("grammar failed");
  for (const value of ["1", "１", "٢", one + " 𝟙"])
    expect(attempt(value, 1, emptySession).error).toContain("digits");
});

test("chat allows Discord markup and identifiers, not numbers, constants or twelve spaces", () => {
  for (const text of ["", "🎉", "<@123> <@!456> <#789> <@&123> <a:dance:123>", "player123", " ".repeat(11)])
    expect(casualChat(text)).toBeTrue();
  for (const text of ["one", "hello two", "pi", "Euler’s number", "point oh", "３", "**2**", " ".repeat(12)])
    expect(casualChat(text)).toBeFalse();
});

test("chat and failed protected counts preserve the chain; normal errors reset it", () => {
  game = new Store(":memory:");
  const post = (user: string, text: string) => game.count("channel", "guild", user, "id", text);
  expect(post(alice, one).kind).toBe("ignored");
  game.setup("channel", "guild", true);
  expect(post(alice, one).kind).toBe("correct");
  game.chat("channel", true);
  game.designate("channel", [alice, bob], true);
  const saved = game.get("channel");
  expect(post(alice, "hello").kind).toBe("ignored");
  expect(post(alice, two).kind).toBe("protected");
  expect(post(bob, one).kind).toBe("protected");
  expect(game.get("channel")).toEqual(saved);
  expect(post(bob, two).kind).toBe("correct");
  game.designate("channel", [bob], false);
  expect(post(bob, "three")).toMatchObject({
    kind: "reset",
    previous: 2,
    error: "You cannot count twice in a row.",
  });
  expect(game.get("channel")).toMatchObject({
    session_json: emptySession,
    allow_chat: 1,
    count: 0,
    last_user_id: null,
  });
  game.disable("channel");
  expect(post(alice, one).kind).toBe("ignored");
  game.setup("channel", "guild", false);
  expect(game.get("channel")?.allow_chat).toBe(0);
  expect(post(alice, one).kind).toBe("correct");
  expect(post(alice, two).kind).toBe("correct");
});

test("an older Discord SQLite run migrates in place; overrides survive restart and expire precisely", () => {
  temp = mkdtempSync(join(tmpdir(), "countku-"));
  const path = join(temp, "previous.sqlite");
  const old = new Database(path);
  try {
    old.run(`CREATE TABLE countku_channels (channel_id TEXT PRIMARY KEY, guild_id TEXT,
      enabled INTEGER, require_alternating_users INTEGER, count INTEGER, session_json TEXT,
      last_user_id TEXT, last_message_id TEXT, updated_at TEXT)`);
    old.run("CREATE TABLE countku_griefers (channel_id TEXT, user_id TEXT, PRIMARY KEY(channel_id,user_id))");
    old.run("INSERT INTO countku_channels VALUES ('c','g',1,1,1,?,'u','m','then')", [
      '{"locks":{"zero":"zero"}}',
    ]);
    old.run("INSERT INTO countku_griefers VALUES ('c','u')");
  } finally {
    old.close();
  }
  game = new Store(path);
  expect(game.get("c")).toMatchObject({ count: 1, last_message_id: "m", allow_chat: 0 });
  expect(game.count("c", "g", "user", "m2", two).kind).toBe("correct");
  game.chat("c", true);
  game.remember("c", "u", "reply");
  game.close();
  game = new Store(path);
  const now = Date.now();
  expect(game.override("c", "wrong", "reply", "mod", now)).toBeUndefined();
  expect(game.override("c", "g", "reply", "mod", now)).toEqual({ user: "u", previous: 2 });
  game.close();
  game = new Store(path);
  expect(game.get("c")).toMatchObject({ count: 0, allow_chat: 1, session_json: emptySession });
  expect(game.protected("c", "u", now + 899_999)).toBeFalse();
  expect(game.protected("c", "u", now + 900_000)).toBeTrue();
  expect(game.count("c", "g", "u", "id", one).kind).toBe("correct");
  expect(game.override("c", "g", "reply", "mod", now + 1)).toBeUndefined();
  expect(game.get("c")?.count).toBe(1);
});

test("slash commands, protected replies and moderator reactions are serialized by target channel", async () => {
  expect(commands.map((c) => c.name)).toEqual(["countku", "chat", "griefer"]);
  for (const command of commands)
    expect(command.toJSON().default_member_permissions).toBe(PermissionFlagsBits.ManageGuild.toString());

  game = new Store(":memory:");
  const client = new Client({ intents: [] });
  const drain = listen(client, game, "guild");
  const events: EventEmitter = client;
  const output: unknown[] = [];
  const reply = async (value: unknown) => {
    output.push(value);
    return { id: "block" };
  };
  const command = (action: string, admin = true, users = "") =>
    events.emit(Events.InteractionCreate, {
      isChatInputCommand: () => true,
      user: { bot: false },
      guildId: "guild",
      channelId: "elsewhere",
      memberPermissions: new PermissionsBitField(admin ? PermissionFlagsBits.ManageGuild : 0n),
      commandName: users ? "griefer" : "countku",
      options: {
        getChannel: () => ({ id: "channel" }),
        getSubcommand: () => action,
        getBoolean: () => null,
        getString: () => users,
      },
      reply,
    });
  const post = (id: string, content: string, guildId = "guild", bot = false) =>
    events.emit(Events.MessageCreate, {
      id: "id",
      author: { id, bot },
      guildId,
      channelId: "channel",
      content,
      react: async (emoji: string) => output.push(emoji),
      reply,
    });
  let fetches = 0;
  const react = (canModerate: boolean, emoji = "❌") =>
    events.emit(
      Events.MessageReactionAdd,
      {
        emoji: { name: emoji, id: null },
        message: {
          id: "block",
          channelId: "channel",
          partial: true,
          reply,
          guild: {
            id: "guild",
            members: {
              async fetch() {
                fetches++;
                return { user: { bot: false }, id: alice, permissions: new PermissionsBitField() };
              },
            },
          },
          channel: {
            permissionsFor: () =>
              new PermissionsBitField(canModerate ? PermissionFlagsBits.ManageMessages : 0n),
          },
        },
      },
      { bot: false, id: alice },
      {},
    );
  try {
    command("setup", false);
    post(alice, one);
    command("setup");
    command("griefer", true, `<@&${bob}>`);
    command("griefer", true, `<@!${bob}>, ${bob}`);
    post(alice, one);
    post(bob, "2", "foreign");
    post(bob, "2", "guild", true);
    post(bob, "2");
    react(true, "✅");
    react(false);
    react(true);
    post(alice, one);
    react(true);
    post(bob, "2");
    await drain();
    expect(output).toEqual([
      { content: expect.stringContaining("Manage Server"), flags: MessageFlags.Ephemeral },
      expect.stringContaining("Countku is live in <#channel>"),
      expect.objectContaining({ content: expect.stringContaining("Use user mentions") }),
      expect.objectContaining({ content: expect.stringContaining("Designated 1") }),
      "✅",
      {
        content: `<@${bob}> grief protection system activated. your count is invinsibil to his griefs (which are in vain btw)`,
        allowedMentions: { parse: [], users: [bob], repliedUser: false },
      },
      expect.objectContaining({ content: expect.stringContaining("suspended for 15 minutes") }),
      "✅",
      "❌",
      expect.objectContaining({ content: expect.stringContaining("digits are fatal") }),
    ]);
    expect(fetches).toBe(2);
    expect(game.get("channel")?.count).toBe(0);
  } finally {
    await client.destroy();
  }
});

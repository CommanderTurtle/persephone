// SPDX-License-Identifier: AGPL-3.0-only
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Events, MessageType, type ClientEvents, type MessageReplyOptions } from "discord.js";
import { haiku } from "./haiku.ts";
import { config, listener, start } from "./index.ts";

const lines = ["Winter moon at dusk.", "The kettle begins to sing", "and the cat stays still."];
const text = lines.join(" ");
const settings = config.parse({ token_env: "TEST_HAIKUSBOT_TOKEN", allowed_channels: ["21", "22"] });

test("English prose reflows whole words, preserving spelling and punctuation", () => {
  for (const poem of [
    lines,
    ["Why won’t it stop now?", "I didn’t ask for the rain.", "My shoes are still wet."],
    ["The quiet river", "carries a bright yellow leaf", "past a little bridge."],
    ["Maybe someone’s home.", "I can hear the fox's feet", "moving quietly."],
    ["Five-seven-five, yes!", "Seventeen beats in a row.", "Did I get it right?"],
    ["The last light faded.", "We waited under the trees", "and watched the stars rise."],
  ])
    expect(haiku(poem.join("  \n"))).toEqual(poem);
});

test("rejects extra words, invalid boundaries even at 17, and non-prose", () => {
  expect(haiku("one ".repeat(17))).toHaveLength(3);
  for (const input of [
    "one ".repeat(4) + "winter " + "one ".repeat(11),
    "one ".repeat(11) + "winter " + "one ".repeat(4),
    "one ".repeat(16),
    "one ".repeat(18),
    text + " ...",
    " ".repeat(512) + text,
    ...["https://example.org", "two.com", "@here", "<@5>", "123", "🌙", "zzz", "`cat`"].map((replacement) =>
      text.replace("cat", replacement),
    ),
  ])
    expect(haiku(input)).toBeUndefined();
});

function discord() {
  const replies: MessageReplyOptions[] = [];
  const event = (content: string, extra: object = {}) =>
    ({
      content,
      channelId: "21",
      guildId: "13",
      type: MessageType.Default,
      client: { user: { id: "99" } },
      author: { id: "14", bot: false },
      async reply(response: MessageReplyOptions) {
        replies.push(response);
      },
      ...extra,
    }) as unknown as ClientEvents["messageCreate"][0];
  return { event, replies };
}

test("only allowlisted human guild posts get quiet replies; cooldown is per channel", async () => {
  using db = new Database(":memory:");
  const receive = listener(settings, db);
  const { event, replies } = discord();
  for (const extra of [
    { guildId: null },
    { channelId: "23" },
    { author: { bot: true } },
    { webhookId: "2" },
    { system: true },
    { type: MessageType.ChannelPinnedMessage },
  ])
    await receive(event(text, extra));
  await receive(event("not a poem"));
  expect(replies).toEqual([]);
  await receive(event(text));
  await receive(event(text));
  await receive(event(text, { channelId: "22" }));
  expect(replies).toHaveLength(2);
  expect(replies[0]).toMatchObject({
    allowedMentions: { parse: [], repliedUser: false },
    failIfNotExists: true,
  });
  expect(replies[0]?.content).toStartWith(lines.map((line) => "*" + line + "*").join("\n") + "\n— <@14>");
});

test("opt-out persists across restarts, bypasses cooldown and is scoped to the bot and author", async () => {
  using db = new Database(":memory:");
  const receive = listener(settings, db);
  const { event, replies } = discord();
  await receive(event(text));
  await receive(event("Haikusbot OPT  OUT"));
  expect(replies).toHaveLength(2);
  using restored = Database.deserialize(db.serialize());
  const resumed = listener({ ...settings, cooldown_seconds: 0 }, restored);
  await resumed(event(text, { channelId: "22" }));
  expect(replies).toHaveLength(2);
  await resumed(event(text, { author: { id: "15", bot: false } }));
  await resumed(event(text, { client: { user: { id: "98" } } }));
  await resumed(event("haikusbot opt in"));
  await resumed(event(text));
  expect(replies).toHaveLength(6);
  expect(replies.at(-1)?.content).toEqual(replies[0]?.content);
});

test("only the credited author can delete a poem, never another bot's message", async () => {
  using db = new Database(":memory:");
  const receive = listener(settings, db);
  const { event, replies } = discord();
  let deleted = 0;
  await receive(event(text));
  const target = {
    author: { id: "99" },
    content: replies[0]?.content,
    channelId: "21",
    type: MessageType.Reply,
    async delete() {
      deleted++;
    },
  };
  const request = (overrides: object) =>
    receive(
      event("haikusbot delete", {
        type: MessageType.Reply,
        reference: { channelId: "21", messageId: "50" },
        async fetchReference() {
          return target;
        },
        ...overrides,
      }),
    );
  await request({ author: { id: "15" } });
  await request({ reference: { channelId: "22", messageId: "50" } });
  await request({
    async fetchReference() {
      return { ...target, author: { id: "98" } };
    },
  });
  await request({
    async fetchReference() {
      return { ...target, content: "Not a poem" };
    },
  });
  expect(deleted).toBe(0);
  await receive(event("haikusbot opt out"));
  await request({});
  expect(deleted).toBe(1);
});

test("rejects inline tokens and unscoped channels", () => {
  for (const override of [
    { token: "do.not.store" },
    { token_env: "do.not.store" },
    { allowed_channels: ["*"] },
    { allowed_channels: [] },
    { allowed_channels: [123] },
    { cooldown_seconds: -1 },
  ])
    expect(config.safeParse({ ...settings, ...override }).success).toBe(false);
});

test("startup reads the env token and stores only opt-outs, never credentials or chat text", async () => {
  const directory = mkdtempSync(join(tmpdir(), "haikusbot-"));
  const previous = process.env[settings.token_env];
  const local = { ...settings, state_dir: "state" };
  const synthetic = "synthetic-haiku-token.do-not-persist";
  const { event, replies } = discord();
  const login = spyOn(Client.prototype, "login").mockImplementation(async function (this: Client) {
    this.emit(Events.MessageCreate, event(text));
    this.emit(Events.MessageCreate, event("haikusbot opt out"));
    return synthetic;
  });
  try {
    delete process.env[settings.token_env];
    await expect(start(local, directory)).rejects.toThrow("token_env");
    expect(login).not.toHaveBeenCalled();
    process.env[settings.token_env] = synthetic;
    const stop = await start(local, directory);
    await stop();
    expect(login).toHaveBeenCalledWith(synthetic);
    expect(replies).toHaveLength(2);
    const bytes = readFileSync(join(directory, "state", "opt-outs.sqlite"));
    for (const value of [synthetic, lines[0]!, "haikusbot opt out"])
      expect(bytes.includes(value)).toBe(false);
    login.mockRejectedValueOnce(new Error(synthetic));
    await expect(start(local, directory)).rejects.toThrow(/^Haikusbot startup failed\.[^.]*\.$/);
  } finally {
    login.mockRestore();
    if (previous === undefined) delete process.env[settings.token_env];
    else process.env[settings.token_env] = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

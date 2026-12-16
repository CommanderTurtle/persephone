import { test, expect, spyOn } from "bun:test";
import { ChannelType, Client, Collection, Events, MessageType, type ClientEvents } from "discord.js";
import { admitted, config, type Agent } from "../src/config.ts";
import { parseSettings } from "../src/settings.ts";
import { discord, inbound } from "../src/platforms/discord.ts";
import { discordSettings, personalDiscord } from "../src/platforms/discord-settings.ts";
import type { Message } from "../src/platform.ts";

function event(content: string, extra: object = {}): ClientEvents["messageCreate"][0] {
  return {
    id: "100",
    channelId: "20",
    guildId: "10",
    content,
    type: MessageType.Default,
    author: { id: "51", username: "test", bot: false },
    channel: { type: ChannelType.GuildText, isThread: () => false },
    mentions: { users: new Collection() },
    ...extra,
  } as ClientEvents["messageCreate"][0];
}

const thread = { channelId: "30", channel: { isThread: () => true, parentId: "20", joined: true } };
const signal = new AbortController().signal;
const token = "synthetic-discord-test";
test("user mentions resolve from message metadata, not role names or guesses", () => {
  const users = new Collection([["99", { id: "99", username: "osmar" }]]);
  const msg = event("<@42> Did <@99> build it? <@!99> <@&99> <@88>", { mentions: { users } });
  expect(inbound(msg, "42")).toMatchObject({
    text: "Did @osmar build it? @osmar <@&99> <@88>", sender: "51", addressed: true,
  });
});
function stub(flags: object = {}, response?: (url: URL, init: RequestInit) => Response) {
  const calls: { path: string; method?: string | undefined; json: Record<string, unknown> }[] = [];
  const options = discordSettings({ typing_indicator: false, ...flags }, {});
  const io = discord(
    options,
    () => token,
    true,
    async (url, init) => {
      expect(url.origin).toBe("https://discord.com");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("Authorization")).toBe("Bot " + token);
      const json = typeof init.body === "string" ? JSON.parse(init.body) : {};
      calls.push({ path: url.pathname + url.search, method: init.method, json });
      return response?.(url, init) ?? new Response(null, { status: 204 });
    },
  );
  return { options, io, calls };
}

test("message content can feed the public shelf without triggering an agent turn", async () => {
  const stop = new AbortController();
  const io = discord({ tokenEnv: "CHAT_TOKEN", messageContent: true }, () => token, false);
  const login = spyOn(Client.prototype, "login").mockImplementation(async function (this: Client) {
    Object.defineProperty(this, "user", { value: { id: "42" }, configurable: true });
    this.emit(Events.MessageCreate, event("yesterday's camofox build", thread));
    this.emit(Events.MessageCreate, event("automated", { webhookId: "9" }));
    this.emit(Events.MessageCreate, event("<@42> hi"));
    stop.abort();
    return token;
  });
  const turns: string[] = [];
  const filed: Message[] = [];
  try {
    await io.listen(async (m) => { turns.push(m.text); }, stop.signal, (m) => filed.push(m));
  } finally {
    login.mockRestore();
  }
  expect(turns).toEqual(["hi"]);
  expect(filed).toHaveLength(1);
  expect(filed[0]).toMatchObject({ thread: "30", author: "test", text: "yesterday's camofox build" });
});

test("archive resolves handles and paginates past bots using the original cursor", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    id: String(900 - i), type: MessageType.Default, timestamp: new Date().toISOString(),
    author: { username: "question", bot: i !== 0 }, content: "ask <@99>",
    mentions: [{ id: "99", username: "osmar" }],
  }));
  const { io } = stub({}, () => Response.json(rows));
  expect(await io.history!("15555", undefined, signal)).toMatchObject({
    before: "801", rows: [{ author: "question", body: "ask @osmar" }],
  });
});

test("Discord flags use Hermes defaults only in the new syntax, honor explicit false and reject unknowns", () => {
  const defaults = discordSettings({}, {});
  expect(defaults).toMatchObject({
    tokenEnv: "DISCORD_BOT_TOKEN",
    requireMention: true,
    messageContent: true,
    threadRequireMention: false,
    autoThread: true,
    freeResponseAutoThread: false,
    reactions: true,
    typingIndicator: true,
    historyBackfill: true,
    historyBackfillLimit: 50,
    allowBots: "none",
    allowMentions: { users: true, replied_user: true, everyone: false, roles: false },
    replyToMode: "first",
  });
  expect(personalDiscord.parse({ tokenEnv: "PRIVATE" })).toEqual({
    tokenEnv: "PRIVATE",
    messageContent: false,
  });
  expect(
    discordSettings(
      { auto_thread: false, allow_mentions: { users: false }, botTokenEnv: "PRIVATE" },
      {
        DISCORD_AUTO_THREAD: "true",
        DISCORD_ALLOW_MENTION_USERS: "true",
        DISCORD_REQUIRE_MENTION: "0",
        DISCORD_FREE_RESPONSE_CHANNELS: "123, 456",
        DISCORD_REPLY_TO_MODE: "all",
      },
    ),
  ).toMatchObject({
    tokenEnv: "PRIVATE",
    autoThread: false,
    requireMention: false,
    freeResponseChannels: ["123", "456"],
    allowMentions: { users: false },
    replyToMode: "all",
  });
  for (const bad of [
    { require_minion: true },
    { token: "never" },
    { allow_mentions: { all: true } },
    { dm_role_auth_guild: "10" },
    { allowed_roles: ["*"] },
    { ignored_channels: [9007199254740992] },
    { tokenEnv: "X", botTokenEnv: "Y" },
    { reply_to_mode: "other" },
  ]) {
    expect(() => discordSettings(bad, {})).toThrow();
  }
});

test("Discord mention checks, joined threads, parent channel rules and group roles never open public access", () => {
  const parse = (content: string, extra: object = {}, fields: Record<string, unknown> = {}) =>
    inbound(event(content, extra), "42", discordSettings(fields, {}));
  expect(parse("hello")?.addressed).toBe(false);
  expect(parse("hello", thread)?.addressed).toBe(true);
  expect(parse("hello", thread, { thread_require_mention: true })?.addressed).toBe(false);
  expect(inbound(event("hello", thread), "42")?.addressed).toBe(false);
  expect(parse("<@42> hello", thread, { ignored_channels: "20" })).toBeUndefined();
  expect(
    parse("hello", thread, { thread_require_mention: true, free_response_channels: [20] })?.addressed,
  ).toBe(true);
  expect(parse("hello", {}, { free_response_channels: "20" })?.route?.startThread).toBeUndefined();
  expect(
    parse("hello", {}, { free_response_channels: "20", free_response_auto_thread: true })?.route?.startThread,
  ).toBe("1");
  expect(parse("<@42> hello", {}, { no_thread_channels: "20" })?.route?.startThread).toBeUndefined();
  expect(parse("<@42> hello", { type: MessageType.Reply })?.route?.startThread).toBeUndefined();
  const role = { member: { roles: { cache: new Map([["99", {}]]) } } };
  const options = discordSettings({ allowed_roles: ["99"] }, {});
  const p = config.parse({
    profiles: [
      {
        kind: "personal",
        id: "role-test",
        allow: [],
        rooms: ["30"],
        cwd: process.cwd(),
        transport: { type: "discord", options },
      },
    ],
  }).profiles[0] as Agent;
  const m = inbound(event("<@42> hi", { ...thread, ...role }), "42", options)!;
  expect(admitted(p, m)).toBe(true);
  expect(admitted(p, { ...m, roleGranted: false })).toBe(false);
  expect(admitted(p, { ...m, direct: true })).toBe(false);
  expect(inbound(event("<@42> hi", { ...role, guildId: null }), "42", options)?.roleGranted).toBeUndefined();
});

test("Discord ignores bots by default, and reply pings cannot start default bot handoffs", () => {
  const bot = { author: { id: "51", bot: true }, mentions: { repliedUser: { id: "42" } } };
  const options = discordSettings({ allow_bots: "mentions" }, {});
  expect(inbound(event("<@42> hi", bot), "42")).toBeUndefined();
  expect(inbound(event("hi", bot), "42", options)).toBeUndefined();
  expect(inbound(event("<@!42> hi", bot), "42", options)?.text).toBe("hi");
  expect(inbound(event("hi", bot), "42", { ...options, botsRequireInlineMention: false })?.addressed).toBe(
    true,
  );
  expect(inbound(event("<@42> hi", { author: { id: "42", bot: true } }), "42", options)).toBeUndefined();
});

test("Discord creates a thread only on preparation, reacts in parent, and sends to the thread without a cross-channel reference", async () => {
  const { io, calls, options } = stub();
  const original = inbound(event("<@42> hi <#20> there"), "42", options)!;
  expect(calls).toHaveLength(0);
  const m = await io.prepare!(original, signal);
  expect(original.thread).toBeUndefined();
  expect(m.thread).toBe("100");
  await io.send(m, "done", signal);
  await io.finish!(m, true, signal);
  expect(calls.find((c) => c.path.endsWith("/threads"))).toMatchObject({
    path: "/api/v10/channels/20/messages/100/threads",
    json: { name: "hi there", auto_archive_duration: 1440 },
  });
  const post = calls.find((c) => c.path.endsWith("/messages"))!;
  expect(post.path).toBe("/api/v10/channels/100/messages");
  expect(post.json.message_reference).toBeUndefined();
  const reactions = calls.filter((c) => c.path.includes("/reactions/"));
  expect(reactions.map((r) => r.method)).toEqual(["PUT", "DELETE", "PUT"]);
  expect(reactions.every((r) => r.path.includes("/20/messages/100/"))).toBe(true);
  expect(JSON.stringify(calls)).not.toContain(token);
});

test("Discord falls back inline on thread denial; reply references, mention controls and home delivery stay explicit", async () => {
  for (const mode of ["off", "first", "all"]) {
    const { io, calls, options } = stub(
      { reply_to_mode: mode, reactions: false, history_backfill: false, allow_mentions: { users: false } },
      (url) => new Response(null, { status: url.pathname.endsWith("/threads") ? 403 : 204 }),
    );
    const m = await io.prepare!(inbound(event("<@42> ping"), "42", options)!, signal);
    expect(m.thread).toBeUndefined();
    for (const chunkIndex of [0, 1]) await io.send({ ...m, chunkIndex }, "answer", signal);
    await io.sendHome!({ id: "20", threadId: "30" }, "local", signal);
    expect(calls.map((c) => !!c.json.message_reference)).toEqual([
      false,
      mode !== "off",
      mode === "all",
      false,
    ]);
    expect(calls[1]?.json.allowed_mentions).toMatchObject({ parse: [] });
    expect(calls.at(-1)?.path).toBe("/api/v10/channels/30/messages");
    await expect(io.sendHome!({ id: "../unexpected" }, "local", signal)).rejects.toThrow();
    expect(calls).toHaveLength(4);
  }
});

test("Discord backfill stops at the bot and never hands another sender's messages to OMP", async () => {
  const row = (id: string, content: string) => ({ channel_id: "30", author: { id }, type: 0, content });
  const { io, options, calls } = stub({ reactions: false, history_backfill_limit: 10 }, () =>
    Response.json([
      row("51", "second"),
      row("89", "unauthorized"),
      row("51", "first"),
      row("42", "last response"),
      row("51", "old"),
    ]),
  );
  const m = await io.prepare!(inbound(event("current", thread), "42", options)!, signal);
  expect(calls[0]?.path).toBe("/api/v10/channels/30/messages?before=100&limit=10");
  expect(m.text).toContain("first\nsecond");
  expect(m.text).not.toMatch(/old|unauthorized|last response/);
  expect(m.text.endsWith("current")).toBe(true);
});

test("Discord shares typing per channel until all overlapping turns finish or abort", async () => {
  const { io, calls, options } = stub({
    typing_indicator: true,
    reactions: false,
    history_backfill: false,
    auto_thread: false,
  });
  const m = inbound(event("<@42> ping"), "42", options)!;
  const running = new AbortController();
  await io.prepare!(m, signal);
  await io.prepare!({ ...m, id: "101" }, running.signal);
  await io.finish!(m, false, signal);
  expect(calls.map((c) => c.path)).toEqual(["/api/v10/channels/20/typing"]);
  running.abort();
  await io.prepare!({ ...m, id: "102" }, signal);
  await io.send({ ...m, id: "102" }, "done", signal);
  expect(calls.filter((c) => c.path.endsWith("/typing"))).toHaveLength(2);
});

test("personal Discord YAML preserves large IDs, environment references and parent/thread scopes", () => {
  const id = "900000000000000001";
  const input = [
    "platforms:",
    "  discord:",
    "    token: ${BUDDY_TOKEN}",
    "    allowed_users: ['<@!" + id + ">']",
    "    allowed_channels: [20]",
    "    extra:",
    "      allowed_roles: [" + id + "]",
    "      ignored_channels: ['99']",
    "      reply_to_mode: off",
  ].join("\n");
  const result = parseSettings(input, { BUDDY_TOKEN: token, DISCORD_AUTO_THREAD: "no" });
  const p = result.profiles[0];
  if (p?.kind !== "personal" || p.transport.type !== "discord") throw new Error("Unexpected profile");
  expect(p.allow).toEqual([id]);
  expect(p.transport.options).toMatchObject({
    tokenEnv: "BUDDY_TOKEN",
    allowedRoles: [id],
    autoThread: false,
    replyToMode: "off",
  });
  expect(JSON.stringify(result)).not.toContain(token);
  const m = inbound(event("hello", { ...thread, author: { id } }), "42", p.transport.options)!;
  expect(admitted(p, m)).toBe(true);
  expect(admitted(p, { ...m, room: "21" })).toBe(false);
  expect(() => parseSettings(input.replace("${BUDDY_TOKEN}", token), {})).toThrow(/Invalid discord/);
});

test("Discord only grants opted-in DM roles from the named guild and matching member", async () => {
  const stop = new AbortController();
  const rows: Message[] = [];
  const { io, calls } = stub({ allowed_roles: ["99"], dm_role_auth_guild: "10" }, () =>
    Response.json({ user: { id: "51" }, roles: ["99"] }),
  );
  const login = spyOn(Client.prototype, "login").mockImplementation(async function (this: Client) {
    Object.defineProperty(this, "user", { value: { id: "42" }, configurable: true });
    for (const sender of ["51", "52", "51"])
      this.emit(Events.MessageCreate, event("hello", { guildId: null, author: { id: sender } }));
    return token;
  });
  try {
    await io.listen(async (m) => {
      rows.push(m);
      if (rows.length === 3) stop.abort();
    }, stop.signal);
  } finally {
    login.mockRestore();
  }
  expect(calls.map((c) => c.path)).toEqual([
    "/api/v10/guilds/10/members/51",
    "/api/v10/guilds/10/members/52",
  ]);
  expect(rows.find((m) => m.sender === "51")?.roleGranted).toBe(true);
  expect(rows.find((m) => m.sender === "52")?.roleGranted).toBeUndefined();
});

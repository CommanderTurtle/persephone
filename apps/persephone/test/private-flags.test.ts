import { expect, test } from "bun:test";
import { HANG_DEADLINE_MS } from "../../gateway/test/test-support.ts";
import type { Message } from "../src/platform.ts";
import { privateSettings } from "../src/platforms/private-settings.ts";
import { parseSettings } from "../src/settings.ts";
import { transport } from "../src/setup.ts";
import { signal } from "../src/platforms/signal.ts";
import { slackClient } from "../src/platforms/slack.ts";
import { bluebubbles } from "../src/platforms/bluebubbles.ts";

const account = "+15555550111";
const peer = "+15555550112";
const hostname = "127.0.0.1";
const secret = () => "SYNTHETIC_TEST_PASSWORD&+";
const withDeadline = () => AbortSignal.timeout(HANG_DEADLINE_MS);

test("documented personal messaging YAML normalizes and constructs all three clients", async () => {
  const guide = await Bun.file(new URL("../docs/private-flags.md", import.meta.url)).text();
  const parsed = parseSettings(guide.match(/```yaml\s+([\s\S]*?)```/)![1]!, {});
  expect(parsed.profiles.map((p) => p.id).sort()).toEqual(["bluebubbles", "signal", "slack"]);
  for (const p of parsed.profiles) {
    if (p.kind !== "personal") throw new Error("Expected a personal profile");
    expect(transport(p, secret).sendHome).toBeFunction();
  }
});

test("private flags: strict Hermes keys, environment priority and no inline secrets", () => {
  expect(
    privateSettings(
      "slack",
      { require_mention: true },
      {
        SLACK_REQUIRE_MENTION: "off",
        SLACK_FREE_RESPONSE_CHANNELS: "C1, C2",
        SLACK_APP_TOKEN: secret(),
      },
    ),
  ).toMatchObject({
    appTokenEnv: "SLACK_APP_TOKEN",
    botTokenEnv: "SLACK_BOT_TOKEN",
    hermes: {
      require_mention: false,
      free_response_channels: ["C1", "C2"],
      allow_bots: "none",
      reply_to_mode: "first",
      reply_in_thread: true,
    },
  });
  expect(privateSettings("signal", {}, { SIGNAL_ACCOUNT: account })).toMatchObject({
    account,
    url: "http://127.0.0.1:8080",
    hermes: { ignore_stories: true, require_mention: false, group_allowed_users: [] },
  });
  expect(privateSettings("bluebubbles", {}, { BLUEBUBBLES_PASSWORD: secret() })).toMatchObject({
    passwordEnv: "BLUEBUBBLES_PASSWORD",
    hermes: { webhook_port: 8645, require_mention: false, send_read_receipts: true },
  });
  for (const flags of [
    { webhook_host: "0.0.0.0" },
    { password: secret() },
    { allow_bot: true },
    { require_mention: "maybe" },
  ]) {
    expect(() => privateSettings("bluebubbles", flags, {})).toThrow(
      /^Invalid bluebubbles messaging setting;/,
    );
  }
  expect(() =>
    bluebubbles(
      privateSettings("bluebubbles", { inbound: "webhook", server_url: "https://example.org" }, {}),
      secret,
    ),
  ).toThrow();
});

test("Slack routes authorized threaded follow-ups, respects direct/channel filters and sends rich blocks", async () => {
  const stop = new AbortController();
  const events = [
    { text: "hello" },
    { text: "HELLO ASSISTANT" },
    { text: "<@UBOT> !status", bot_id: "B" },
    { text: "not tagged", channel: "C2" },
    { text: "<@UBOT> ignored", channel: "C3" },
    { text: "<@U4> ignored", channel: "C2" },
    { text: "@bot", channel: "D1", channel_type: "im" },
    { text: "external", channel: "D1", channel_type: "im", team: "TOTHER" },
  ];
  const posted: Record<string, unknown>[] = [];
  const ephemeral: Record<string, unknown>[] = [];
  const seen: Message[] = [];
  const server = Bun.serve({
    hostname,
    port: 0,
    fetch(req, server) {
      if (!server.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        for (const channel_id of ["C5", "D1", "C3", "G7"])
          ws.send(
            JSON.stringify({
              type: "slash_commands",
              envelope_id: "command" + channel_id,
              payload: {
                team_id: "T",
                channel_id,
                user_id: "U1",
                command: "/hermes",
                text: channel_id === "G7" ? "why?" : "status",
                container: channel_id === "C5" ? { thread_ts: "1.2" } : {},
                response_url: "SYNTHETIC_PRIVATE_ROUTE",
              },
            }),
          );
        events.forEach((event, i) =>
          ws.send(
            JSON.stringify({
              type: "events_api",
              envelope_id: "id" + i,
              payload: {
                team_id: "T",
                event: { type: "message", ts: "1." + i, user: "U1", channel: "C1", ...event },
              },
            }),
          ),
        );
      },
      message(ws, data) {
        if (JSON.parse(String(data)).envelope_id !== "id7") return;
        for (const reaction of ["thumbsup", "warning"])
          ws.send(
            JSON.stringify({
              type: "events_api",
              envelope_id: "r" + reaction,
              payload: {
                team_id: "T",
                event: {
                  type: "reaction_added",
                  event_ts: "1.8",
                  item: { type: "message", channel: "C1", ts: "0.1" },
                  user: "U1",
                  reaction,
                },
              },
            }),
          );
        ws.send(
          JSON.stringify({
            type: "events_api",
            envelope_id: "last",
            payload: {
              team_id: "T",
              event: {
                type: "message",
                ts: "2.0",
                thread_ts: "0.1",
                user: "U1",
                channel: "C1",
                text: "follow up",
              },
            },
          }),
        );
      },
    },
  });
  const factory = slackClient(
    async (url, init) => {
      if (url.pathname.endsWith("/auth.test"))
        return Response.json({ ok: true, team_id: "T", user_id: "UBOT" });
      if (url.pathname.endsWith("/apps.connections.open"))
        return Response.json({ ok: true, url: "wss://wss.slack.com/test" });
      if (url.pathname.endsWith("/chat.postMessage")) posted.push(JSON.parse(String(init.body)));
      if (url.pathname.endsWith("/chat.postEphemeral")) ephemeral.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    },
    () => new WebSocket("ws://127.0.0.1:" + server.port),
  );
  const client = factory(
    privateSettings(
      "slack",
      {
        mention_patterns: ["hello assistant"],
        free_response_channels: ["C2"],
        ignored_channels: ["C3"],
        reaction_triggers: ["thumbsup"],
        ignore_other_user_mentions: true,
        allow_bots: "mentions",
        reply_broadcast: true,
        rich_blocks: true,
        unfurl_media: false,
        thread_followup_silence: true,
      },
      {},
    ),
    secret,
  );
  const root = {
    id: "0.1",
    room: "C1",
    thread: "0.1",
    sender: "U1",
    guild: "T",
    text: "hello",
    addressed: true,
    direct: false,
  };
  try {
    await client.send(root, "# Heading\n\n| A | B |\n| --- | --- |\n| 1 | 2 |", withDeadline());
    await client.send({ ...root, chunkIndex: 1 }, "next", withDeadline());
    await client.sendHome!({ id: "C5", threadId: "4.2" }, "delivery", withDeadline());
    await client.listen(
      async (m) => {
        seen.push(m);
        if (m.id === "2.0") stop.abort();
      },
      AbortSignal.any([stop.signal, withDeadline()]),
    );
    expect(seen.map((m) => [m.id, m.addressed, m.thread])).toEqual([
      ["slash:commandC5", true, "1.2"],
      ["slash:commandD1", true, undefined],
      ["slash:commandG7", true, undefined],
      ["1.0", false, "1.0"],
      ["1.1", true, "1.1"],
      ["1.2", true, "1.2"],
      ["1.3", true, "1.3"],
      ["1.5", false, "1.5"],
      ["1.6", false, "1.6"],
      ["1.8", true, "0.1"],
      ["2.0", true, "0.1"],
    ]);
    expect(posted[0]).toMatchObject({
      channel: "C1",
      thread_ts: "0.1",
      reply_broadcast: true,
      unfurl_media: false,
    });
    expect(seen.at(-1)?.route?.allowSilence).toBe("1");
    expect(seen.at(-2)?.text).toBe("reaction:add:thumbsup");
    expect((posted[0]!.blocks as { type: string }[]).map((b) => b.type)).toEqual(["header", "table"]);
    expect(posted[0]).not.toHaveProperty("unfurl_links");
    expect(posted[1]).toHaveProperty("thread_ts", "0.1");
    expect(posted[1]).not.toHaveProperty("reply_broadcast");
    expect(posted[2]).toMatchObject({ channel: "C5", thread_ts: "4.2" });
    expect(seen[0]?.text).toBe("/status");
    expect(seen[2]?.text).toBe("/btw why?");
    expect(seen.find((m) => m.id === "1.2")?.text).toBe("/status");
    await client.send(seen[0]!, "commands", withDeadline());
    expect(posted).toHaveLength(3);
    expect(ephemeral).toEqual([{ channel: "C5", user: "U1", thread_ts: "1.2", text: "commands", parse: "none" }]);
    await client.send(seen[1]!, "commands", withDeadline());
    expect(posted[3]).not.toHaveProperty("thread_ts");
    expect(JSON.stringify(seen)).not.toContain("SYNTHETIC_PRIVATE_ROUTE");
  } finally {
    stop.abort();
    await server.stop(true);
  }
});

test("Slack falls back on explicit block rejection only, never on uncertain delivery", async () => {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let uncertain = false;
  const factory = slackClient(
    async (url, init) => {
      const method = url.pathname.slice(5);
      const body = JSON.parse(String(init.body));
      calls.push({ method, body });
      if (method === "chat.postMessage") {
        if (uncertain) throw new Error(secret());
        if (body.blocks) return Response.json({ ok: false, error: "invalid_blocks" });
      }
      return Response.json({ ok: true });
    },
    () => {
      throw new Error("No network expected");
    },
  );
  const client = factory(
    privateSettings(
      "slack",
      { rich_blocks: true, suggested_prompts: [{ title: "Plan", message: "Plan next" }] },
      {},
    ),
    secret,
  );
  const m = {
    id: "1.0",
    room: "D1",
    sender: "U1",
    thread: "1.0",
    text: "hello",
    route: { react: "yes" },
    direct: true,
    addressed: false,
  };
  await client.prepare!(m, withDeadline());
  await client.send(m, "done", withDeadline());
  await client.finish!(m, true, withDeadline());
  expect(calls.filter((c) => c.method === "chat.postMessage").map((c) => !!c.body.blocks)).toEqual([
    true,
    false,
  ]);
  expect(calls.filter((c) => c.method === "assistant.threads.setStatus").map((c) => c.body.status)).toEqual([
    "is thinking...",
    "",
  ]);
  expect(calls.map((c) => c.method)).toContain("assistant.threads.setSuggestedPrompts");
  expect(calls.map((c) => c.method)).toContain("assistant.threads.setTitle");
  expect(calls.filter((c) => c.method === "reactions.add").map((c) => c.body.name)).toEqual([
    "eyes",
    "white_check_mark",
  ]);
  uncertain = true;
  await expect(client.send(m, "try", withDeadline())).rejects.toThrow("Messaging request failed");
  expect(calls.filter((c) => c.method === "chat.postMessage")).toHaveLength(3);
});

test("BlueBubbles authenticates registered callbacks, gates mentions and scopes receipts to admitted messages", async () => {
  const probe = Bun.serve({
    hostname,
    port: 0,
    fetch() {
      return new Response(null);
    },
  });
  const port = probe.port;
  await probe.stop(true);
  const stop = new AbortController();
  const registered = Promise.withResolvers<string>();
  const hooks: object[] = [];
  const actions: string[] = [];
  const sends: object[] = [];
  const room = "iMessage;+;thread";
  const server = Bun.serve({
    hostname,
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.searchParams.get("password") !== secret()) return new Response(null, { status: 401 });
      const path = u.pathname.replace("/api/v1/", "");
      if (path === "server/info")
        return Response.json({ status: 200, data: { private_api: true, helper_connected: true } });
      if (path === "webhook") {
        if (req.method === "GET") return Response.json({ status: 200, data: hooks });
        const { url } = (await req.json()) as { url: string };
        hooks.push({ id: 1, url });
        registered.resolve(url);
      } else if (path === "webhook/1" && req.method === "DELETE") hooks.pop();
      else if (path === "message/text") sends.push(await req.json());
      else actions.push(req.method + " " + decodeURIComponent(path));
      return Response.json({ status: 200, data: {} });
    },
  });
  const config = privateSettings(
    "bluebubbles",
    { server_url: server.url.origin, webhook_port: port, require_mention: true },
    {},
  );
  const client = bluebubbles(config, secret);
  const messages: Message[] = [];
  const scope = AbortSignal.any([stop.signal, withDeadline()]);
  const listener = client.listen(async (m) => {
    messages.push(m);
  }, scope);
  try {
    const url = new URL(
      await Promise.race([
        registered.promise,
        listener.then(() => {
          throw new Error("Webhook didn't start");
        }),
      ]),
    );
    expect(url.pathname).toBe("/bluebubbles-webhook");
    const body = (text: string) =>
      JSON.stringify({
        type: "new-message",
        data: {
          text,
          isFromMe: false,
          guid: "M1",
          chatGuid: room,
          handle: { address: peer },
        },
      });
    const bad = new URL(url);
    bad.search = "";
    expect((await fetch(bad, { method: "POST", body: body("hermes ask") })).status).toBe(401);
    for (const text of ["team@hermes.org", "Hey @Hermes agent, help"]) {
      expect((await fetch(url, { method: "POST", body: body(text) })).status).toBe(200);
    }
    expect(messages.map((m) => [m.text, m.addressed])).toEqual([
      ["team@hermes.org", false],
      ["Hey help", true],
    ]);
    expect(actions).toEqual([]);
    const m = await client.prepare!(messages[1]!, scope);
    await client.send(m, "**first**\n\n[second](https://example.org)", scope);
    await client.finish!(m, true, scope);
    expect(actions.sort()).toEqual([
      "DELETE chat/" + room + "/typing",
      "POST chat/" + room + "/read",
      "POST chat/" + room + "/typing",
    ]);
    expect(sends[0]).toMatchObject({
      method: "private-api",
      chatGuid: room,
      selectedMessageGuid: "M1",
      message: "first",
    });
    expect(sends[1]).toMatchObject({ message: "second https://example.org" });
  } finally {
    stop.abort();
    await listener;
    await server.stop(true);
  }
  expect(hooks).toEqual([]);
});

test("Signal separates group authorization, alias mentions, self-notes and outbound echoes", async () => {
  const uuid = "11111111-2222-3333-4444-555555555555";
  const stop = new AbortController();
  const calls: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname,
    port: 0,
    async fetch(req) {
      if (req.method === "POST") {
        const { id, params } = (await req.json()) as { id: string; params: Record<string, unknown> };
        calls.push(params);
        if (params.message === "uncertain") return new Response(null, { status: 502 });
        return Response.json({ id, result: { timestamp: 20 } });
      }
      const groupInfo = { groupId: "groupA" };
      const group = (timestamp: number, message: string, groupId = groupInfo.groupId) => ({
        sourceNumber: peer,
        sourceUuid: uuid,
        dataMessage: { timestamp, message, groupInfo: { groupId } },
      });
      const note = (timestamp: number, destination = account, message = "note") => ({
        sourceNumber: account,
        syncMessage: { sentMessage: { destination, timestamp, message } },
      });
      const events = [
        group(1, "@" + account + " not mine", "other"),
        group(2, "quiet"),
        group(3, "@" + account + " please"),
        group(4, "@" + account + "7"),
        { sourceNumber: peer, dataMessage: {
          timestamp: 5, message: "\uFFFC ask \uFFFC @" + account + "7", groupInfo,
          mentions: [{ number: account, start: 0 }, { number: peer, start: 6 }],
        } },
        note(19, account, "uncertain"),
        note(20),
        note(21, peer),
        note(22),
      ];
      return new Response(
        events.map((envelope) => "data: " + JSON.stringify({ envelope }) + "\n\n").join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const client = signal(
    privateSettings(
      "signal",
      { account, http_url: server.url.origin, require_mention: true },
      { SIGNAL_GROUP_ALLOWED_USERS: "groupA" },
    ),
    secret,
  );
  const messages: Message[] = [];
  try {
    await client.sendHome!({ id: "group:groupA" }, "scheduled", withDeadline());
    await expect(client.sendHome!({ id: account }, "uncertain", withDeadline())).rejects.toThrow(
      "Messaging request failed",
    );
    await client.listen(
      async (m) => {
        messages.push(m);
        if (m.text === "note") stop.abort();
      },
      AbortSignal.any([stop.signal, withDeadline()]),
    );
    expect(messages.map((m) => [m.text, m.addressed])).toEqual([
      ["quiet", false],
      ["please", true],
      ["@" + account + "7", false],
      ["ask \uFFFC @" + account + "7", true],
      ["note", false],
    ]);
    expect(messages.at(-1)?.id).toBe(account + ":22");
    expect(messages[1]?.senderAlt).toBe(uuid);
    await client.send(messages[1]!, "done", withDeadline());
    expect(calls).toEqual([
      { account, groupId: "groupA", message: "scheduled" },
      { account, recipient: [account], message: "uncertain" },
      {
        account,
        groupId: "groupA",
        quoteTimestamp: 3,
        quoteAuthor: peer,
        quoteMessage: "please",
        message: "done",
      },
    ]);
  } finally {
    stop.abort();
    await server.stop(true);
  }
});

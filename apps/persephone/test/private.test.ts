import { HANG_DEADLINE_MS } from "../../gateway/test/test-support.ts";
import { expect, test } from "bun:test";
import { admitted, config } from "../src/config.ts";
import type { Message } from "../src/platform.ts";
import { bluebubbles } from "../src/platforms/bluebubbles.ts";
import { signal } from "../src/platforms/signal.ts";
import { slack, slackClient } from "../src/platforms/slack.ts";

const account = "+15555550111";
const phone = "+15555550112";
const secret = (name: string) => "SYNTHETIC_" + name + "&=+";
const hostname = "127.0.0.1";

test("documented personal profiles parse and construct without network access", async () => {
  const guide = await Bun.file(new URL("../PRIVATE.md", import.meta.url)).text();
  const profiles = Array.from(guide.matchAll(/```json\s+([\s\S]*?)```/g), (match) => ({
    ...JSON.parse(match[1]!),
    cwd: process.cwd(),
  }));
  const parsed = config.parse({ profiles });
  expect(parsed.profiles.length).toBe(3);
  for (const profile of parsed.profiles) {
    if (
      profile.kind !== "personal" ||
      profile.transport.type === "discord" ||
      profile.transport.type === "teams"
    )
      throw new Error("Unexpected example");
    const factory = { slack, signal, bluebubbles }[profile.transport.type];
    expect(factory(profile.transport.options, secret).listen).toBeFunction();
  }
});

function access(allow: string[], rooms: string[], type: "slack" | "signal" | "bluebubbles") {
  const [profile] = config.parse({
    profiles: [
      {
        id: "example",
        kind: "personal",
        allow,
        rooms,
        cwd: process.cwd(),
        transport: { type, options: type === "signal" ? { account } : {} },
      },
    ],
  }).profiles;
  if (profile?.kind !== "personal") throw new Error();
  return (message: Message) => admitted(profile, message);
}

test("private transport options reject broad access, invalid secrets, and unsafe origins", () => {
  for (const url of ["http://example.org", "https://user:pass@example.org", "http://127.0.0.1/?x", "bad"]) {
    expect(() => signal({ account, url }, secret)).toThrow();
    expect(() => bluebubbles({ url }, secret)).toThrow();
  }
  expect(() => slack({ allowAll: true }, secret)).toThrow();
  expect(() => slack({ appTokenEnv: "xapp-not-a-variable" }, secret)).toThrow();
  expect(() => slack({}, () => " ")).toThrow();
  expect(() => signal({ account: "invalid" }, secret)).toThrow();
  expect(() => signal({ account, mention: "" }, secret)).toThrow();
  expect(() => bluebubbles({ passwordEnv: ["SECRET"] }, secret)).toThrow();
  expect(() => bluebubbles({ pollMs: 0 }, secret)).toThrow();
  expect(() => bluebubbles({ password: secret("RAW") }, secret)).toThrow("Unknown messaging option");
  expect(() => access(["*"], [], "signal")).toThrow();
  expect(() => access([], [], "slack")).toThrow();
});

test("Socket Mode acks all envelopes, scopes events to the bot workspace and preserves threads", async () => {
  const stop = new AbortController();
  const acks: unknown[] = [];
  const event = { type: "message", user: "U1", text: "hello", channel: "D1", channel_type: "im" };
  const group = { ...event, channel: "C1", channel_type: "channel", thread_ts: "9.1" };
  const envelopes = [
    { event: { ...event, user: "UBOT" } },
    { event: { ...event, bot_id: "B1" } },
    { event: { ...event, subtype: "message_changed" } },
    { event, team_id: "OTHER" },
    { event },
    { event: group },
    { event: { ...group, type: "app_mention", text: "<@UBOT> a &lt; b" } },
  ];
  const server = Bun.serve({
    hostname,
    port: 0,
    fetch(req, server) {
      if (!server.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "hello" }));
        envelopes.forEach(({ event, team_id = "T1" }, i) =>
          ws.send(
            JSON.stringify({
              type: "events_api",
              envelope_id: "e" + i,
              payload: { team_id, event: { ...event, ts: "10." + i } },
            }),
          ),
        );
      },
      message(_, data) {
        acks.push(JSON.parse(String(data)));
        if (acks.length === envelopes.length) stop.abort();
      },
    },
  });
  const calls: { path: string; auth: string | null; body: unknown }[] = [];
  const factory = slackClient(
    async (url, init) => {
      calls.push({
        path: url.pathname,
        auth: new Headers(init.headers).get("authorization"),
        body: JSON.parse(String(init.body)),
      });
      if (url.pathname.endsWith("/auth.test"))
        return Response.json({ ok: true, user_id: "UBOT", team_id: "T1" });
      if (url.pathname.endsWith("/apps.connections.open")) {
        return Response.json({ ok: true, url: "wss://wss.slack.com/link/?ticket=SYNTHETIC" });
      }
      return Response.json({ ok: true });
    },
    () => new WebSocket("ws://127.0.0.1:" + server.port),
  );
  const client = factory({ appTokenEnv: "MY_APP" }, secret);
  const messages: Message[] = [];
  try {
    await client.listen(
      async (m) => {
        messages.push(m);
      },
      AbortSignal.any([stop.signal, AbortSignal.timeout(HANG_DEADLINE_MS)]),
    );
    expect(acks).toEqual(envelopes.map((_, i) => ({ envelope_id: "e" + i })));
    expect(messages.map(access(["U1"], ["C1"], "slack"))).toEqual([true, false, true]);
    expect(messages.map(access(["U2"], ["C1"], "slack"))).toEqual([false, false, false]);
    expect(messages[2]).toEqual({
      id: "10.6",
      room: "C1",
      sender: "U1",
      guild: "T1",
      thread: "9.1",
      text: "a < b",
      addressed: true,
      direct: false,
    });
    await client.send(messages[2]!, "<!channel>", AbortSignal.timeout(HANG_DEADLINE_MS));
    const bot = "Bearer " + secret("SLACK_BOT_TOKEN");
    expect(calls).toEqual([
      { path: "/api/auth.test", auth: bot, body: {} },
      { path: "/api/apps.connections.open", auth: "Bearer " + secret("MY_APP"), body: {} },
      {
        path: "/api/chat.postMessage",
        auth: bot,
        body: {
          channel: "C1",
          thread_ts: "9.1",
          text: "&lt;!channel&gt;",
          parse: "none",
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        },
      },
    ]);
  } finally {
    stop.abort();
    await server.stop(true);
  }
});

test("signal-cli decodes SSE, resumes after disconnect, and addresses JSON-RPC sends", async () => {
  const stop = new AbortController();
  const connections: [string | null, string | null][] = [];
  const requests: unknown[] = [];
  const direct = { sourceNumber: phone, timestamp: 111, dataMessage: { message: "hello 🌙" } };
  const groupInfo = { groupId: "e3Rlc3R9=" };
  const group = { ...direct, timestamp: 222, dataMessage: { message: "@bot ask", groupInfo } };
  const server = Bun.serve({
    hostname,
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/v1/events") {
        connections.push([url.searchParams.get("account"), req.headers.get("Last-Event-ID")]);
        const frames =
          connections.length === 1
            ? [
                { account: phone, envelope: direct },
                { account, envelope: { ...direct, sourceNumber: account } },
                { account, envelope: { ...direct, dataMessage: { message: "bad group", groupInfo: {} } } },
                { account, envelope: { syncMessage: { sentMessage: direct } } },
                { account, envelope: direct },
              ]
            : [
                { account, envelope: { ...group, dataMessage: { message: "@botany", groupInfo } } },
                { account, envelope: group },
              ];
        const data =
          ": keepalive\r\n\r\ndata: not-json\n\n" +
          frames
            .map(
              (body, i) =>
                "id: seq-" + i + "\r\nevent: receive\r\ndata: " + JSON.stringify(body) + "\r\n\r\n",
            )
            .join("");
        const bytes = Buffer.from(data);
        const body = new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i, i + 7));
            controller.close();
          },
        });
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.pathname === "/api/v1/rpc") {
        const { id, ...rpc } = (await req.json()) as { id: string };
        requests.push(rpc);
        return Response.json({ jsonrpc: "2.0", id, result: { timestamp: 333 } });
      }
      return new Response(null, { status: 404 });
    },
  });
  const messages: Message[] = [];
  const client = signal({ account, url: server.url.origin, mention: "@bot" }, secret);
  try {
    await client.listen(
      async (message) => {
        messages.push(message);
        if (message.text === "ask") stop.abort();
      },
      AbortSignal.any([stop.signal, AbortSignal.timeout(HANG_DEADLINE_MS)]),
    );
    expect(connections).toEqual([
      [account, null],
      [account, "seq-4"],
    ]);
    expect(messages.map(access([phone], [groupInfo.groupId], "signal"))).toEqual([true, false, true]);
    expect(messages.map(access([phone], [], "signal"))).toEqual([true, false, false]);
    expect(messages[0]!.text).toBe("hello 🌙");
    for (const m of [messages[0]!, messages[2]!])
      await client.send(m, "done", AbortSignal.timeout(HANG_DEADLINE_MS));
    expect(requests).toEqual(
      [{ recipient: [phone] }, groupInfo].map((target) => ({
        jsonrpc: "2.0",
        method: "send",
        params: { account, message: "done", ...target },
      })),
    );
  } finally {
    stop.abort();
    await server.stop(true);
  }
});

test("BlueBubbles pages from startup, filters unsafe events and replies only to the incoming GUID", async () => {
  const stop = new AbortController();
  const direct = "iMessage;-;" + phone;
  const group = "any;+;chat123";
  const queries: { after: number; before: number; offset: number; limit: number; sort: string }[] = [];
  const sends: unknown[] = [];
  const server = Bun.serve({
    hostname,
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.searchParams.get("password") !== secret("BLUEBUBBLES_PASSWORD")) {
        return new Response(null, { status: 401 });
      }
      if (url.pathname === "/api/v1/message/text") {
        sends.push(await req.json());
        return Response.json({ status: 200, data: { error: 0 } });
      }
      if (url.pathname !== "/api/v1/message/query") return new Response(null, { status: 404 });
      const query = (await req.json()) as (typeof queries)[number];
      queries.push(query);
      const message = {
        guid: "1",
        isFromMe: false,
        text: "hello",
        chats: [{ guid: direct, style: 45 }],
        handle: { address: phone, service: "iMessage" },
        dateCreated: query.before,
      };
      const data =
        query.offset === 0
          ? Array.from({ length: 100 }, (_, i) => ({ ...message, guid: "self" + i, isFromMe: true }))
          : [
              { ...message, dateCreated: query.after - 60_000 },
              { ...message, chats: [{ guid: direct }, { guid: group }] },
              { ...message, chats: [{ guid: group, style: 45 }] },
              { ...message, handle: { address: phone, service: "SMS" } },
              { ...message, associatedMessageType: 2000 },
              { ...message, isAutoReply: true },
              message,
              message,
              { ...message, guid: "2", chats: [{ guid: group }] },
              { ...message, guid: "3", chats: [{ guid: group }], text: "@persephone ask" },
            ];
      return Response.json({ status: 200, data });
    },
  });
  const client = bluebubbles({ url: server.url.origin }, secret);
  const messages: Message[] = [];
  try {
    await client.listen(
      async (message) => {
        messages.push(message);
        if (message.id === "3") stop.abort();
      },
      AbortSignal.any([stop.signal, AbortSignal.timeout(HANG_DEADLINE_MS)]),
    );
    expect(queries.map((q) => q.offset)).toEqual([0, 100]);
    expect(queries[0]).toMatchObject({ with: ["chats", "handle"], sort: "ASC", limit: 100 });
    expect(messages.map(access([phone], [group], "bluebubbles"))).toEqual([true, false, true]);
    expect(messages.map(access([phone], [], "bluebubbles"))).toEqual([true, false, false]);
    for (const m of [messages[0]!, messages[2]!])
      await client.send(m, "answer", AbortSignal.timeout(HANG_DEADLINE_MS));
    expect(sends).toEqual(
      [direct, group].map((chatGuid) => ({
        chatGuid,
        tempGuid: expect.any(String),
        method: "apple-script",
        message: "answer",
      })),
    );
  } finally {
    stop.abort();
    await server.stop(true);
  }
});

test("failed messaging requests never follow redirects, leak upstream details, or retry uncertain sends", async () => {
  const message: Message = { id: "1", room: phone, sender: phone, text: "x", direct: true, addressed: false };
  const paths: string[] = [];
  const server = Bun.serve({
    hostname,
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      paths.push(path);
      if (path === "/api/v1/message/text") return Response.redirect(new URL("/other", req.url));
      return Response.json({ error: { message: secret("UPSTREAM") } });
    },
  });
  try {
    const url = server.url.origin;
    const bb = bluebubbles({ url }, secret);
    const sg = signal({ url, account }, secret);
    await expect(bb.send(message, "answer", AbortSignal.timeout(HANG_DEADLINE_MS))).rejects.toThrow(
      "Messaging request failed",
    );
    await expect(sg.send(message, "answer", AbortSignal.timeout(HANG_DEADLINE_MS))).rejects.toThrow(
      "Signal send failed",
    );
    await expect(bb.send(message, "answer", AbortSignal.abort())).rejects.toThrow("Messaging request failed");
    expect(paths).toEqual(["/api/v1/message/text", "/api/v1/rpc"]);
  } finally {
    await server.stop(true);
  }
});

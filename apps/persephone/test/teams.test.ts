import { HANG_DEADLINE_MS } from "../../gateway/test/test-support.ts";
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { request } from "node:http";
import type { Message } from "../src/platform.ts";
import { teams, teamsConnector } from "../src/platforms/teams.ts";
import { teamsSettings } from "../src/platforms/teams-settings.ts";
import { parseSettings } from "../src/settings.ts";
import { transport } from "../src/setup.ts";
import { admitted } from "../src/config.ts";

const appId = "11111111-1111-4111-a111-111111111111";
const tenantId = "22222222-2222-4222-a222-222222222222";
const sender = "33333333-3333-4333-a333-333333333333";
const serviceUrl = "https://smba.trafficmanager.net/amer/";
const issuer = "https://api.botframework.com";
const discovery = "https://login.botframework.com/v1/.well-known/";
const secret = "SYNTHETIC_TEAMS_CLIENT_SECRET&%+";
const access = "SYNTHETIC_TEAMS_BEARER";
const activity = {
  type: "message",
  serviceUrl,
  channelId: "msteams",
  id: "777",
  text: " hello ",
  from: { id: "29:user", aadObjectId: sender },
  recipient: { id: "28:" + appId },
  conversation: { conversationType: "personal", id: "a:example", tenantId },
  channelData: { tenant: { id: tenantId } },
};

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const teamsEnv = { TEAMS_CLIENT_ID: appId, TEAMS_TENANT_ID: tenantId, TEAMS_CLIENT_SECRET: secret };

test("Teams maps Hermes defaults and explicit overrides without resolving the password", () => {
  const defaults = teamsSettings({}, teamsEnv);
  expect(defaults).toMatchObject({
    appId,
    tenantId,
    clientSecretEnv: "TEAMS_CLIENT_SECRET",
    port: 3978,
    host: "127.0.0.1",
    serviceUrl: "https://smba.trafficmanager.net/teams/",
    requireMention: false,
    replyToMode: "first",
    textFormat: "markdown",
  });
  expect(JSON.stringify(defaults)).not.toContain(secret);
  const custom = teamsSettings(
    {
      client_id: "${TEAM_APP}",
      tenant_id: tenantId,
      clientSecretEnv: "MY_PASSWORD",
      require_mention: false,
      reply_to_mode: "off",
    },
    {
      TEAM_APP: appId,
      TEAMS_PORT: "4242",
      TEAMS_REQUIRE_MENTION: "yes",
      TEAMS_HOST: "::1",
      MY_PASSWORD: secret,
      TEAMS_SERVICE_URL: serviceUrl,
    },
  );
  expect(custom).toMatchObject({
    appId,
    tenantId,
    clientSecretEnv: "MY_PASSWORD",
    host: "::1",
    port: 4242,
    serviceUrl,
    requireMention: true,
    replyToMode: "off",
  });
  teams(custom, (name) => {
    expect(name).toBe("MY_PASSWORD");
    return secret;
  });
  expect(JSON.stringify(custom)).not.toContain(secret);
  expect(
    teamsSettings({ require_mention: true }, { ...teamsEnv, TEAMS_REQUIRE_MENTION: "off" }).requireMention,
  ).toBe(false);
  for (const bad of [
    { client_secret: secret },
    { clientSecretEnv: "X", client_secret_env: "Y" },
    { host: "0.0.0.0" },
    { port: "3978other" },
    { require_mention: "sometimes" },
    { require_mention: "${MISSING}" },
    { reply_to_mode: "none" },
    { client_id: "bad" },
    { tenant_id: "common" },
    { service_url: "https://attacker.trafficmanager.net/teams/" },
    { approval_cards: true },
  ])
    expect(() => teamsSettings(bad, teamsEnv)).toThrow();
});

test("Teams YAML reaches the transport with opaque room IDs and a named credential", () => {
  const source = [
    "platforms:",
    "  teams:",
    "    enabled: true",
    "    extra:",
    '      client_secret: "${MY_PASSWORD}"',
    "      port: 4040",
    "    require_mention: true",
    "    allowed_channels: ['19:AbC@thread.tacv2']",
  ].join("\n");
  const env = { ...teamsEnv, TEAMS_ALLOWED_USERS: sender };
  const [profile] = parseSettings(source, env).profiles;
  if (profile?.kind !== "personal" || profile.transport.type !== "teams")
    throw new Error("Missing Teams profile");
  expect(profile.transport.options).toMatchObject({
    clientSecretEnv: "MY_PASSWORD",
    port: 4040,
    requireMention: true,
  });
  const incoming = {
    id: "123",
    sender,
    room: "19:AbC@thread.tacv2",
    text: "test",
    direct: false,
    addressed: true,
  };
  expect(admitted(profile, incoming)).toBe(true);
  expect(admitted(profile, { ...incoming, sender: appId })).toBe(false);
  expect(admitted(profile, { ...incoming, room: incoming.room.toLowerCase() })).toBe(false);
  const adapter = transport(profile, (name) => {
    expect(name).toEqual("MY_PASSWORD");
    return secret;
  });
  expect(adapter.sendHome).toBeFunction();
  expect(() => parseSettings(source.replace("${MY_PASSWORD}", secret), env)).toThrow();
});

function jwt(payload = {}, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const parts = [
    { alg: "RS256", kid: "current", ...header },
    { iss: issuer, aud: appId, nbf: now - 30, exp: now + 120, serviceurl: serviceUrl, ...payload },
  ]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  return (
    "Bearer " + parts + "." + sign("RSA-SHA256", Buffer.from(parts), keys.privateKey).toString("base64url")
  );
}

async function setup(overrides: Record<string, () => Response | Promise<Response>> = {}, options = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const messages: Message[] = [];
  const controller = new AbortController();
  const factory = teamsConnector(async (url, init) => {
    calls.push({ url, init });
    const custom = overrides[url];
    if (custom) return custom();
    if (url === discovery + "openidconfiguration")
      return Response.json({
        issuer,
        jwks_uri: discovery + "keys",
        id_token_signing_alg_values_supported: ["RS256"],
      });
    if (url === discovery + "keys")
      return Response.json({
        keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "current", endorsements: ["msteams"] }],
      });
    if (url.endsWith("/oauth2/v2.0/token"))
      return Response.json({
        access_token: access,
        token_type: "Bearer",
        expires_in: 3600,
      });
    return Response.json({ id: "sent" });
  });
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  const transport = factory({ appId, tenantId, ...options, port }, () => secret);
  const listening = transport.listen(async (value) => {
    messages.push(value);
  }, controller.signal);
  const base = "http://127.0.0.1:" + port + "/api/messages";
  return {
    messages,
    calls,
    transport,
    base,
    post: (body: unknown = activity, authorization = jwt()) =>
      fetch(base, {
        method: "POST",
        headers: { authorization, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(HANG_DEADLINE_MS),
      }),
    async [Symbol.asyncDispose]() {
      controller.abort();
      await listening;
    },
  };
}

test("Teams accepts a signed activity, sends plain replies to its regional URL, and reuses its token", async () => {
  await using env = await setup();
  expect((await env.post()).status).toBe(200);
  const inbound: Message = {
    id: "777",
    sender,
    room: "a:example",
    guild: tenantId,
    text: "hello",
    direct: true,
    addressed: true,
    route: { serviceUrl, conversationId: "a:example", userId: "29:user" },
  };
  expect(env.messages).toEqual([inbound]);
  await env.transport.send(inbound, "first", AbortSignal.timeout(HANG_DEADLINE_MS));
  await env.transport.send(inbound, "second", AbortSignal.timeout(HANG_DEADLINE_MS));
  const destination = serviceUrl + "v3/conversations/a%3Aexample/activities/777";
  expect(env.calls.map((c) => c.url)).toEqual([
    discovery + "openidconfiguration",
    discovery + "keys",
    "https://login.microsoftonline.com/" + tenantId + "/oauth2/v2.0/token",
    destination,
    destination,
  ]);
  const auth = env.calls[2]!.init;
  expect(Object.fromEntries(new URLSearchParams(String(auth.body)))).toEqual({
    grant_type: "client_credentials",
    client_id: appId,
    client_secret: secret,
    scope: issuer + "/.default",
  });
  for (const { init } of env.calls) {
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  }
  const reply = env.calls[3]!.init;
  expect(new Headers(reply.headers).get("authorization")).toBe("Bearer " + access);
  expect(JSON.parse(String(reply.body))).toEqual({
    type: "message",
    textFormat: "plain",
    text: "first",
    replyToId: "777",
    conversation: { id: "a:example", tenantId },
    recipient: { id: "29:user" },
    from: activity.recipient,
  });
});

test("Teams rejects malformed or untrusted JWTs and caps key refreshes on misses", async () => {
  await using env = await setup();
  const valid = jwt();
  const tampered = valid.slice(0, -6) + "AAAAAA";
  for (const token of [
    "Basic none",
    "Bearer a.b.c",
    jwt({}, { alg: "none" }),
    jwt({ iss: "https://not.example" }),
    jwt({ aud: tenantId }),
    jwt({ exp: 1 }),
    jwt({ nbf: 9_999_999_999 }),
    jwt({ exp: "invalid" }),
    jwt({ serviceurl: undefined }),
    jwt({ serviceurl: "https://attacker.trafficmanager.net/amer/" }),
  ])
    expect((await env.post(activity, token)).status).toBe(401);
  expect(env.calls).toHaveLength(0);
  for (const token of [tampered, jwt({}, { kid: "unknown" }), jwt({}, { kid: "other" })]) {
    expect((await env.post(activity, token)).status).toBe(401);
  }
  expect(env.calls).toHaveLength(2);
  expect(env.messages).toHaveLength(0);
});

test("Teams binds activity to signed URL, tenant, bot and channel; ignores non-text events", async () => {
  await using env = await setup();
  const auth = jwt();
  for (const patch of [
    { serviceUrl: "https://smba.trafficmanager.net/emea/" },
    { channelId: "emulator" },
    { channelData: { tenant: { id: sender } } },
    { conversation: { ...activity.conversation, tenantId: appId } },
    { conversation: {}, channelData: {} },
  ])
    expect((await env.post({ ...activity, ...patch }, auth)).status).toBe(403);
  for (const patch of [
    { type: "typing" },
    { recipient: { id: "28:" + sender } },
    { from: { id: "29:user" } },
    { from: { ...activity.from, role: "bot" } },
    { text: "" },
    { conversation: { ...activity.conversation, conversationType: "unknown" } },
  ])
    expect((await env.post({ ...activity, ...patch }, auth)).status).toBe(200);
  expect(env.messages).toHaveLength(0);
});

test("Teams keeps thread-specific routing while authorizing the channel and the actual mention", async () => {
  await using env = await setup();
  const channelId = "19:channel@thread.tacv2";
  const conversationId = channelId + ";messageid=123";
  const prompt = {
    ...activity,
    conversation: { id: conversationId, conversationType: "channel" },
    channelData: { ...activity.channelData, channel: { id: channelId } },
    text: "<at>Bot</at> ask <at>Helen</at>",
    entities: [{ type: "mention", mentioned: activity.recipient, text: "<at>Bot</at>" }],
  };
  expect((await env.post(prompt)).status).toBe(200);
  const incoming = env.messages[0]!;
  expect(incoming).toMatchObject({
    direct: false,
    addressed: true,
    room: channelId,
    thread: "123",
    text: "ask <at>Helen</at>",
  });
  await env.transport.send(incoming, "reply", AbortSignal.timeout(HANG_DEADLINE_MS));
  expect(env.calls.at(-1)?.url).toBe(
    serviceUrl + "v3/conversations/" + encodeURIComponent(conversationId) + "/activities/777",
  );
  const group = {
    ...prompt,
    conversation: { id: "19:group", conversationType: "groupChat" },
    channelData: activity.channelData,
    entities: [{ type: "mention", mentioned: activity.from, text: "<at>Helen</at>" }],
  };
  await env.post(group);
  expect(env.messages[1]).toMatchObject({ direct: false, addressed: false, room: "19:group" });
});

const group = {
  ...activity,
  conversation: { id: "19:group", conversationType: "groupChat" },
};
const groupEndpoint = serviceUrl + "v3/conversations/19%3Agroup/activities";

test("Teams Hermes defaults accept delivered RSC text and thread only the first chunk", async () => {
  await using env = await setup({}, teamsSettings({}, teamsEnv));
  await env.post(group);
  expect(env.messages[0]).toMatchObject({ direct: false, addressed: true });
  for (const chunkIndex of [0, 1]) {
    await env.transport.send(
      { ...env.messages[0]!, chunkIndex },
      "message",
      AbortSignal.timeout(HANG_DEADLINE_MS),
    );
  }
  expect(env.calls.slice(-2).map((c) => c.url)).toEqual([groupEndpoint + "/777", groupEndpoint]);
  const body = JSON.parse(String(env.calls.at(-1)?.init.body));
  expect(body.replyToId).toBeUndefined();
  expect(body.textFormat).toBe("markdown");
});

test("Teams RSC mention gating accepts DMs and replies only to successful sends in the same room", async () => {
  await using env = await setup({}, teamsSettings({ require_mention: true }, teamsEnv));
  await env.post(activity);
  await env.post({ ...group, text: "<at>Bot</at> spoof" });
  await env.post({
    ...group,
    text: "<at>Bot</at> question",
    entities: [{ type: "mention", mentioned: activity.recipient, text: "<at>Bot</at>" }],
  });
  expect(env.messages[2]?.text).toBe("question");
  await env.transport.send(env.messages[2]!, "message", AbortSignal.timeout(HANG_DEADLINE_MS));
  await env.post({ ...group, replyToId: "sent" });
  await env.post({ ...group, replyToId: "sent", conversation: { ...group.conversation, id: "19:other" } });
  await env.post({ ...group, replyToId: "unknown" });
  expect(env.messages.map((m) => m.addressed)).toEqual([true, false, true, true, false, false]);
});

test("Teams retries a rejected threaded group reply once, never an ambiguous failure", async () => {
  await using env = await setup({ [groupEndpoint + "/777"]: () => new Response(null, { status: 400 }) });
  await env.post(group);
  await env.transport.send(env.messages[0]!, "answer", AbortSignal.timeout(HANG_DEADLINE_MS));
  expect(env.calls.slice(-2).map((c) => c.url)).toEqual([groupEndpoint + "/777", groupEndpoint]);
  await using busy = await setup({ [groupEndpoint + "/777"]: () => new Response(null, { status: 503 }) });
  await busy.post(group);
  await expect(
    busy.transport.send(busy.messages[0]!, "answer", AbortSignal.timeout(HANG_DEADLINE_MS)),
  ).rejects.toThrow("Teams delivery failed");
  expect(busy.calls.some((c) => c.url === groupEndpoint)).toBe(false);
});

test("Teams can send an admitted typing activity without treating it as a message", async () => {
  await using env = await setup({}, teamsSettings({ typing_indicator: true }, teamsEnv));
  await env.post(group);
  const source = env.messages[0]!;
  await env.transport.prepare!(source, AbortSignal.timeout(HANG_DEADLINE_MS));
  expect(env.calls.at(-1)?.url).toBe(groupEndpoint);
  const body = JSON.parse(String(env.calls.at(-1)?.init.body));
  expect(body.type).toBe("typing");
  expect(body).not.toHaveProperty("text");
  expect(body).not.toHaveProperty("replyToId");
});

test("Teams home is local-only CLI routing; it cannot override the signed activity destination", async () => {
  const home = "https://smba.trafficmanager.net/emea/";
  await using env = await setup({}, teamsSettings({ service_url: home, reply_to_mode: "off" }, teamsEnv));
  for (const destination of [{ id: ".." }, { id: "room/evil" }, { id: "19:group", threadId: "../x" }]) {
    await expect(
      env.transport.sendHome!(destination, "hello", AbortSignal.timeout(HANG_DEADLINE_MS)),
    ).rejects.toThrow("Invalid Teams destination");
  }
  expect(env.calls).toHaveLength(0);
  await env.transport.sendHome!(
    { id: "19:group", threadId: "123" },
    "hello",
    AbortSignal.timeout(HANG_DEADLINE_MS),
  );
  expect(env.calls.at(-1)?.url).toBe(home + "v3/conversations/19%3Agroup/activities/123");
  expect(JSON.parse(String(env.calls.at(-1)?.init.body)).recipient).toBeUndefined();
  await env.post(group);
  await env.transport.send(env.messages[0]!, "reply", AbortSignal.timeout(HANG_DEADLINE_MS));
  expect(env.calls.at(-1)?.url).toBe(groupEndpoint);
});

test("Teams rejects unendorsed keys and discovery redirects to a different key source", async () => {
  await using untrusted = await setup({
    [discovery + "keys"]: () =>
      Response.json({
        keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "current", endorsements: ["webchat"] }],
      }),
  });
  expect((await untrusted.post()).status).toBe(401);
  expect(untrusted.messages).toHaveLength(0);
  await using poisoned = await setup({
    [discovery + "openidconfiguration"]: () =>
      Response.json({
        issuer,
        jwks_uri: "https://attacker.example/keys",
        id_token_signing_alg_values_supported: ["RS256"],
      }),
  });
  expect((await poisoned.post()).status).toBe(401);
  expect(poisoned.calls).toHaveLength(1);
});

test("Teams validates destination before using credentials; never exposes provider failures", async () => {
  await using env = await setup({
    ["https://login.microsoftonline.com/" + tenantId + "/oauth2/v2.0/token"]: () => {
      throw new Error(secret + access);
    },
  });
  await env.post();
  const incoming = env.messages[0]!;
  const signal = AbortSignal.timeout(HANG_DEADLINE_MS);
  for (const patch of [
    { serviceUrl: "https://smba.trafficmanager.net@evil.example/amer/" },
    { serviceUrl: serviceUrl + "../" },
    { serviceUrl: "http://smba.trafficmanager.net/amer" },
    { serviceUrl: "https://smba.trafficmanager.net:8443/amer" },
    { serviceUrl: serviceUrl + "?token" },
    { conversationId: ".." },
    { conversationId: "room/../../redirect" },
    { conversationId: "19:another" },
  ]) {
    const tampered = { ...incoming, route: { ...incoming.route, ...patch } };
    await expect(env.transport.send(tampered, "reply", signal)).rejects.toThrow("Invalid Teams reply");
  }
  await expect(env.transport.send(incoming, "reply", AbortSignal.abort())).rejects.toThrow(
    "Teams delivery failed",
  );
  expect(env.calls).toHaveLength(2);
  await expect(env.transport.send(incoming, "reply", signal)).rejects.toThrow(/^Teams delivery failed$/);
  expect(env.calls).toHaveLength(3);
});

test("Teams fails closed on invalid options before opening a listener", () => {
  for (const override of [
    { appId: "x" },
    { tenantId: "common" },
    { clientSecretEnv: "secret!" },
    { port: 0 },
    { port: 65536 },
    { host: "0.0.0.0" },
    { clientSecret: secret },
  ])
    expect(() => teams({ appId, tenantId, ...override }, () => secret)).toThrow();
  expect(() => teams({ appId, tenantId }, () => "")).toThrow();
  teams({ appId, tenantId }, (name) => {
    expect(name).toBe("PERSEPHONE_TEAMS_CLIENT_SECRET");
    return secret;
  });
});

test("Teams listener enforces webhook path, method, origin, and body bounds", async () => {
  await using env = await setup();
  const health = await fetch(new URL("/health", env.base));
  expect(await health.text()).toEqual("ok");
  expect(health.headers.get("cache-control")).toEqual("no-store");
  expect((await fetch(new URL("/health?token=x", env.base))).status).toEqual(404);
  expect((await fetch(env.base + "/")).status).toBe(404);
  expect((await fetch(env.base)).status).toBe(405);
  expect((await fetch(env.base, { method: "POST", headers: { origin: "https://example.com" } })).status).toBe(
    403,
  );
  expect((await fetch(env.base, { method: "POST", body: "not JSON" })).status).toBe(415);
  // Send just the declared length. Streaming a large body races the server closing
  // the socket on 413, which can reset the client mid-upload on Windows.
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      env.base,
      {
        method: "POST",
        headers: { "content-length": 256 * 1024 + 1, "content-type": "application/json" },
        signal: AbortSignal.timeout(HANG_DEADLINE_MS),
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
  expect(status).toBe(413);
  expect(env.messages).toHaveLength(0);
});

test("Teams aborts a pending token response without starting a reply", async () => {
  const controller = new AbortController();
  let cancelled = false;
  await using env = await setup({
    ["https://login.microsoftonline.com/" + tenantId + "/oauth2/v2.0/token"]: () =>
      new Response(
        new ReadableStream(
          {
            pull() {
              queueMicrotask(() => controller.abort());
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      ),
  });
  await env.post();
  await expect(env.transport.send(env.messages[0]!, "reply", controller.signal)).rejects.toThrow(
    "Teams delivery failed",
  );
  expect(cancelled).toBe(true);
  expect(env.calls).toHaveLength(3);
});

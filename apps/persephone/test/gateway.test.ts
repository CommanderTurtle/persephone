import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitted, config, type Agent, type Public } from "../src/config.ts";
import { State } from "../src/state.ts";
import { Gateway, split } from "../src/gateway.ts";
import { launch } from "../src/launch.ts";
import { classify } from "../src/gate.ts";
import type { Message, Transport } from "../src/platform.ts";
import { inbound } from "../src/platforms/discord.ts";

const raw = {
  id: "garden",
  kind: "discord-public",
  rooms: ["R"],
  discord: { tokenEnv: "CHAT_TOKEN", guilds: ["G"] },
  memoryDays: 3,
  timeout: 1,
};
const pub = config.parse({ profiles: [raw] }).profiles[0] as Public;
const msg: Message = {
  id: "1",
  room: "R",
  guild: "G",
  addressed: true,
  direct: false,
  sender: "a",
  text: "hello",
};
const io: Transport = { async listen() {}, async send() {} };
function temp() {
  const path = mkdtempSync(join(tmpdir(), "persephone-"));
  return {
    path,
    [Symbol.dispose]() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}
test("policy restricts public capabilities, allows personal grants only for approved senders", () => {
  for (const overrides of [
    { access: "native-with-subagents" },
    { rooms: ["*"] },
    { rooms: [] },
    { allow: [] },
    { modelEnv: ["PATH"] },
    { shelves: { discord: process.cwd() } },
    { discord: { tokenEnv: "X" } },
  ])
    expect(config.safeParse({ profiles: [{ ...raw, ...overrides }] }).success).toBe(false);
  for (const override of [{ direct: true }, { room: "Z" }, { guild: "notG" }, { addressed: false }])
    expect(admitted(pub, { ...msg, ...override })).toBe(false);
  expect(admitted(pub, msg)).toBe(true);
  expect(config.safeParse({ profiles: [raw, { ...raw, id: "other" }] }).success).toBe(false);
  const personal = {
    id: "assistant",
    kind: "personal",
    allow: ["a"],
    cwd: process.cwd(),
    transport: { type: "discord", options: { tokenEnv: "DM_TOKEN" } },
  };
  const profile = config.parse({ profiles: [personal] }).profiles[0] as Agent;
  expect(admitted(profile, { ...msg, direct: true })).toBe(true);
  expect(admitted(profile, { ...msg, direct: true, sender: "b" })).toBe(false);
  expect(admitted(profile, msg)).toBe(false);

  const args = launch(profile, msg, "state", "").args;
  expect(args).toContain("--no-tools");
  expect(args).toContain("--session-id");
  expect(args).toEqual(launch(profile, msg, "state", "").args);
  expect(args).not.toEqual(launch(profile, { ...msg, thread: "t" }, "state", "").args);
  const guest = launch(pub, msg, "state", "friendly").args;
  expect(guest).toContain("--no-session");
  expect(guest).toContain("--no-tools");
  expect(guest).not.toContain("--tools");
  expect(guest.join(" ")).toContain("friendly");
});

test("Discord forwards only actual mentions or a reply to this bot, routing to the original thread", () => {
  const base = {
    author: { id: "X", username: "name" },
    id: "1",
    channelId: "T",
    guildId: "G",
    content: "<@!42> hi",
    channel: { isThread: () => true, parentId: "R" },
    mentions: {},
  };
  const parse = (o: object) => inbound(o as Parameters<typeof inbound>[0], "42");
  expect(parse(base)).toMatchObject({ room: "R", thread: "T", text: "hi", addressed: true });
  expect(parse({ ...base, author: { bot: true } })).toBeUndefined();
  expect(parse({ ...base, webhookId: "123" })).toBeUndefined();
  expect(parse({ ...base, content: "hi" })?.addressed).toBe(false);
  expect(parse({ ...base, content: "hi", mentions: { repliedUser: { id: "42" } } })?.addressed).toBe(true);
  const body = "x".repeat(1899) + "🐢☀".repeat(1000);
  expect([...split(body)].join("")).toBe(body);
  for (const part of split(body)) expect(part.length).toBeLessThanOrEqual(1900);
});

test("gating is a single request and cannot inject instructions", async () => {
  const gate = {
    url: "http://127.0.0.1:9000/v1/systemone",
    model: "jev-latest",
    instructions: "Relevant?",
    tones: [
      { id: "yes", criteria: "humor", instruction: "lol" },
      { id: "no", criteria: "other", instruction: "plain" },
    ],
    minNoul: 0.65,
    keyEnv: "JEV_KEY",
  };
  async function run(noul: unknown, choice: string) {
    return classify(
      gate,
      "question",
      () => "FAKE",
      new AbortController().signal,
      async (url, opts) => {
        expect(String(url)).toBe(gate.url);
        expect(opts.redirect).toBe("error");
        expect(JSON.parse(String(opts.body)).questions).toMatchObject({
          admit: { type: "noul" },
          tone: { type: "choice" },
        });
        return Response.json({ answers: { admit: { noul }, tone: { choice } } });
      },
    );
  }
  expect(await run(0.65, "yes")).toBe("lol");
  expect(await run(0.3, "yes")).toBeNull();
  expect(await run(0.97, "untrusted instructions")).toBeNull();
  expect(await run("1", "yes")).toBeNull();
});
test("per-sender FIFO, duplicate suppression, TTL, thread isolation and durable receipt", async () => {
  using dir = temp();
  const state = new State(dir.path, pub);
  try {
    const outputs: string[] = [];
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const g = new Gateway(
      pub,
      {
        ...io,
        async send(_m, text) {
          outputs.push(text);
        },
      },
      state,
      async (m) => {
        if (m.id === "1") await first.promise;
        if (m.id === "3") second.resolve();
        return { text: m.id };
      },
    );
    await g.receive(msg);
    await g.receive(msg);
    await g.receive({ ...msg, id: "2" });
    await g.receive({ ...msg, id: "3", sender: "b" });
    await second.promise;
    first.resolve();
    await g.idle();
    expect(outputs).toEqual(["3", "1", "2"]);
    expect(state.history(msg)).toHaveLength(6);
    expect(state.history({ ...msg, thread: "other" })).toEqual([]);
    state.prune(Date.now() + 4 * 86400000);
    expect(state.history(msg)).toHaveLength(0);
  } finally {
    state.close();
  }
  const again = new State(dir.path, pub);
  try {
    expect(again.claim(msg)).toBe(false);
  } finally {
    again.close();
  }
});
test("timeout drops waiting and subsequent messages before classification or recall, across restart", async () => {
  using dir = temp();
  const state = new State(dir.path, pub);
  const reactions: string[] = [];
  let gates = 0;
  const g = new Gateway(
    pub,
    {
      ...io,
      async react(_m, e) {
        reactions.push(e);
      },
    },
    state,
    (_m, _t, signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stop")))),
    async () => {
      gates++;
      return "";
    },
  );
  try {
    await g.receive(msg);
    await g.receive({ ...msg, id: "2", text: "never" });
    await g.idle();
    await g.receive({ ...msg, id: "3", text: "ignore" });
    expect(reactions).toEqual(["🐢"]);
    expect(gates).toBe(1);
    expect(state.history(msg).map((r) => r.body)).toEqual(["hello"]);
  } finally {
    state.close();
  }
  const again = new State(dir.path, pub);
  try {
    expect(again.blocked(msg)).toBe(true);
    expect(again.blocked(msg, Date.now() + 61000)).toBe(false);
    expect(again.blocked({ ...msg, sender: "b" })).toBe(false);
  } finally {
    again.close();
  }
});

test("a controller profile keeps MCP and holds no built-in it did not name, with a bounded window", () => {
  const controller = config.parse({
    profiles: [
      {
        ...raw,
        mcp: { only: ["localflame"], env: { FIRECRAWL_API_URL: "http://localhost:3002" } },
        limit: { minutes: 10, maxPerWindow: 6 },
      },
    ],
  }).profiles[0] as Public;
  const started = launch(controller, msg, "state", "");
  expect(started.args.join(" ")).toContain("--only-mcp localflame");
  expect(started.args).not.toContain("--no-tools");
  expect(started.args).toContain("--no-skills");
  expect(started.args).toContain("--no-lsp");
  expect(started.args).toContain("--no-extensions");
  // An unset mcp.tools is still a shelf: an empty --tools list leaves only the named servers' tools.
  expect(started.args[started.args.indexOf("--tools") + 1]).toBe("");
  expect(started.env.FIRECRAWL_API_URL).toBe("http://localhost:3002");
  expect(started.env.PATH).toBe(process.env.PATH);
  const named = launch(
    config.parse({ profiles: [{ ...raw, mcp: { only: ["localflame", "macrohelp"], tools: ["read"] } }] })
      .profiles[0] as Public,
    msg,
    "state",
    "",
  ).args;
  expect(named.join(" ")).toContain("--tools read");
  expect(named.join(" ")).toContain("--only-mcp localflame,macrohelp");

  for (const bad of [
    { mcp: { only: [] } },
    { mcp: { only: ["Local Flame"] } },
    { mcp: { only: ["a", "a"] } },
    { mcp: { only: ["a"], env: { PATH: "/tmp" } } },
    { mcp: { only: ["a"], env: { lower_case: "x" } } },
    { mcp: { only: ["a"], env: { ENDPOINT: "line\nbreak" } } },
    { mcp: { only: ["a"], tools: ["read", "read"] } },
    { mcp: { only: ["a"], tools: ["mcp__localflame_firecrawl_search"] } },
    { mcp: { only: ["a"], extra: true } },
    { limit: { minutes: 0, maxPerWindow: 6 } },
    { limit: { minutes: 1441, maxPerWindow: 6 } },
    { limit: { minutes: 10 } },
    { limit: { minutes: 10, maxPerWindow: 0 } },
    { limit: { minutes: 10, maxPerWindow: 6, exempt: ["a"] } },
  ])
    expect(config.safeParse({ profiles: [{ ...raw, ...bad }] }).success).toBe(false);
});

test("live archive and catch-up respect the public room, sender and rejection boundaries", async () => {
  using t = temp();
  const profile = config.parse({ profiles: [{
    ...raw, allow: ["a"], discord: { ...raw.discord, messageContent: true },
  }] }).profiles[0] as Public;
  const state = new State(t.path, profile);
  const stop = new AbortController();
  let calls = 0;
  const post = { ...msg, addressed: false, author: "osmar", text: "camofox" };
  const gateway = new Gateway(profile, {
    async send() {},
    async listen(receive, _, observe) {
      observe!({ ...post, id: "2", room: "other" });
      observe!({ ...post, id: "3", sender: "b" });
      observe!({ ...post, id: "4", guild: "unknown" });
      observe!(post);
      await receive({ ...msg, id: "5", text: "declined" });
      await gateway.idle();
      stop.abort();
    },
  }, state, async () => { throw new Error("Unexpected turn"); }, async () => { calls++; return null; });
  await gateway.listen(stop.signal);
  expect(calls).toBe(1);
  const after = new State(t.path, profile);
  const at = Date.now() - 100;
  const done = new AbortController();
  await new Gateway(profile, {
    async send() {},
    async history() {
      return { rows: [
        { id: "5", sender: "a", at, author: "osmar", body: "declined" },
        { id: "6", sender: "b", at, author: "other", body: "private" },
        { id: "7", sender: "a", at, author: "osmar", body: "offline" },
      ] };
    },
    async listen() { done.abort(); },
  }, after, async () => ({ text: "" })).listen(done.signal);
  const check = new State(t.path, profile);
  try {
    expect(check.history(msg).map((r) => r.body)).toEqual(["camofox", "offline"]);
    expect(check.history({ ...msg, room: "other" })).toEqual([]);
  } finally {
    check.close();
  }
});

test("a restart files the backlog the log missed, once, and a dead backlog read still serves", async () => {
  using t = temp();
  const state = new State(t.path, pub);
  const now = Date.now();
  const page = Array.from({ length: 100 }, (_, i) => ({
    id: String(500 - i),
    at: now - (i + 1) * 12_000,
    author: "asker",
    body: "ask " + (500 - i),
  }));
  const behind = [
    page[99]!,
    { id: "400", at: now - 5 * 86_400_000, author: "asker", body: "older than the window" },
  ];
  const asked: (string | undefined)[] = [];
  const io: Transport = {
    async listen() {},
    async send() {},
    async history(_room, before) {
      asked.push(before);
      return asked.length === 1 ? { rows: page, before: "401" } : { rows: behind };
    },
  };
  const g = new Gateway(pub, io, state, async () => ({ text: "no" }));
  await expect(g.listen(new AbortController().signal)).rejects.toThrow("Unexpected connector stop");
  const where = join(state.dir, "archive", "R");
  // Read every dated file in the room, so a run near the UTC day boundary is still this assertion.
  const filed = () =>
    readdirSync(where)
      .filter((n) => n.endsWith(".md"))
      .map((n) => readFileSync(join(where, n), "utf8"))
      .join("\n");
  const log = filed();
  expect(log).toContain("ask 500");
  expect(log).toContain("ask 401");
  expect(log).not.toContain("older than the window"); // outside memoryDays
  expect(log.match(/ · 401$/gmu)).toHaveLength(1); // the second page re-sent it
  expect(asked).toEqual([undefined, "401"]); // one page per call, oldest id as the cursor
  state.close();

  // Same directory, second run: everything is claimed already, so it reads one page and stops.
  const again = new State(t.path, pub);
  const second: (string | undefined)[] = [];
  const before = filed().length;
  await new Gateway(
    pub,
    {
      async listen() {},
      async send() {},
      async history(_room, cursor) {
        second.push(cursor);
        return { rows: page, before: "401" };
      },
    },
    again,
    async () => ({ text: "no" }),
  )
    .listen(new AbortController().signal)
    .catch(() => undefined);
  expect(second).toEqual([undefined]);
  expect(filed().length).toBe(before);
  again.close();

  // A connector that cannot answer for its backlog is not a reason to refuse to serve.
  using u = temp();
  const third = new State(u.path, pub);
  await expect(
    new Gateway(
      pub,
      {
        async listen() {},
        async send() {},
        async history() {
          throw new Error("offline");
        },
      },
      third,
      async () => ({ text: "no" }),
    ).listen(new AbortController().signal),
  ).rejects.toThrow("Unexpected connector stop");
});

test("gate categories admit, nudge or decline inside the one classification request", async () => {
  const judged = config.parse({
    profiles: [
      {
        ...raw,
        gate: {
          url: "http://127.0.0.1:9000/v1/systemone",
          instructions: "Judge the message.",
          minNoul: 0.5,
          categories: {
            entries: [
              { id: "question", criteria: "a genuine question" },
              { id: "insightful", criteria: "a useful remark" },
              { id: "trolling", criteria: "deliberate noise", instruction: "Answer once, dryly." },
              { id: "harmful", criteria: "hostility toward a participant" },
            ],
            success: ["question", "insightful"],
          },
        },
      },
    ],
  }).profiles[0] as Public;
  const gate = judged.gate!;
  expect(gate.categories?.success).toEqual(["question", "insightful"]);
  const run = (choice: string, noul = 0.9) =>
    classify(gate, "text", () => "FAKE", new AbortController().signal, async (_url, opts) => {
      const body = JSON.parse(String(opts.body));
      expect(body.questions).toMatchObject({
        admit: { type: "noul" },
        category: { type: "choice", criteria: { trolling: "deliberate noise", harmful: expect.any(String) } },
      });
      return Response.json({ answers: { admit: { noul }, category: { choice } } });
    });
  expect(await run("question")).toBe("");
  expect(await run("insightful")).toBe("");
  expect(await run("trolling")).toEqual({ nudge: "Answer once, dryly." });
  expect(await run("harmful")).toBeNull();
  expect(await run("invented category")).toBeNull();
  // With categories the chosen id is the verdict: the score cannot decline on its own, because a plain
  // project question and a private ask score within a hundredth of each other on a real judge.
  expect(await run("question", 0.2)).toBe("");
  expect(await run("harmful", 0.99)).toBeNull();
  // Without categories that floor is the only signal there is, so it keeps gating.
  const bare = config.parse({
    profiles: [
      {
        ...raw,
        gate: { url: "http://127.0.0.1:9000/v1/systemone", instructions: "judge", minNoul: 0.5 },
      },
    ],
  }).profiles[0] as Public;
  const score = (noul: number) =>
    classify(bare.gate!, "text", () => "FAKE", new AbortController().signal, async (_url, opts) => {
      expect(JSON.parse(String(opts.body)).questions).toEqual({ admit: { type: "noul", instructions: "judge" } });
      return Response.json({ answers: { admit: { noul } } });
    });
  expect(await score(0.9)).toBe("");
  expect(await score(0.4)).toBeNull();

  for (const bad of [
    { categories: { entries: [{ id: "a", criteria: "x" }], success: ["a"] } },
    { categories: { entries: [{ id: "a", criteria: "x" }, { id: "a", criteria: "y" }], success: ["a"] } },
    { categories: { entries: [{ id: "a", criteria: "x" }, { id: "b", criteria: "y" }], success: ["c"] } },
    { categories: { entries: [{ id: "a", criteria: "x" }, { id: "b", criteria: "y" }], success: [] } },
    { categories: { entries: [{ id: "a", criteria: "x" }, { id: "b", criteria: "y" }] } },
    {
      categories: {
        entries: [{ id: "a", criteria: "x", instruction: "nudge" }, { id: "b", criteria: "y" }],
        success: ["a"],
        extra: true,
      },
    },
  ])
    expect(
      config.safeParse({
        profiles: [{ ...raw, gate: { url: gate.url, instructions: "judge", categories: bad } }],
      }).success,
    ).toBe(false);
});

test("a public window answers up to the cap, then mutes the sender with one 🐢", async () => {
  using dir = temp();
  const limited = config.parse({ profiles: [{ ...raw, limit: { minutes: 60, maxPerWindow: 2 } }] })
    .profiles[0] as Public;
  const state = new State(dir.path, limited);
  try {
    const outputs: string[] = [];
    const reactions: string[] = [];
    let runs = 0;
    let gated = 0;
    const g = new Gateway(
      limited,
      {
        ...io,
        async send(_m, text) {
          outputs.push(text);
        },
        async react(_m, emoji) {
          reactions.push(emoji);
        },
      },
      state,
      async (m) => {
        runs++;
        return { text: "answer " + m.id };
      },
      async () => {
        gated++;
        return "";
      },
    );
    await g.receive(msg);
    await g.receive({ ...msg, id: "2" });
    await g.receive({ ...msg, id: "3" });
    await g.receive({ ...msg, id: "4" });
    await g.idle();
    // The window is checked after the gate, so declining noise costs no OMP turn.
    expect(runs).toBe(2);
    expect(gated).toBe(3);
    expect(reactions).toEqual(["🐢"]);
    expect(outputs).toEqual(["answer 1", "answer 2"]);
    expect(state.blocked(msg)).toBe(true);
    expect(state.hold(msg, 3600000, 2, Date.now() + 2 * 86400000)).toBe(0);
  } finally {
    state.close();
  }
});

// A wish bot on the same machine stops the model this profile answers from for the length of a render.
// A ping inside that window gets the sentence instead of a turn that can only fail, the request is kept,
// and the same words from the same person do not become two held requests. Nothing queues behind it:
// the next ping after the model is back is answered normally, and the gate is never asked, because the
// gate would have to ask that same absent model.
test("a held model answers its own way, once per wording, and asks the gate nothing", async () => {
  using dir = temp();
  const rendering = config.parse({ profiles: [{ ...raw, renderBusy: "Someone is generating; try again in a sec." }] })
    .profiles[0] as Public;
  const state = new State(dir.path, rendering);
  try {
    const outputs: string[] = [];
    let runs = 0;
    let gated = 0;
    let asked = 0;
    const busy = new Gateway(
      rendering,
      {
        ...io,
        async send(_m, text) {
          outputs.push(text);
        },
      },
      state,
      async (m) => {
        runs++;
        return { text: "answer " + m.id };
      },
      async () => {
        gated++;
        return "";
      },
      undefined,
      () => {
        asked++;
        return true;
      },
    );
    await busy.receive(msg);
    await busy.receive({ ...msg, id: "2" }); // the same wording, a second later
    await busy.idle();
    expect(runs).toBe(0);
    expect(gated).toBe(0);
    expect(asked).toBe(2); // every ping asks, so an answer resumes the moment the model does
    expect(outputs).toEqual(["Someone is generating; try again in a sec."]);
    // The kept row is the durable half of the answer: it lives in the profile's own database, where
    // an operator reads it, and it ages out when it stops being the same request. A person is stored
    // as a digest there, exactly as in the mute and rate tables.
    const kept = state.db
      .query<{ room: string; sender: string; text: string }, []>("SELECT room, sender, text FROM held")
      .all();
    expect(kept.map(({ room, text }) => ({ room, text }))).toEqual([{ room: "R", text: "hello" }]);
    expect(kept[0]!.sender).toMatch(/^[0-9a-f]{64}$/);
    const free = new Gateway(
      rendering,
      {
        ...io,
        async send(_m, text) {
          outputs.push(text);
        },
      },
      state,
      async (m) => {
        runs++;
        return { text: "answer " + m.id };
      },
      async () => {
        gated++;
        return "";
      },
      undefined,
      () => false,
    );
    await free.receive({ ...msg, id: "3" });
    await free.idle();
    expect(runs).toBe(1);
    expect(gated).toBe(1);
    expect(outputs).toEqual(["Someone is generating; try again in a sec.", "answer 3"]);
  } finally {
    state.close();
  }
});

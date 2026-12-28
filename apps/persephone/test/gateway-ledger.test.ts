import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, type Board, type Public } from "../src/config.ts";
import { State } from "../src/state.ts";
import { Gateway } from "../src/gateway.ts";
import { Ledger } from "../src/dura.ts";
import type { Run } from "../src/agent.ts";
import type { Message, Transport } from "../src/platform.ts";

const pub = config.parse({
  profiles: [{
    id: "chat",
    kind: "discord-public",
    rooms: ["R"],
    discord: { tokenEnv: "CHAT_TOKEN", guilds: ["G"] },
    memoryDays: 1,
    timeout: 5,
  }],
}).profiles[0] as Public;

const msg = (id: string, text = "hello", sender = "u1"): Message => ({
  id,
  room: "R",
  guild: "G",
  sender,
  text,
  direct: false,
  addressed: true,
});

function harness(run: Run) {
  const path = mkdtempSync(join(tmpdir(), "gw-ledger-"));
  const sent: string[] = [];
  const io: Transport = {
    listen: async () => {},
    send: async (_m, text) => void sent.push(text),
  };
  const state = new State(path, pub);
  const gateway = new Gateway(pub, io, state, run, async () => "");
  const ledger = () => Ledger.open(state.dir, gateway.runners());
  const cleanup = () => {
    state.close();
    rmSync(path, { recursive: true, force: true });
  };
  return { sent, state, gateway, ledger, cleanup };
}

const key = conversationKey();
function conversationKey() {
  // Same scope the gateway derives for the channel: guild, room, thread, sender (public: per-sender).
  return JSON.stringify(["G", "R", "", "u1"]);
}

async function drain(ledger: Ledger, roomKey = key) {
  for (let i = 0; i < 4000; i++) {
    if ((await ledger.liveRuns(roomKey)).length === 0) return;
    await Bun.sleep(5);
  }
  throw new Error("ledger did not drain");
}

test("a discussions poller replaying one GraphQL comment answers once, ids and all", async () => {
  // The GraphQL connector re-presents fresh comments every poll; the ledger claim, not a
  // seen table, is what keeps that replay from billing OMP twice. The room key is read back
  // from the ledger itself — the gateway's scope derivation, not the test's.
  const path = mkdtempSync(join(tmpdir(), "gw-disc-"));
  const sent: string[] = [];
  const io: Transport = { listen: async () => {}, send: async (_m, text) => void sent.push(text) };
  const board = config.parse({
    profiles: [
      {
        id: "widget",
        kind: "discussions",
        repo: "Acme/widget",
        tree: path,
        login: "helper",
        tokenEnv: "WIDGET_TOKEN",
        pollSeconds: 15,
        reply: true,
      },
    ],
  }).profiles[0] as Board;
  const state = new State(path, board);
  try {
    const gateway = new Gateway(board, io, state, async (m) => ({ text: "answered " + m.text }), async () => "");
    const ledger = await Ledger.open(state.dir, gateway.runners());
    gateway.attachLedger(ledger);
    await ledger.ready();
    const comment = (): Message => ({
      id: "MDEwOklzc3VlQ29tbWVudDEyMw==", // a real GraphQL node id shape: long, mixed case, punctuation
      room: "Acme/widget",
      guild: "github.com",
      sender: "helper-fan",
      text: "How do I run the tests?",
      thread: "D_kwDOABC",
      direct: false,
      addressed: true,
    });
    expect(await gateway.receive(comment())).toBe(true);
    const [roomKey] = Object.keys(await ledger.rooms());
    expect(roomKey).toBeDefined();
    await drain(ledger, roomKey!);
    expect(sent).toEqual(["answered How do I run the tests?"]);
    expect(await gateway.receive(comment())).toBeFalsy(); // the next poll: claimed, no task, no answer
    await drain(ledger, roomKey!);
    expect(sent).toEqual(["answered How do I run the tests?"]);
    const page = await ledger.window(roomKey!);
    expect(page.entries.map((e) => e.kind)).toEqual(["gw.inbound", "gw.outbound"]);
    // Archive rows derive regardless of profile kind; the oversized GraphQL id yields to the
    // external claim id, which is what a fileable archive would key on.
    const rows = await ledger.rows(0);
    // Rows land under the thread — the top-level comment is the room a discussion reply belongs
    // to, exactly as a Discord thread is for the gateway.
    expect(rows.map((r) => [r.room, r.author])).toEqual([["D_kwDOABC", "helper-fan"], ["D_kwDOABC", "assistant"]]);
    expect(rows[0]!.id).not.toBe("MDEwOklzc3VlQ29tbWVudDEyMw==");
    await ledger.close();
  } finally {
    state.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("ledger intake answers once and no-ops on redelivery", async () => {
  const h = harness(async (m) => ({ text: "reply " + m.text }));
  const ledger = await h.ledger();
  h.gateway.attachLedger(ledger);
  await ledger.ready();
  expect(await h.gateway.receive(msg("1"))).toBe(true);
  await drain(ledger);
  expect(h.sent).toEqual(["reply hello"]);
  expect(await h.gateway.receive(msg("1"))).toBeFalsy();
  await drain(ledger);
  expect(h.sent).toEqual(["reply hello"]); // redelivery: no task, no second answer
  const seen = h.state.db.prepare("select count(*) n from seen").get() as { n: number };
  expect(seen.n).toBe(0); // durable mode claims from the journal alone; the seen table stays empty
  await ledger.close();
  h.cleanup();
});

test("the archive is a projection: deleting it and projecting rebuilds every entry", async () => {
  const h = harness(async (m) => ({ text: "reply " + m.text }));
  const ledger = await h.ledger();
  h.gateway.attachLedger(ledger);
  await ledger.ready();
  expect(await h.gateway.receive(msg("7"))).toBe(true);
  await drain(ledger);
  const rows = await ledger.rows(Date.now() - 86_400_000);
  expect(rows.map((row) => [row.room, row.id, row.author])).toEqual([["R", "7", "u1"], ["R", "a7", "assistant"]]);
  // The live filing already claimed these ids in this store: projecting fills, never doubles.
  const same = await ledger.project(h.state);
  expect([same.written, same.present]).toEqual([0, 2]);
  // A brand-new store holds no claims and no Markdown: the entries alone rebuild the archive.
  const fresh = mkdtempSync(join(tmpdir(), "gw-proj-"));
  const rebuilt = new State(fresh, pub);
  const second = await ledger.project(rebuilt);
  expect(second.written).toBe(2);
  expect((await ledger.project(rebuilt)).written).toBe(0);
  const day = readdirSync(join(rebuilt.dir, "archive", "R"))[0]!;
  const text = readFileSync(join(rebuilt.dir, "archive", "R", day), "utf8");
  expect(text).toContain(" · u1 · 7\nhello");
  expect(text).toContain(" · assistant · a7\nreply hello");
  // Byte-stable catch-up: the live process filed from these same entries, so the rebuild is not
  // merely equivalent to what it wrote — it is the same bytes, stamp for stamp.
  const liveFile = () => {
    const dir = join(h.state.dir, "archive", "R");
    return readFileSync(join(dir, readdirSync(dir)[0]!), "utf8");
  };
  expect(readFileSync(join(rebuilt.dir, "archive", "R", day), "utf8")).toBe(liveFile());
  rebuilt.close();
  rmSync(fresh, { recursive: true, force: true });
  // Two senders share one day file, each fed by their own ledger conversation: live filing
  // appends as arrivals commit, and the rebuild emits canonically — commit time, then room,
  // then id — landing the same blocks in the same positions.
  expect(await h.gateway.receive(msg("8", "second wake", "u2"))).toBe(true);
  const u2 = Object.keys(await ledger.rooms()).find((k) => k.includes("u2"));
  expect(u2).toBeDefined();
  await drain(ledger, u2!);
  const again = mkdtempSync(join(tmpdir(), "gw-proj2-"));
  const third = new State(again, pub);
  try {
    expect((await ledger.project(third)).written).toBe(4); // both wakes and both answers, once each
    const day2 = readdirSync(join(third.dir, "archive", "R"))[0]!;
    expect(readFileSync(join(third.dir, "archive", "R", day2), "utf8")).toBe(liveFile());
    expect((await ledger.project(third)).written).toBe(0);
  } finally {
    third.close();
    rmSync(again, { recursive: true, force: true });
  }
  await ledger.close();
  h.cleanup();
});

test("the view socket pages a live room without a second harness on the store", async () => {
  // The fake OMP hands back a session id, exactly as the rpc transport does.
  const h = harness(async (m) => ({ text: "reply " + m.text, session: "sess-11" }));
  const ledger = await h.ledger();
  h.gateway.attachLedger(ledger);
  await ledger.ready();
  // A crash leaves the socket file behind: the next start must bind anyway, not sit dead.
  writeFileSync(join(h.state.dir, "view.sock"), "");
  const view = await h.gateway.openView();
  try {
    expect(await h.gateway.receive(msg("11"))).toBe(true);
    await drain(ledger);
    const socket = join(h.state.dir, "view.sock");
    const rooms = await (await fetch("http://view/transcript", { unix: socket })).json();
    expect(rooms.rooms).toContain(key);
    const page = await (await fetch("http://view/transcript?room=" + encodeURIComponent(key), { unix: socket })).json();
    expect(page.entries.map((e: { kind: string }) => e.kind)).toEqual(["gw.inbound", "gw.outbound"]);
    // The answer entry carries the OMP session id: that is the handle a reader follows into Tern.
    expect(page.entries[1].data.session).toBeTypeOf("string");
    const first = await (await fetch("http://view/transcript?room=" + encodeURIComponent(key) + "&limit=1", { unix: socket })).json();
    expect(first.entries.length).toBe(1);
    const rest = await (await fetch("http://view/transcript?room=" + encodeURIComponent(key) + "&cursor=" + first.cursor, { unix: socket })).json();
    expect(rest.entries.map((e: { kind: string }) => e.kind)).toEqual(["gw.outbound"]);
    expect((await fetch("http://view/anything", { unix: socket })).status).toBe(404);
  } finally {
    view.stop();
    await ledger.close();
    h.cleanup();
  }
});

test("a crashed ledger resumes once and delivers exactly one answer", async () => {
  let runs = 0;
  let release!: () => void;
  new Promise<void>((resolve) => (release = resolve)); // captured resolve; the promise itself is the point
  const h = harness(async (_m, _tone, signal) => {
    runs++;
    // The first "process" parks forever: close() must abort it through the task's signal, the way
    // the real OMP spawn dies on SIGKILL. Harness.close joins invocations unconditionally.
    if (runs === 1) {
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return { text: "answer after resume" };
  });
  const first = await h.ledger();
  h.gateway.attachLedger(first);
  await first.ready();
  expect(await h.gateway.receive(msg("9"))).toBe(true);
  for (let i = 0; i < 400 && runs === 0; i++) await Bun.sleep(5);
  expect(runs).toBe(1);
  await first.close(); // process exit with the turn unresolved: work stays pending
  const second = await h.ledger();
  h.gateway.attachLedger(second);
  await second.ready(); // recovery runs before serving resumes
  release();
  await drain(second);
  expect(h.sent).toEqual(["answer after resume"]);
  await second.close();
  const third = await h.ledger();
  await third.ready(); // replay finds the committed answer: nothing re-runs
  expect(runs).toBe(2);
  expect(h.sent).toEqual(["answer after resume"]);
  await third.close();
  h.cleanup();
});

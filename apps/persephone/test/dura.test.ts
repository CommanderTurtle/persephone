import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answerWithinTurn,
  Ledger,
  marker,
  WishLedger,
  type LedgerMessage,
  type LedgerRunners,
  type WishBody,
  type WishResult,
  type WishRunners,
} from "../src/dura.ts";

function temp() {
  const path = mkdtempSync(join(tmpdir(), "persephone-ledger-"));
  return {
    path,
    [Symbol.dispose]() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

const msg = (id: string, text = "hello"): LedgerMessage => ({
  id,
  room: "R",
  guild: "G",
  sender: "a",
  text,
  direct: false,
  addressed: true,
});

// One OMP session file's messages, as the profile's sessions/ store holds them.
const sessionLines = (...rows: [role: "user" | "assistant", content: string][]) =>
  rows
    .map(([role, content]) => JSON.stringify({ type: "message", message: { role, content } }))
    .join("\n");

test("the answer window closes at the next user turn, never later", () => {
  const shared = sessionLines(
    ["user", "one\n" + marker("m1")],
    ["assistant", "PONG-ONE"],
    ["user", "two\n" + marker("m2")],
    ["assistant", "part one"],
    ["assistant", "THE-CAKE-IS-A-LIE"],
  );
  expect(answerWithinTurn(shared, marker("m1"))).toBe("PONG-ONE");
  expect(answerWithinTurn(shared, marker("m2"))).toBe("THE-CAKE-IS-A-LIE");
  // A tag nobody stored means the turn never started: the caller may spawn.
  expect(answerWithinTurn(shared, marker("m3"))).toBeUndefined();
  // A stored turn that never answered is incomplete: retrying it is safe, not duplicate work.
  const stalled = sessionLines(["user", "two\n" + marker("m2")], ["assistant", "still working"]);
  expect(answerWithinTurn(stalled, marker("m1"))).toBeUndefined();
  expect(answerWithinTurn(stalled, marker("m2"))).toBe("still working");
});

test("intake claims once; reopen neither re-runs the model nor refiles the message", async () => {
  using dir = temp();
  const turns: string[] = [];
  const delivered: string[] = [];
  const runners: LedgerRunners = {
    async turn(m, _external) {
      turns.push(m.text);
      return { text: "pong " + m.id };
    },
    async deliver(_m, text, _media, _external) {
      delivered.push(text);
    },
  };

  let ledger = await Ledger.open(dir.path, runners);
  await ledger.ready();
  const first = await ledger.intake("channel-R", "m1", msg("m1"));
  expect(first).not.toBeNull();
  expect(await ledger.waitFor(first!)).toEqual({ answer: "pong m1", recovered: false });
  // A redelivery inside the live process claims nothing.
  expect(await ledger.intake("channel-R", "m1", msg("m1"))).toBeNull();

  const conversationId = await ledger.roomId("channel-R");
  expect(conversationId).toBeDefined();
  const channel = await ledger.channel(conversationId!);
  expect(channel.claimed["m1"]!.startsWith("t:")).toBe(true);
  expect(channel.claimed["m1:answered"]!.startsWith("e:")).toBe(true);
  expect(channel.claimed["m1:delivered"]!.startsWith("e:")).toBe(true);
  const transcript = await ledger.history("channel-R");
  expect(transcript.map((entry) => entry.kind)).toEqual(["gw.inbound", "gw.outbound"]);
  await ledger.close();

  // Reopen the store like a serve restart catching up on a replayed backlog.
  ledger = await Ledger.open(dir.path, runners);
  await ledger.ready();
  expect(await ledger.intake("channel-R", "m1", msg("m1"))).toBeNull();
  expect(turns).toEqual(["hello"]);
  expect(delivered).toEqual(["pong m1"]);
  await ledger.close();
});

test("the channel window pages from a cursor and refills what a disconnected poller missed", async () => {
  using dir = temp();
  const runners: LedgerRunners = {
    async turn(m, _external) {
      return { text: "pong " + m.id };
    },
    async deliver(_m, text, _media, _external) {
      void text;
    },
  };
  const ledger = await Ledger.open(dir.path, runners);
  await ledger.ready();
  await ledger.waitFor((await ledger.intake("channel-W", "m1", msg("m1")))!);
  // One page at a time, then walk away: m2 lands while the reader holds only the first cursor.
  const first = await ledger.window("channel-W", undefined, 1);
  expect(first.entries.map((entry) => entry.kind)).toEqual(["gw.inbound"]);
  expect(first.cursor).toBeDefined();
  await ledger.waitFor((await ledger.intake("channel-W", "m2", msg("m2", "second")))!);
  const rest = await ledger.window("channel-W", first.cursor);
  expect(rest.entries.map((entry) => entry.kind)).toEqual(["gw.outbound", "gw.inbound", "gw.outbound"]);
  // The cursor from the tail is absent, not empty: a reader stops when there is nothing to fetch.
  const full = await ledger.window("channel-W", undefined, 500);
  expect(full.entries.length).toBe(4);
  // The seam and the projection agree: what the live view pages is exactly what the archive reads.
  expect(full.entries.map((entry) => entry.kind)).toEqual(
    (await ledger.history("channel-W")).map((entry) => entry.kind),
  );
  await ledger.close();
});

test("a second channel run waits on the first until it settles", async () => {
  using dir = temp();
  const order: string[] = [];
  const startedOnce = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const runners: LedgerRunners = {
    async turn(m, _external) {
      order.push(m.id);
      startedOnce.resolve();
      if (m.id === "s1") await gate.promise; // parked inside the turn until the test releases it
      return { text: "ack " + m.id };
    },
    async deliver() {},
  };
  const ledger = await Ledger.open(dir.path, runners);
  await ledger.ready();
  const first = await ledger.intake("slow", "s1", msg("s1", "first"));
  const second = await ledger.intake("slow", "s2", msg("s2", "second"));
  // Event-driven, no clock: once the first turn has actually begun, the durable scheduler's own
  // graph says whether the second is chained behind it — a broken chain would already be running.
  await startedOnce.promise;
  let chained;
  for (let tick = 0; tick < 100 && chained === undefined; tick++) {
    chained = (await ledger.liveRuns("slow")).find((run) => run.id === Number(second) && run.waitingOn.includes(Number(first)));
    if (chained === undefined) await new Promise((settle) => setImmediate(settle));
  }
  expect(chained?.kind).toBe("waiting");
  gate.resolve();
  expect(await ledger.waitFor(first!)).toEqual({ answer: "ack s1", recovered: false });
  expect(await ledger.waitFor(second!)).toEqual({ answer: "ack s2", recovered: false });
  expect(order).toEqual(["s1", "s2"]);
  await ledger.close();
});

test("fileObserved claims history without starting a run", async () => {
  using dir = temp();
  const runners: LedgerRunners = {
    async turn() {
      throw new Error("history must not spawn a turn");
    },
    async deliver() {},
  };
  const ledger = await Ledger.open(dir.path, runners);
  await ledger.ready();
  expect(await ledger.fileObserved("room-1", "h1", msg("h1", "older post"))).toBe(true);
  expect(await ledger.fileObserved("room-1", "h1", msg("h1", "older post"))).toBe(false);
  expect((await ledger.history("room-1")).map((entry) => entry.kind)).toEqual(["gw.inbound"]);
  const channel = await ledger.channel((await ledger.roomId("room-1"))!);
  expect(channel.claimed["h1"]).toBe("f");
  await ledger.close();
});

const wishBody = (text: string): WishBody => ({ prompt: text, route: "create" });
const quiet = (files: string[]): WishRunners => ({
  async announce() {},
  async render() {
    return { files, failed: false };
  },
  async post() {},
});

// Wait out a claim without clocks: poll the way the gateway's own tests poll the graph.
async function until<T>(read: () => Promise<T | undefined | false>, tries = 200): Promise<T> {
  for (let tick = 0; tick < tries; tick++) {
    const hit = await read();
    if (hit !== undefined && hit !== false) return hit;
    await new Promise((settle) => setImmediate(settle));
  }
  throw new Error("never settled");
}

test("preview codes every press; intake consumes it and claims the wish once", async () => {
  using dir = temp();
  const ledger = await WishLedger.open(dir.path, quiet(["output/x.png"]));
  await ledger.ready();
  const first = await ledger.preview("wish:u1", wishBody("a boat"));
  // A stale press — the code the app last printed is not the current one — refuses, as the
  // queue's rev column refused it, and the preview survives untouched.
  expect(await ledger.replace("wish:u1", first - 1, wishBody("stale"))).toBeUndefined();
  expect((await ledger.peek("wish:u1"))?.body.prompt).toBe("a boat");
  const second = await ledger.replace("wish:u1", first, wishBody("a boat at dusk"));
  expect(second).toBe(first + 1);
  expect((await ledger.peek("wish:u1"))?.body.prompt).toBe("a boat at dusk");

  const task = await ledger.intake("wish:u1", "w1", wishBody("a boat at dusk"));
  expect(task).not.toBeNull();
  expect(await ledger.peek("wish:u1")).toBeUndefined(); // confirm consumed the live preview
  expect(await ledger.intake("wish:u1", "w1", wishBody("a boat at dusk"))).toBeNull();
  expect(await ledger.waitFor(task!)).toEqual({ files: ["output/x.png"], failed: false });
  expect((await ledger.outcome("wish:u1", "w1"))?.files).toEqual(["output/x.png"]);
  expect((await ledger.history("wish:u1")).map((entry) => entry.kind)).toEqual(["gw.inbound", "gw.outbound"]);
  await ledger.close();
});

test("renders chain one at a time, and the live view says where each wish stands", async () => {
  using dir = temp();
  const order: string[] = [];
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const runners: WishRunners = {
    async announce() {},
    async render(body, external) {
      order.push(String(body.prompt));
      started.resolve();
      if (external === "w1") await gate.promise; // the first render holds the GPU until released
      return { files: ["output/" + external + ".png"], failed: false };
    },
    async post() {},
  };
  const ledger = await WishLedger.open(dir.path, runners);
  await ledger.ready();
  const first = await ledger.intake("wish:u1", "w1", wishBody("first"));
  const second = await ledger.intake("wish:u1", "w2", wishBody("second"));
  await started.promise;
  const chained = await until(() =>
    ledger.live("wish:u1").then((runs) => runs.find((run) => run.id === Number(second) && run.waitingOn.includes(Number(first)))),
  );
  expect(chained.kind).toBe("waiting");
  expect(chained.position).toBe(2); // the position line the queue printed, now read off the graph
  gate.resolve();
  expect(await ledger.waitFor(first!)).toEqual({ files: ["output/w1.png"], failed: false });
  expect(await ledger.waitFor(second!)).toEqual({ files: ["output/w2.png"], failed: false });
  expect(order).toEqual(["first", "second"]);
  expect(await ledger.live("wish:u1")).toEqual([]); // terminal tasks leave the live view
  await ledger.close();
});

test("reopen replays a submitted wish without refiling it or re-touching the GPU", async () => {
  using dir = temp();
  let renders = 0;
  const runners: WishRunners = {
    async announce() {},
    async render() {
      renders++;
      return { files: ["output/z.png"], failed: false };
    },
    async post() {},
  };
  let ledger = await WishLedger.open(dir.path, runners);
  await ledger.ready();
  const task = await ledger.intake("wish:u1", "w1", wishBody("a cat"));
  expect(await ledger.waitFor(task!)).toEqual({ files: ["output/z.png"], failed: false });
  await ledger.close();

  ledger = await WishLedger.open(dir.path, runners);
  await ledger.ready();
  expect(await ledger.intake("wish:u1", "w1", wishBody("a cat"))).toBeNull();
  expect(renders).toBe(1); // ready() found the run terminal; the GPU never hears about it again
  const channel = await ledger.channel((await ledger.roomId("wish:u1"))!);
  expect(channel.claimed["w1:rendered"]?.startsWith("e:")).toBe(true);
  expect(channel.claimed["w1:delivered"]?.startsWith("e:")).toBe(true);
  await ledger.close();
});

test("cancel aborts a waiting render and claims it so resume never reruns it", async () => {
  using dir = temp();
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const runners: WishRunners = {
    async announce() {},
    async render(_body, external, signal) {
      if (external === "w1") {
        started.resolve();
        await gate.promise; // holds the GPU; the second wish waits behind it
      }
      if (signal.aborted) return { files: [], note: "stopped", failed: true };
      return { files: ["output/" + external + ".png"], failed: false };
    },
    async post() {},
  };
  const ledger = await WishLedger.open(dir.path, runners);
  await ledger.ready();
  const first = await ledger.intake("wish:u1", "w1", wishBody("holding the GPU"));
  const second = await ledger.intake("wish:u1", "w2", wishBody("queued behind"));
  await started.promise;
  await until(() => ledger.live("wish:u1").then((runs) => runs.find((run) => run.externalId === "w2" && run.kind === "waiting")));
  expect(await ledger.cancel("wish:u1", "w2")).toBe(true);
  const channel = await ledger.channel((await ledger.roomId("wish:u1"))!);
  expect(channel.claimed["w2:cancelled"]).toBe("c");
  gate.resolve();
  expect(await ledger.waitFor(first!)).toEqual({ files: ["output/w1.png"], failed: false });
  await ledger.close();
});

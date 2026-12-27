import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerWithinTurn, Ledger, marker, type LedgerMessage, type LedgerRunners } from "../src/dura.ts";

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

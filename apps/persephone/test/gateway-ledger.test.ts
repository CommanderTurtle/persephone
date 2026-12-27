import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, type Public } from "../src/config.ts";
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

const msg = (id: string, text = "hello"): Message => ({
  id,
  room: "R",
  guild: "G",
  sender: "u1",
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

async function drain(ledger: Ledger) {
  for (let i = 0; i < 4000; i++) {
    if ((await ledger.liveRuns(key)).length === 0) return;
    await Bun.sleep(5);
  }
  throw new Error("ledger did not drain");
}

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
  expect(seen.n).toBe(1); // dual-write keeps the rollback path warm
  await ledger.close();
  h.cleanup();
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

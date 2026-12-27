import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, type Personal } from "../src/config.ts";
import { State } from "../src/state.ts";
import { Gateway, externalId } from "../src/gateway.ts";
import { Ledger } from "../src/dura.ts";
import { agent } from "../src/agent.ts";
import { digest } from "../src/launch.ts";
import type { Message, Transport } from "../src/platform.ts";

// The production spine end to end: gateway intake -> durable task -> real RPC transport (rpc.ts
// spawn + frames) -> a fake OMP that speaks the protocol and leaves the same session JSONL evidence
// the recovery probe reads. Three runs, as Report-v2 §4: answer, crash inside the answer window,
// resume recovers without re-billing, and an idle redelivery lands nothing twice.

const root = mkdtempSync(join(tmpdir(), "gw-replay-"));
// The child environment is a fixed allowlist, so evidence lands in a sidecar the fixture itself
// can name — never by mutating TMPDIR, which every other suite in the process shares.
const spawnLog = join(import.meta.dir, "fixture", ".replay-spawns.log");
writeFileSync(spawnLog, "");
const profile = config.parse({
  profiles: [{
    id: "dm",
    kind: "personal",
    allow: ["u1"],
    rooms: ["dm"],
    cwd: import.meta.dir,
    timeout: 30,
    transport: { type: "discord", options: { tokenEnv: "CHAT_TOKEN" } },
  }],
}).profiles[0] as Personal;

const io: Transport = {
  listen: async () => {},
  send: async (_m, text) => void sent.push(text),
};
const sent: string[] = [];
const msg = (id: string): Message => ({
  id,
  room: "dm",
  sender: "u1",
  text: "what is " + id + "?",
  direct: true,
  addressed: true,
});
const claim = (id: string) => externalId(digest(undefined, "dm", undefined), id, "u1");
const key = JSON.stringify(["", "dm", "", "u1"]);

function process1() {
  const state = new State(root + "/state", profile);
  const gateway = new Gateway(profile, io, state, agent(join(import.meta.dir, "fixture", "omp-replay"), profile, state, io), async () => "");
  return { state, gateway };
}

const waited = async (tag: string) => {
  for (let i = 0; i < 2000; i++) {
    if (readFileSync(spawnLog, "utf8").includes("answered " + tag)) return;
    await Bun.sleep(5);
  }
  throw new Error("fixture never answered " + tag);
};
const spawns = () => readFileSync(spawnLog, "utf8").split("spawn\n").length - 1;

async function drain(ledger: Ledger) {
  for (let i = 0; i < 4000; i++) {
    if ((await ledger.liveRuns(key)).length === 0) return;
    await Bun.sleep(5);
  }
  throw new Error("ledger did not drain");
}

test("three-run crash replay recovers the answer window and re-bills nothing", async () => {
  // Run 1: one clean turn, then a second turn killed after OMP wrote its answer to the session
  // file but before the ledger could commit it.
  const a = process1();
  const ledger1 = await Ledger.open(join(a.state.dir, ""), a.gateway.runners());
  a.gateway.attachLedger(ledger1);
  await ledger1.ready();
  expect(await a.gateway.receive(msg("m1"))).toBe(true);
  await drain(ledger1);
  expect(sent).toEqual(["answer " + claim("m1")]);
  expect(spawns()).toBe(1);

  writeFileSync(spawnLog + ".stall", ""); // the fake OMP parks after writing the transcript
  expect(await a.gateway.receive(msg("m2"))).toBe(true);
  await waited(claim("m2"));
  await ledger1.close(); // process death inside the answer window
  a.state.close();
  const billedAfterCrash = spawns();
  expect(billedAfterCrash).toBe(2);

  // Run 2: the resume probes OMP's own transcript and commits the stored answer without a new spawn.
  const b = process1();
  const ledger2 = await Ledger.open(b.state.dir, b.gateway.runners());
  b.gateway.attachLedger(ledger2);
  await ledger2.ready();
  await drain(ledger2);
  expect(sent).toEqual(["answer " + claim("m1"), "answer " + claim("m2")]);
  expect(spawns()).toBe(billedAfterCrash); // recovery never re-bills the model
  rmSync(spawnLog + ".stall", { force: true });
  await ledger2.close();
  b.state.close();

  // Run 3: replayed intake meets a claimed id and a terminal task; idle changes nothing.
  const c = process1();
  const ledger3 = await Ledger.open(c.state.dir, c.gateway.runners());
  c.gateway.attachLedger(ledger3);
  await ledger3.ready();
  expect(await c.gateway.receive(msg("m1"))).toBeFalsy();
  expect(await c.gateway.receive(msg("m2"))).toBeFalsy();
  await drain(ledger3);
  expect(sent.length).toBe(2);
  expect(spawns()).toBe(billedAfterCrash);
  await ledger3.close();
  c.state.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(spawnLog, { force: true });
  rmSync(spawnLog + ".stall", { force: true });
}, 120000);

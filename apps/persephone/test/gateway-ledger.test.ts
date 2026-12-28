import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  const liveDay = readdirSync(join(h.state.dir, "archive", "R"))[0]!;
  expect(readFileSync(join(rebuilt.dir, "archive", "R", day), "utf8")).toBe(
    readFileSync(join(h.state.dir, "archive", "R", liveDay), "utf8"),
  );
  rebuilt.close();
  rmSync(fresh, { recursive: true, force: true });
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

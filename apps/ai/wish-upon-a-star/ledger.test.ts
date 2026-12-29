import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Notice } from "../shared/queue.ts";
import { policyOf, config } from "./config.ts";
import { LedgerWish, ledgerRunners, wishKey } from "./ledger.ts";
import { initShelf } from "./shelf.ts";
import { transcriptRoute, WishLedger } from "../../persephone/src/dura.ts";

// The wish store on the durable spine, with only the GPU and the room stood in for. The ledger,
// the claims, the chained task and the shelf are the real thing — the same stand-in discipline
// wish.test.ts applies to ComfyUI and Discord.
const raw = {
  guild_id: "7",
  channels: ["40"],
  token_env: "LEDGER_TEST_TOKEN",
  advisor: { config: "messaging-example.yaml", profile: "lounge" },
  comfy_dir: "comfy",
  output: "out",
  supervisor: {
    llm_pane: "basalt",
    comfy_pane: "comfy",
    llm_command: ["bin/basalt"],
    comfy_command: ["uv", "run", "main.py"],
  },
  categories: [{ id: "imagine", criteria: "a picture asked for in words" }],
  suggest_text: "Rewrite this wish more vividly.",
  workflows: {
    create: {
      workflow: "gen.json",
      weekly: 5,
      success: ["imagine"],
      suggest: false,
      steps: [],
      fields: [{ node: 1, field: "text", from: "prompt" }],
    },
  },
};

const p = { user: "1", guild: "7", channel: "40" };
const p2 = { user: "2", guild: "7", channel: "40" };

type Spine = {
  dir: string;
  c: ReturnType<typeof config.parse>;
  q: LedgerWish;
  ledger: WishLedger;
  said: { content: string; files?: { name: string }[] }[];
  rendered: () => number;
  failFor: (id: string) => void;
  // Held while the stand-in GPU waits at its door, so a cancel is sure to arrive mid-flight.
  release: () => void;
  stop: () => Promise<void>;
};

async function spine(options: { holdRender?: boolean; refusePosts?: number } = {}): Promise<Spine> {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  mkdirSync(join(dir, "out"), { recursive: true });
  const c = config.parse({ ...raw, comfy_dir: dir });
  initShelf(dir);
  const said: Spine["said"] = [];
  let renders = 0;
  const failing = new Set<string>();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The stand-in GPU: the wish's file appears on the shelf exactly where the real render leaves
  // it, so the post phase reads bytes from disk like any other run.
  const fakeRender = async (
    _c: unknown,
    shelf: string,
    _route: unknown,
    t: { id: string },
    signal: AbortSignal,
    send: (data: Buffer, name: string) => Promise<void>,
  ) => {
    signal.throwIfAborted();
    // Held at the door on request — abortably — so a cancel lands after the task started and
    // before the GPU was spent.
    if (options.holdRender)
      await Promise.race([
        gate,
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted at the GPU door")));
        }),
      ]);
    renders++;
    if (failing.has(t.id)) throw new Error("ComfyUI never answered");
    writeFileSync(join(shelf, "output", t.id + ".png"), "png bytes");
    await send(Buffer.from("png bytes"), t.id + ".png");
  };
  // The room, refused N times before it starts listening again — the announce phase's retry
  // path is real Discord weather, not a hypothetical.
  let refused = options.refusePosts ?? 0;
  const runners = ledgerRunners(c, dir, async (_env, payload) => {
    if (refused > 0) {
      refused--;
      throw new Error("Discord refused the post");
    }
    said.push(payload);
  }, {
    render: fakeRender as never,
    // No tmux, no machine-wide door for the test: the run goes straight through.
    supervise: (async (_c: unknown, signal: AbortSignal, run: (s: AbortSignal) => Promise<unknown>) =>
      await run(signal)) as never,
  });
  const ledger = await WishLedger.open(dir, runners);
  const q = new LedgerWish(ledger, dir);
  await ledger.ready();
  return {
    dir,
    c,
    q,
    ledger,
    said,
    rendered: () => renders,
    failFor: (id) => void failing.add(id),
    release: () => release(),
    stop: () => ledger.close(),
  };
}

// The task drives itself; tests watch it land rather than polling a worker.
async function settled(q: LedgerWish, id: string): Promise<Awaited<ReturnType<LedgerWish["get"]>>> {
  for (let ms = 0; ms < 5000; ms += 25) {
    const t = await q.get(id);
    if (t.status === "sent" || t.status === "failed" || t.status === "cancelled") return t;
    await Bun.sleep(25);
  }
  throw new Error("the wish never settled");
}

test("the preview lives on the ledger, and its code guards every press", async () => {
  const s = await spine();
  try {
    const t = await s.q.create(p, { prompt: "a boat", policy: policyOf(s.c) });
    expect(t.id).toMatch(/^[a-f0-9]{16}$/);
    expect(t.status).toBe("draft");
    // One draft per person, the same lock the queue's unique index gave.
    await expect(s.q.create(p, { prompt: "another boat", policy: policyOf(s.c) })).rejects.toThrow(Notice);
    const edited = await s.q.edit(t, { prompt: "a faster boat" });
    expect(edited.rev).toBeGreaterThan(t.rev);
    // The stale code is exactly the stale press.
    await expect(s.q.edit(t, { prompt: "a third wording" })).rejects.toThrow("That preview changed");
    const open = await s.q.active(p);
    expect(open?.body.prompt).toBe("a faster boat");
    // The button's binding: only the current code belongs to the person.
    const held = await s.q.owned(p, open!.id + "." + open!.rev);
    expect(held.body.prompt).toBe("a faster boat");
    await expect(s.q.owned(p, open!.id + ".1")).rejects.toThrow("That preview changed");
    await s.q.move(open!, "cancelled");
    expect(await s.q.active(p)).toBeUndefined();
  } finally {
    await s.stop();
  }
});

test("submit claims once, the chain renders once, and the post states the shelf file", async () => {
  const s = await spine();
  try {
    const draft = await s.q.create(p, { prompt: "a lighthouse at dusk", policy: policyOf(s.c) });
    const submitted = await s.q.submit(draft, "create", 5);
    expect(submitted.status).toBe("queued");
    // A redelivery of the same id finds the claim and changes nothing.
    expect(await s.ledger.intake(wishKey(p), draft.id, { prompt: "a lighthouse at dusk" } as never)).toBeNull();
    const done = await settled(s.q, draft.id);
    expect(done.status).toBe("sent");
    expect(done.error).toBeNull();
    expect(s.rendered()).toBe(1);
    // Announce first, delivery second — the room heard both, in order.
    expect(s.said[0]?.content).toContain("<@1>");
    expect(s.said.at(-1)?.files?.map((f) => f.name)).toEqual([draft.id + ".png"]);
    expect(existsSync(join(s.dir, "output", draft.id + ".png"))).toBe(true);
    expect(await s.q.published(draft.id, p)).toBe(true);
    expect(await s.q.published(draft.id, { ...p, channel: "41" })).toBe(false);
    expect(await s.q.weekly(p, "create")).toBe(1);
  } finally {
    await s.stop();
  }
});

test("a failed render is committed and answered with the failure line, not a silence", async () => {
  const s = await spine();
  try {
    const draft = await s.q.create(p, { prompt: "a doomed boat", policy: policyOf(s.c) });
    s.failFor(draft.id);
    await s.q.submit(draft, "create", 5);
    const failed = await settled(s.q, draft.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("ComfyUI never answered");
    expect(s.rendered()).toBe(1); // the GPU was spent once, and the ledger says so
    expect(s.said.at(-1)?.content).toContain("<@1>");
    expect(s.said.at(-1)?.files).toBeUndefined();
    // A failed wish took its weekly slot, exactly as the queue counted accepted wishes.
    expect(await s.q.weekly(p, "create")).toBe(1);
    // `/limits` starts the windows over through a claim, not a table.
    await s.q.reset(p);
    expect(await s.q.weekly(p, "create")).toBe(0);
  } finally {
    await s.stop();
  }
});

test("the weekly limit refuses the submit and keeps the draft, then a reset opens it again", async () => {
  const s = await spine();
  try {
    for (let n = 0; n < 5; n++) {
      const draft = await s.q.create(p, { prompt: "boat " + n, policy: policyOf(s.c) });
      await s.q.submit(draft, "create", 5);
      await settled(s.q, draft.id);
    }
    const sixth = await s.q.create(p, { prompt: "boat five", policy: policyOf(s.c) });
    await expect(s.q.submit(sixth, "create", 5)).rejects.toThrow("Weekly limit reached for create (5 per 7 days)");
    // The draft survived the refusal: nothing was claimed, nothing was queued.
    const open = await s.q.active(p);
    expect(open?.body.prompt).toBe("boat five");
    await s.q.reset(p);
    const submitted = await s.q.submit(open!, "create", 5);
    expect(submitted.status).toBe("queued");
    await settled(s.q, sixth.id);
  } finally {
    await s.stop();
  }
});

test("cancel stops a wish mid-flight and the claim outlives the process", async () => {
  // The GPU held at its door, so the wish is certainly running when the person presses cancel —
  // the claim and the abort, not the render, decide what this process and the next one report.
  const s = await spine({ holdRender: true });
  try {
    const draft = await s.q.create(p, { prompt: "a boat to forget", policy: policyOf(s.c) });
    await s.q.submit(draft, "create", 5);
    for (let n = 0; n < 100; n++) {
      if ((await s.q.get(draft.id)).status === "running") break;
      await Bun.sleep(25);
    }
    expect((await s.q.get(draft.id)).status).toBe("running");
    const stopped = await s.q.move(await s.q.get(draft.id), "cancelled");
    expect(stopped.status).toBe("cancelled");
    s.release(); // let the held door close so the aborted task can finish settling
    // The wish's own task is no longer live; the cancel claim decides the status from here on.
    const live = await s.ledger.live(wishKey(p));
    expect(live.filter((run) => run.externalId === draft.id).length).toBe(0);
    expect((await settled(s.q, draft.id)).status).toBe("cancelled");
    expect(s.rendered()).toBe(0); // the GPU was never reached, so nothing was spent
    // The slot stays spent: like the queue's SQL, which counts every submitted wish that did
    // not fail, a cancelled wish — one with no failed outcome — still consumed the week.
    expect(await s.q.weekly(p, "create")).toBe(1);
  } finally {
    await s.stop();
  }
});

test("position counts every wisher ahead, not just one's own line", async () => {
  // Both renders wait at the GPU door, so both wishes are verifiably in flight at once —
  // the machine-wide line the queue prints is pinned against the task graph, not a row.
  const s = await spine({ holdRender: true });
  try {
    const a = await s.q.create(p, { prompt: "first up", policy: policyOf(s.c) });
    await s.q.submit(a, "create", 5);
    // A sits at the GPU door, task live: the exact moment the queue would print a line.
    for (let ms = 0; ; ms += 25) {
      const live = await s.ledger.live(wishKey(p));
      if (live.some((r) => r.externalId === a.id && r.kind === "running")) break;
      if (ms > 5000) throw new Error("A never reached the GPU door");
      await Bun.sleep(25);
    }
    const b = await s.q.create(p2, { prompt: "second up", policy: policyOf(s.c) });
    const sb = await s.q.submit(b, "create", 5);
    expect(sb.status).toBe("queued");
    // B stands behind A's running task in the machine-wide line — its own room has nothing
    // ahead of it. The queue's position counts every live wish, whoever posted it.
    expect(await s.q.position(b)).toBe(2);
    expect(await s.q.position(a)).toBe(1);
    s.release(); // one shared gate: both renders walk through together
    await settled(s.q, a.id);
    await settled(s.q, b.id);
  } finally {
    // A failed assertion above must not leave the renders parked and hang the close.
    s.release();
    await s.stop();
  }
});

test("the announcement posts exactly once, and a room that never heard it never pays for a render", async () => {
  // Discord flakes on the first announcement: the phase retries, and the room still hears the
  // star line one time — the crash-era promise, now also covering a mere refused post.
  const flaky = await spine({ refusePosts: 1 });
  try {
    const draft = await flaky.q.create(p, { prompt: "a flaky room", policy: policyOf(flaky.c) });
    await flaky.q.submit(draft, "create", 5);
    await settled(flaky.q, draft.id);
    expect(flaky.said.filter((post) => String((post as { content?: string }).content).includes("🌠")).length).toBe(1);
    expect(flaky.rendered()).toBe(1);
  } finally {
    await flaky.stop();
  }
  // A room that refuses every announcement never spends the GPU: the announce phase gates the
  // render, and the wish sits unresolved instead of half-run — the "no render unannounced"
  // guarantee the Queue could only offer as a publish between two SQL writes.
  const deaf = await spine({ refusePosts: Number.POSITIVE_INFINITY });
  try {
    const draft = await deaf.q.create(p, { prompt: "a deaf room", policy: policyOf(deaf.c) });
    await deaf.q.submit(draft, "create", 5);
    for (let ms = 0; ms < 500 && deaf.rendered() === 0; ms += 25) await Bun.sleep(25);
    expect(deaf.rendered()).toBe(0);
    expect(deaf.said.length).toBe(0);
  } finally {
    await deaf.stop();
  }
});

test("the transcript window replays from any cursor and fills whatever a poll missed", async () => {
  // The live view's contract, stated as a test: pages are cursor-continued, and a reader that
  // walks away and comes back re-reads from its last cursor and finds everything it missed.
  const s = await spine();
  try {
    const a = await s.q.create(p, { prompt: "a first boat", policy: policyOf(s.c) });
    await s.q.submit(a, "create", 5);
    await settled(s.q, a.id);
    const first = await s.ledger.window(wishKey(p), undefined, 1);
    expect(first.entries.length).toBe(1);
    expect(first.entries[0]?.kind).toBe("gw.inbound");
    expect(first.cursor).toBeDefined();
    // A second wish lands while the reader is away.
    const b = await s.q.create(p, { prompt: "a second boat", policy: policyOf(s.c) });
    await s.q.submit(b, "create", 5);
    await settled(s.q, b.id);
    const rest = await s.ledger.window(wishKey(p), first.cursor, 100);
    const kinds = rest.entries.map((e) => e.kind);
    expect(kinds[0]).toBe("gw.outbound"); // a's answer — missed by the first page, not lost
    expect(kinds.filter((k) => k === "gw.outbound").length).toBe(2);
    // A room that does not exist answers empty; a cursor from another room's page replays there.
    expect((await s.ledger.window("wish:7:40:nobody")).entries).toEqual([]);
  } finally {
    await s.stop();
  }
});

test("the transcript route answers over the socket in pages a curl can walk", async () => {
  const s = await spine();
  try {
    const draft = await s.q.create(p, { prompt: "a votable boat", policy: policyOf(s.c) });
    await s.q.submit(draft, "create", 5);
    await settled(s.q, draft.id);
    const rooms = await (await transcriptRoute(s.ledger, new URL("http://unserve/transcript"))).json();
    expect(rooms.rooms).toContain(wishKey(p));
    const first = await (await transcriptRoute(s.ledger, new URL("http://unserve/transcript?room=" + encodeURIComponent(wishKey(p)) + "&limit=1"))).json();
    expect(first.entries.map((e: { kind: string }) => e.kind)).toEqual(["gw.inbound"]);
    expect(typeof first.cursor).toBe("string");
    // The second page, fetched with nothing else written since, continues to the end.
    const next = await (await transcriptRoute(s.ledger, new URL("http://unserve/transcript?room=" + encodeURIComponent(wishKey(p)) + "&cursor=" + first.cursor))).json();
    expect(next.entries.map((e: { kind: string }) => e.kind)).toEqual(["gw.outbound"]);
    expect(next.cursor).toBeUndefined(); // the tail answers without a next — nothing more to fetch
    const junk = await (await transcriptRoute(s.ledger, new URL("http://unserve/transcript?room=" + encodeURIComponent(wishKey(p)) + "&limit=abc"))).json();
    expect(junk.entries.length).toBe(2); // a nonsense limit defaults; the room still answers whole
    expect((await transcriptRoute(s.ledger, new URL("http://unserve/transcript?room=x&cursor=not-base64!!"))).status).toBe(400);
    // A room nobody has wish-ed yet answers 200-with-empty, not 404: a reader's poll loop
    // treats rooms uniformly and starts at whatever id the room is keyed before.
    const ghost = await (await transcriptRoute(s.ledger, new URL("http://unserve/transcript?room=wish:9:99:nope"))).json();
    expect(ghost.entries).toEqual([]);
  } finally {
    await s.stop();
  }
});

test("restart closes the one-turn window: a committed render reposts, the GPU is never re-billed", async () => {
  // First process: the wish renders and commits its answer; the harness goes down with delivery
  // the only step left undone — the one-turn window, caught at the render claim.
  const s = await spine();
  const draft = await s.q.create(p, { prompt: "a boat across the crash", policy: policyOf(s.c) });
  const submitted = await s.q.submit(draft, "create", 5);
  expect(submitted.status).toBe("queued");
  for (let ms = 0; ms < 5000; ms += 10) {
    if (await s.ledger.claimed(wishKey(p), draft.id + ":rendered")) break;
    await Bun.sleep(10);
  }
  expect(await s.ledger.claimed(wishKey(p), draft.id + ":rendered")).toBe(true);
  const claimed = (await s.ledger.channel((await s.ledger.roomId(wishKey(p)))!)).claimed;
  const wasDelivered = claimed[draft.id + ":delivered"] !== undefined;
  await s.stop(); // the process dies here, mid-delivery at worst
  // Second process on the same store: the render task must not run again — its stand-in throws —
  // and whatever delivery is still owed lands from the committed entry and the shelf.
  const said2: Spine["said"] = [];
  let renders = 0;
  const ledger2 = await WishLedger.open(
    s.dir,
    ledgerRunners(s.c, s.dir, async (_env, payload) => void said2.push(payload), {
      render: (async () => {
        renders++;
        throw new Error("the GPU must not be spent twice");
      }) as never,
      supervise: (async (_c: unknown, signal: AbortSignal, run: (s: AbortSignal) => Promise<unknown>) =>
        await run(signal)) as never,
    }),
  );
  const q2 = new LedgerWish(ledger2, s.dir);
  await ledger2.ready();
  const done = await settled(q2, draft.id);
  expect(done.status).toBe("sent");
  expect(renders).toBe(0);
  const posts = said2.filter((line) => line.files);
  if (wasDelivered) expect(posts.length).toBe(0); // the post had already landed; no echo
  else expect(posts.length).toBe(1); // the owed delivery reposts from disk, once
  expect(await q2.published(draft.id, p)).toBe(true);
  await ledger2.close();
});

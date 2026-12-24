// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idle } from "./basalt.ts";
import { handoff, supervisorSchema } from "./index.ts";
import { exclusive, type Checkpoint } from "./state.ts";
import { keys, matchesComfy, ownsListener, shellPid, Unreadable, type Pane, type Role } from "./tmux.ts";

const config = supervisorSchema.parse({
  basalt_pane: "%1",
  comfy_pane: "%2",
  basalt_command: ["bin/basalt", "serve", "--config", "server.json"],
  comfy_command: ["uv", "run", "main.py"],
});

test("configuration accepts only fixed distinct targets and single-line argv", () => {
  expect(config.comfy_stop_seconds).toBe(2);
  expect(config.basalt_ready_seconds).toBe(25);
  expect(config.retry_seconds).toBe(120);
  expect(config.starting_retry_seconds).toBe(60);
  // A pane may be named the way an operator would type it.
  expect(supervisorSchema.safeParse({ ...config, comfy_pane: "services:comfy" }).success).toBe(true);
  for (const change of [
    { comfy_pane: "%1" },
    { comfy_pane: "here:1!!" },
    { comfy_command: "typed as string" },
    { comfy_command: ["omp"] },
    { basalt_command: ["serve", "file\nnext"] },
    { basalt_command: ["bin", "\x03"] },
    { comfy_stop_seconds: -1 },
    { deadline_seconds: 0 },
    { basalt_port: 65536 },
    { basalt_api_key_env: "A;B" },
  ])
    expect(supervisorSchema.safeParse({ ...config, ...change }).success).toBe(false);
});

test("the fixed send-keys forms are one gentle Ctrl+C or literal shell-quoted operator argv", () => {
  expect(keys(config, "basalt", "%1", true)).toEqual(["send-keys", "-t", "%1", "C-c"]);
  expect(keys(config, "comfy", "%2", true)).toEqual(["send-keys", "-t", "%2", "C-c"]);
  expect(keys(config, "comfy", "%2", false)).toEqual([
    "send-keys",
    "-t",
    "%2",
    "-l",
    "'uv' 'run' 'main.py'",
    ";",
    "send-keys",
    "-t",
    "%2",
    "Enter",
  ]);
  expect(keys({ ...config, basalt_command: ["bin", "a'b", "$(noop)"] }, "basalt", "%1", false)[4]).toBe(
    "'bin' 'a'\\''b' '$(noop)'",
  );
});

test("tmux guard rejects changed, synchronized, dead, disabled or in-mode panes", () => {
  expect(shellPid("%1", "%1:654:0:0:0:0")).toBe(654);
  for (const flags of ["1:0:0:0", "0:1:0:0", "0:0:1:0", "0:0:0:1", "0:0:0:"]) {
    expect(() => shellPid("%1", "%1:654:" + flags)).toThrow();
  }
  expect(() => shellPid("%1", "%2:654:0:0:0:0")).toThrow();
  expect(matchesComfy(config.comfy_command, ["/bin/uv", "run", "main.py"])).toBe(true);
  expect(matchesComfy(config.comfy_command, ["/venv/bin/python3.12", "main.py"])).toBe(true);
  expect(matchesComfy(config.comfy_command, ["/venv/bin/python", "other.py"])).toBe(false);
});

const router = { models: [{ status: { value: "loaded" } }], swap: null };
const status = {
  ...router,
  service: "basalt",
  loading: false,
  external_sleep: false,
  vram: { pending: null },
  activity: { in_flight: 0 },
  concurrency: { running: 0, queued: 0, preempted: 0 },
};
const metrics = {
  ...router,
  live: { state: "idle", queued: 0, queue: [], slots: { active: 0, queue_depth: 0 }, preempted: null },
};

test("recognizes the pinned single-model service without accepting mixed generations", async () => {
  const a = {
    service: "basalt",
    model: "next",
    loaded: true,
    loading: false,
    activity: { in_flight: 0 },
    concurrency: { serving: 2, requested: 2 },
    vram: { elastic: false },
  };
  const b = {
    engine: { model: "next" },
    live: { state: "idle", queued: 0, queue: [], slots: { active: 0, queue_depth: 0 } },
  };
  const check = (s: unknown, m: unknown) =>
    idle(config, new AbortController().signal, async (_, path) => (path === "/v1/status" ? s : m));
  expect(await check(a, b)).toBe(true);
  expect(await check({ ...a, activity: { in_flight: 1 } }, b)).toBe(false);
  expect(await check({ ...a, swap: {} }, b)).toBe(false);
  expect(await check(a, { ...b, live: { ...b.live, state: "generating" } })).toBe(false);
  expect(await check(a, { ...b, engine: { model: "changed" } })).toBe(false);
  expect(await check(a, metrics)).toBe(false);
});

test("requires affirmative idle on both Basalt read-only endpoints", async () => {
  const signal = new AbortController().signal;
  const probe = (a: unknown, b: unknown) =>
    idle(config, signal, async (_, path) => ({ "/v1/status": a, "/metrics": b })[path]);
  expect(await probe(status, metrics)).toBe(true);
  for (const change of [
    { service: "other" },
    { loading: true },
    { swap: {} },
    { activity: {} },
    { paused: true },
    { activity: { in_flight: 1 } },
    { vram: { pending: {} } },
    { queue_limits: { waiting: 1 } },
    { models: [...router.models, { status: { value: "loaded" }, running: 1 }] },
    ...["running", "queued", "preempted"].map((key) => ({
      concurrency: { ...status.concurrency, [key]: 1 },
    })),
  ])
    expect(await probe({ ...status, ...change }, metrics)).toBe(false);
  for (const change of [
    { live: null },
    { replicas: [{ state: "reading", queued: 0 }] },
    ...[
      { state: "generating" },
      { queued: 1 },
      { slots: { active: 1, queue_depth: 0 } },
      { models: [{ state: "loading" }] },
    ].map((live) => ({ live: { ...metrics.live, ...live } })),
  ])
    expect(await probe(status, { ...metrics, ...change })).toBe(false);
  expect(
    await idle(config, signal, async () => {
      throw new Error("offline");
    }),
  ).toBe(false);
});

test("loopback probe issues only GETs, short-circuits on redirects and never follows them", async () => {
  const visits: string[] = [];
  let redirect = false;
  const fakeServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      visits.push(req.method + " " + path);
      if (redirect) return new Response(null, { status: 302, headers: { location: "/elsewhere" } });
      return Response.json(path === "/metrics" ? metrics : status);
    },
  });
  try {
    const local = { ...config, basalt_port: fakeServer.port! };
    const signal = new AbortController().signal;
    expect(await idle(local, signal)).toBe(true);
    redirect = true;
    expect(await idle(local, signal)).toBe(false);
    expect(visits).toEqual(["GET /v1/status", "GET /metrics", "GET /v1/status"]);
  } finally {
    await fakeServer.stop(true);
  }
});

const states: string[] = [];
afterAll(() => states.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function fake(deadline = 150, deferred?: (why: "starting" | "decoding") => unknown) {
  const controller = new AbortController();
  const panes: Record<Role, Pane> = {
    basalt: { shell: "b", job: "basalt-id" },
    comfy: { shell: "c", job: null },
  };
  let saved: Checkpoint | null = null;
  const journal = {
    load: () => saved,
    save: (record: Checkpoint | null) => {
      saved = structuredClone(record);
    },
  };
  const events: string[] = [];
  const io = {
    inspect: (role: Role, verifyPort?: boolean) => ({ ...panes[role] }),
    paneTarget: (role: Role) => (role === "basalt" ? "%1:1.0" : "%2:1.0"),
    send(role: Role, expected: Pane) {
      expect(expected).toEqual(panes[role]);
      events.push(role + (expected.job ? " C-c" : " start"));
      panes[role].job = expected.job ? null : role + "-id";
    },
    async idle() {
      return true;
    },
    async wait(ms: number, signal?: AbortSignal) {
      signal?.throwIfAborted();
      events.push(String(ms));
    },
  };
  // Basalt reloads are recorded on disk for any other wish process to read,
  // so each scenario gets its own state directory.
  const state = mkdtempSync(join(tmpdir(), "wish-state-"));
  states.push(state);
  const session = handoff({ ...config, deadline_seconds: deadline }, "/comfy", journal, io, state, deferred);
  return { ...session, io, controller, signal: controller.signal, panes, journal, events };
}

// Each wait belongs to the service it waits for: Basalt stops in 5s, Comfy
// starts in 5s, settles for 2s after the post, then Basalt is relaunched.
const success = ["basalt C-c", "5000", "comfy start", "5000", "2000", "comfy C-c", "basalt start"];

// The monitor reads the ComfyUI pane once a second while a wish renders. Two different answers, and
// only one of them is about the render: a pane that cannot be read is no news at all, while a pane that
// was read and shows the service back at its shell means nothing more is coming.
test("a pane that cannot be read while a wish renders does not cost the wish", async () => {
  const t = fake();
  const inspect = t.io.inspect;
  let rendering = false;
  let probes = 0;
  t.io.inspect = (role: Role, verifyPort?: boolean) => {
    if (rendering && role === "comfy") {
      probes++;
      throw new Unreadable("Wish: cannot verify dedicated tmux service pane — pane %2 is not a plain live pane (%2:654:0:1:0:0)");
    }
    return inspect(role, verifyPort);
  };
  const result = await t.execute(t.signal, async () => {
    rendering = true;
    // The monitor runs on a real second, so this waits for it to have looked at all rather than
    // guessing a duration; the bound is only a guard against a monitor that never looked.
    for (let n = 0; n < 300 && !probes; n++) await Bun.sleep(10);
    rendering = false; // the teardown has to be able to read the pane again
    expect(probes).toBeGreaterThan(0);
    return "published";
  });
  expect(result).toBe("published");
  // Nothing was skipped: Comfy is still interrupted, Basalt still restarted, the record still cleared.
  expect(t.events).toEqual(success);
  expect(t.journal.load()).toBeNull();
});

test("a pane read during the render that shows ComfyUI gone ends the wish at once", async () => {
  const t = fake();
  const result = t.execute(t.signal, async (signal) => {
    t.panes.comfy.job = null; // the service stood down while the picture was still owed
    while (!signal.aborted) await Bun.sleep(10).catch(() => {});
    return "published";
  });
  await expect(result).rejects.toThrow("Comfy service exited or changed during rendering");
});

// Two different waits, because the two causes take different times: a Basalt that is
// not answering yet reloads in seconds, one that is decoding takes minutes.
test("a wish that meets a reloading Basalt waits the short interval and hears about it once", async () => {
  const heard: string[] = [];
  const t = fake(150, (why) => heard.push(why));
  const inspect = t.io.inspect;
  let misses = 0;
  t.io.inspect = (role: Role, verifyPort?: boolean) => {
    if (role === "basalt" && verifyPort && misses++ < 2) throw new Error("Basalt has no foreground job");
    return inspect(role);
  };
  expect(await t.execute(t.signal, async () => "published")).toBe("published");
  expect(heard).toEqual(["starting"]);
  expect(t.events.filter((e) => e === "60000")).toHaveLength(2);
  expect(t.events).not.toContain("120000");
});

test("a wish that meets a decoding Basalt waits the long interval and hears about it once", async () => {
  const heard: string[] = [];
  const t = fake(150, (why) => heard.push(why));
  let tries = 0;
  t.io.idle = async () => ++tries > 1;
  expect(await t.execute(t.signal, async () => "published")).toBe("published");
  expect(heard).toEqual(["decoding"]);
  expect(t.events.filter((e) => e === "120000")).toHaveLength(1);
  expect(t.events).not.toContain("60000");
});

test("a busy Basalt is waited out, then render and publish finish before orderly restoration", async () => {
  const t = fake();
  let tries = 0;
  t.io.idle = async () => ++tries > 1;
  const result = await t.execute(t.signal, async (signal) => {
    expect(signal.aborted).toBe(false);
    expect(t.events).toEqual(["120000", ...success.slice(0, 4)]);
    return "published";
  });
  expect(result).toBe("published");
  expect(t.events).toEqual(["120000", ...success]);
  expect(t.journal.load()).toBeNull();
});

test("cancellation while waiting for idle never touches either service", async () => {
  const t = fake();
  t.io.idle = async () => {
    t.controller.abort();
    return false;
  };
  await expect(t.execute(t.signal, async () => {})).rejects.toThrow();
  expect(t.events).toEqual([]);
});

test("a foreground job arriving during the idle check prevents the handoff", async () => {
  const t = fake();
  t.io.idle = async () => {
    t.panes.comfy.job = "unrelated";
    return true;
  };
  await expect(t.execute(t.signal, async () => {})).rejects.toThrow();
  expect(t.events).toEqual([]);
});

test("shutdown between panes restores Basalt without starting Comfy", async () => {
  const t = fake();
  t.io.wait = async () => t.controller.abort();
  await expect(t.execute(t.signal, async () => {})).rejects.toThrow();
  expect(t.events).toEqual(["basalt C-c", "basalt start"]);
});

test("callback error, shutdown and deadline all clean up even with a stuck callback", async () => {
  for (const failure of ["error", "shutdown", "timeout"]) {
    const t = fake(1);
    let observed: AbortSignal | undefined;
    await expect(
      t.execute(t.signal, async (signal) => {
        observed = signal;
        if (failure === "error") throw new Error("render failed");
        if (failure === "shutdown") t.controller.abort();
        await new Promise(() => {});
      }),
    ).rejects.toThrow();
    if (failure !== "error") expect(observed?.aborted).toBe(true);
    expect(t.events).toEqual(success);
  }
});

test("on crash recovery stops only the recorded Comfy job and never replays a wish", async () => {
  const t = fake();
  await expect(
    t.execute(t.signal, async () => {
      t.panes.comfy.job = "unrelated";
    }),
  ).rejects.toThrow();
  expect(t.events).toEqual(success.slice(0, 4)); // stopped nothing it did not start
  expect(t.journal.load()?.phase).toBe("render");
  await expect(handoff(config, "/changed", t.journal, t.io).recover()).rejects.toThrow();
  t.panes.comfy.job = "comfy-id";
  await t.recover();
  await t.recover();
  expect(t.events).toEqual(success);
  expect(t.journal.load()).toBeNull();
});




test("the API port must belong to the pane's own process", async () => {
  // A title that says "python" proves nothing; the socket does.
  const loopback = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}) });
  const any = Bun.serve({ hostname: "::", port: 0, fetch: () => Response.json({}) });
  try {
    expect(ownsListener(process.pid, loopback.port!)).toBe(true);
    expect(ownsListener(process.pid, any.port!)).toBe(true);
    // Somebody else holding it, or holding none of it, is not this pane serving.
    expect(ownsListener(1, loopback.port!)).toBe(false);
    expect(ownsListener(process.pid, 1)).toBe(false);
  } finally {
    await loopback.stop(true);
    await any.stop(true);
  }
});
test("a Basalt restarted by hand is left running and the record is finished", async () => {
  // The wish died mid-render, the operator noticed and brought Basalt back themselves.
  const t = fake();
  await expect(
    t.execute(t.signal, async () => {
      t.panes.comfy.job = "unrelated";
    }),
  ).rejects.toThrow();
  expect(t.journal.load()?.phase).toBe("render");
  t.panes.comfy.job = null; // our ComfyUI went down with the render
  t.panes.basalt.job = "someone-else"; // and Basalt came back under a new process
  await t.recover();
  expect(t.journal.load()).toBeNull();
  // Nothing was interrupted and nothing was started: the running Basalt is not ours to touch.
  expect(t.events.filter((e) => e.startsWith("basalt"))).toEqual(["basalt C-c"]);
});
test("an early service exit aborts the callback and restarts Basalt without interrupting a shell", async () => {
  const t = fake();
  await expect(
    t.execute(t.signal, async () => {
      t.panes.comfy.job = null;
      await new Promise(() => {});
    }),
  ).rejects.toThrow("exited");
  expect(t.events).toEqual(success.filter((e) => e !== "comfy C-c"));
});

test("a slow Comfy shutdown gets no second interrupt and no competing GPU job", async () => {
  const t = fake();
  const send = t.io.send;
  t.io.send = (role, pane) => {
    send(role, pane);
    if (role === "comfy" && pane.job) t.panes.comfy.job = pane.job;
  };
  await expect(t.execute(t.signal, async () => {})).rejects.toThrow();
  expect(t.journal.load()?.phase).toBe("stop-comfy");
  t.panes.comfy.job = null;
  await t.recover();
  expect(t.events.filter((e) => e !== "100")).toEqual(success);
});

test("another instance cannot acquire a handoff; journal survives lock release", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wish-supervisor-"));
  try {
    await exclusive(async (journal) => {
      await expect(exclusive(async () => {}, dir)).rejects.toThrow("locked");
      journal.save({ config: "example", phase: "stop-basalt", ...fake().panes });
    }, dir);
    await exclusive(async (journal) => {
      expect(journal.load()?.phase).toBe("stop-basalt");
      journal.save(null);
    }, dir);
  } finally {
    for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
    rmdirSync(dir);
  }
});

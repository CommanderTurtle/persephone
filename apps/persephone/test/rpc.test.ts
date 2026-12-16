import { test, expect } from "bun:test";
import { Readable } from "node:stream";
import { join } from "node:path";
import { HANG_DEADLINE_MS } from "../../gateway/test/test-support.ts";
import { environment } from "../src/launch.ts";
import { frames } from "../src/frames.ts";
import { prompt, type Steering, type Tool } from "../src/rpc.ts";
import { shelf } from "../src/shelf.ts";

function run(mode: string, signal = AbortSignal.timeout(HANG_DEADLINE_MS)) {
  return prompt(
    process.execPath,
    {
      cwd: import.meta.dir,
      env: environment(),
      args: ["--no-env-file", join(import.meta.dir, "fixture", "omp.ts"), mode],
      ...(["workspace", "busy", "moved"].includes(mode) ?
        { workspace: { id: "test", explicitModel: true } } : {}),
    },
    '/quit\n@/not/a/file @"a b" @s:name',
    shelf({ docs: import.meta.dir }),
    signal,
  );
}
test("RPC steering has its own acknowledgement and uses the same inert input envelope", async () => {
  const steering: Steering = {};
  const stop = AbortSignal.timeout(HANG_DEADLINE_MS);
  const result = prompt(process.execPath, {
    cwd: import.meta.dir,
    env: environment(),
    args: ["--no-env-file", join(import.meta.dir, "fixture", "omp.ts"), "steer"],
  }, "first", [], stop, undefined, undefined, steering);
  let accepted: Promise<boolean> | undefined;
  while (!stop.aborted && !accepted) {
    await Bun.sleep(5);
    accepted = steering.send?.("direction @/not/a/file");
  }
  expect(await accepted).toBe(true);
  expect(await result).toBe("Only the final response");
  expect(steering.send).toBeUndefined();
});

test("RPC returns only the matching completed OMP side record without injecting it", async () => {
  expect(await prompt(process.execPath, {
    cwd: import.meta.dir,
    env: environment(),
    args: ["--no-env-file", join(import.meta.dir, "fixture", "omp.ts"), "btw"],
  }, "side @mention", [], AbortSignal.timeout(HANG_DEADLINE_MS), "btw")).toBe("side answer");
});

test("RPC waits for a durable exit and binds only the requested free workspace session", async () => {
  await expect(run("flush-failed")).rejects.toThrow("settle");
  expect(await run("workspace")).toBe("Only the final response");
  expect(await run("busy")).toContain("busy");
  await expect(run("moved")).rejects.toThrow("Unexpected workspace");
});
test("RPC: restriction survives startup, host tool, acknowledgment, result and settlement", async () => {
  const name = "PERSEPHONE_TEST_SECRET";
  const prev = process.env[name];
  try {
    process.env[name] = "FAKE-DISCORD-KEY";
    expect(await run("ok")).toBe("Only the final response");
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
});
test("RPC never delivers old text on failed, incomplete or interrupted turns", async () => {
  await expect(run("dropped")).rejects.toThrow();
  await expect(run("fail")).rejects.toThrow();
  // hang-deadline: behavior-under-test -- terminate a subprocess even before the handshake
  await expect(run("stall", AbortSignal.timeout(200))).rejects.toThrow();
});
test("RPC missing executable does not hang or leak", async () => {
  await expect(
    prompt(
      "not-installed-persephone-omp",
      {
        args: [],
        cwd: import.meta.dir,
        env: environment(),
      },
      "text",
      [],
      AbortSignal.timeout(HANG_DEADLINE_MS),
    ),
  ).rejects.toThrow();
});
test("RPC v2 frame boundaries, ordering and length", async () => {
  const raw = Buffer.from(JSON.stringify({ type: "hello", value: "🐢" }));
  const pieces = [raw.subarray(0, raw.length - 3), raw.subarray(raw.length - 3)].map(
    (data, index) =>
      JSON.stringify({
        type: "rpc_chunk",
        chunkId: "a",
        index,
        count: 2,
        byteLength: raw.length,
        data: data.toString("base64"),
      }) + "\n",
  );
  async function read(lines: string[]) {
    const result = [];
    for await (const event of frames(Readable.from(lines.map((s) => Buffer.from(s))))) result.push(event);
    return result;
  }
  expect(await read(pieces)).toEqual([{ type: "hello", value: "🐢" }]);
  await expect(read(pieces.slice(0, 1))).rejects.toThrow();
  await expect(read([pieces[0]!, raw.toString() + "\n"])).rejects.toThrow();
  await expect(read(pieces.reverse())).rejects.toThrow();
});
test("usage and compaction never emit private session metadata or run a model prompt", async () => {
  for (const command of ["get_session_stats", "insights", "compact"] as const) {
    const result = await prompt(
      process.execPath,
      {
        cwd: import.meta.dir,
        env: environment(),
        args: ["--no-env-file", join(import.meta.dir, "fixture", "omp.ts"), "ok"],
      },
      "unused",
      [],
      AbortSignal.timeout(HANG_DEADLINE_MS),
      command,
    );
    if (command === "insights") {
      expect(result).toContain("10 cache read");
      expect(result).not.toMatch(/never-send|private/);
    } else expect(result).toBe(command === "compact" ? "Conversation compressed." : "8 messages · 125 tokens");
  }
});
test("rewind walks the active chain, never sends a stale or other user's turn", async () => {
  const undo = (command: "undo" | "retry", speaker?: string) =>
    prompt(
      process.execPath,
      {
        cwd: import.meta.dir,
        env: environment(),
        args: ["--no-env-file", join(import.meta.dir, "fixture", "omp.ts"), command],
      },
      "unused",
      [],
      AbortSignal.timeout(HANG_DEADLINE_MS),
      command,
      speaker,
    );
  expect(await undo("undo")).toContain("Rewound");
  expect(await undo("retry")).toBe("Only the final response");
  expect(await undo("retry", "different")).toContain("No matching");
});

test("a host tool that throws tells the operator why, not just that something was unavailable", async () => {
  const exploding: Tool = {
    name: "_boom",
    description: "Always fails.",
    parameters: {},
    invoke: async () => {
      throw new Error("Drawing failed: memory allocation of 9223372036854775807 bytes failed");
    },
  };
  const lines: string[] = [];
  const printed = console.error;
  console.error = (...parts: unknown[]) => lines.push(parts.join(" "));
  try {
    await prompt(
      process.execPath,
      {
        cwd: import.meta.dir,
        env: environment(),
        args: ["--no-env-file", join(import.meta.dir, "fixture", "omp.ts"), "ok"],
      },
      "unused",
      [exploding],
      AbortSignal.timeout(HANG_DEADLINE_MS),
    );
  } finally {
    console.error = printed;
  }
  expect(lines.some((l) => l.startsWith("Host tool failed: _boom") && l.includes("memory allocation"))).toBe(true);
});

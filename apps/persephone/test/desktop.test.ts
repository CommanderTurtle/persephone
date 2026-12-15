import { expect, test } from "bun:test";
import { join } from "node:path";
import { computer } from "../src/computer.ts";
import { invocation, Desktop } from "../src/desktop.ts";
import type { Media } from "../src/platform.ts";

const signal = new AbortController().signal;
const literal = "{click}\n} {press Win Enter} $Z ' \" \\";
const inputs = [
  { action: "screenshot" },
  { action: "click", x: 12, y: 90 },
  { action: "double_click", x: 100, y: 99 },
  { action: "right_click", x: 3, y: 4 },
  { action: "move", x: 1279, y: 799 },
  { action: "drag", x: 12, y: 24, to_x: 200, to_y: 30 },
  { action: "scroll", direction: "left", amount: 3, x: 1, y: 3 },
  { action: "scroll", direction: "down" },
  { action: "type", text: literal },
  { action: "key", keys: "ctrl+l Return" },
  { action: "open", url: "https://example.org/?q={test}" },
  { action: "wait", seconds: 1 },
  { action: "run", command: "printf 'demo'" },
];

function mock() {
  const jobs: object[] = [];
  const media: Media = { cards: [], images: new Map() };
  const png = Buffer.alloc(33);
  png.write("89504e470d0a1a0a", 0, "hex");
  png.writeUInt32BE(1280, 16);
  png.writeUInt32BE(800, 20);
  const desktop = computer(
    {
      async exchange(job) {
        jobs.push(job);
        if ("command" in job) return { stdout: "demo", exit: 7 };
        return { png: png.toString("base64") };
      },
    },
    media,
  );
  return { desktop, jobs, media };
}

test("one flat computer tool, raw text stays out of scripts and screenshots are private unless shared", async () => {
  const { desktop, jobs, media } = mock();
  expect(desktop.name).toBe("computer");
  for (const input of inputs) {
    const response = await desktop.invoke(input, signal);
    if (input.action === "run") expect(response).toEqual([{ type: "text", text: "demo\n[exit 7]" }]);
    else expect(response[0]?.type).toBe("image");
  }
  expect(jobs[8]).toEqual({ script: "{paste Z}", buffers: { Z: literal } });
  expect(jobs[9]).toEqual({ script: "{press ctrl l}{press Return}" });
  expect(jobs[6]).toMatchObject({ horizontal: -3 });
  expect(jobs[7]).toEqual({ script: "{wheeldown 5}" });
  expect(media.images.size).toBe(0);
  await desktop.invoke({ action: "screenshot", share: true }, signal);
  expect(media.images.size).toBe(1);
});
test("out of range, cross-action fields, invalid chord and unsafe URLs never reach the bridge", async () => {
  const { desktop, jobs } = mock();
  for (const bad of [
    { action: "click", x: 1280, y: 1 },
    { action: "wait", seconds: 11 },
    { action: "move", x: 0 },
    { action: "key", keys: "x}{press WIN" },
    { action: "type", text: "hi", command: "echo" },
    { action: "scroll", direction: "left", y: 0 },
    { action: "open", url: "file:///tmp/demo" },
    { action: "screenshot", share: "true" },
    { action: "shell", command: "echo" },
  ])
    await expect(desktop.invoke(bad, signal)).rejects.toThrow();
  expect(jobs).toEqual([]);
});

test("guest launches use fixed pipes, no host mounts or inbound ports, and no ambient network by default", () => {
  const args = invocation(
    {
      driver: "docker",
      allowGuestExecution: true,
      image: "persephone-desktop:local",
      runtime: "default",
      network: "none",
    },
    "fake",
  );
  expect(args).toContain("--network=none");
  expect(args).toContain("--read-only");
  expect(args).toContain("--user=1000:1000");
  expect(args.join(" ")).not.toMatch(/--privileged|--mount|--volume|--publish|--env|\.sock/);
});
test.skipIf(!process.env.MACROHELP_WORKFLOW)(
  "compile actual Macrohelp registry without dispatching input",
  async () => {
    const { desktop, jobs } = mock();
    for (const input of inputs) await desktop.invoke(input, signal);
    const compiled = jobs.map((job) => {
      const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../guest/registry.cjs")], {
        stdin: Buffer.from(JSON.stringify({ id: crypto.randomUUID(), job })),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
      return JSON.parse(p.stdout.toString()).task.actions;
    });
    expect(compiled[1][0].cursormovsmap[0].slice(-2)).toEqual([12, 90]);
    expect(compiled[5][0].optionalkeysstroke).toEqual(["LEFT_MOUSE"]);
    expect(compiled[8]).toHaveLength(1);
    expect(compiled[8][0].content).toBe(literal);
    expect(compiled[9][0].keysmap["0"][1]).toEqual(["CONTROL_LEFT"]);
    expect(compiled[10][0].keysmap["0"][1]).toEqual(["WINDOWS", "SHIFT_LEFT"]);
    expect(compiled[11][0].duration).toBe(1);
    expect(compiled[12][0].sysCommandType).toBe("executeprogram");
  },
);

test("one guest per turn: serialized calls, framed replies, correlation and cancellation", async () => {
  const failure = (err: Error) => err.message;
  const make = () =>
    new Desktop({ driver: "omarchy", bridge: "fixture", allowGuestExecution: true }, signal, () => [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "fixture", "desktop.ts"),
    ]);
  const first = make();
  try {
    const answers = await Promise.all([first.exchange({}, signal), first.exchange({}, signal)]);
    expect(answers.map((a) => a.stdout)).toEqual(["1", "2"]);
    expect(await first.exchange({ wrong: true }, signal).catch(failure)).toBe("Desktop disconnected");
    expect(await first.exchange({}, signal).catch(failure)).toBe("Desktop stopped");
  } finally {
    await first.close();
  }
  const second = make();
  try {
    expect((await second.exchange({}, signal)).stdout).toBe("1");
    // hang-deadline: behavior-under-test -- cancellation stops a live guest
    const stop = AbortSignal.timeout(100);
    expect(await second.exchange({ stall: true }, stop).catch(failure)).toBe("Desktop disconnected");
  } finally {
    await second.close();
  }
});

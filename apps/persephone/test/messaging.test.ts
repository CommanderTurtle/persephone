import { test, expect } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { HANG_DEADLINE_MS } from "../../gateway/test/test-support.ts";
import { parseSettings } from "../src/settings.ts";
import { admitted, conversation, type Agent, type Personal } from "../src/config.ts";
import { check, review } from "../src/setup.ts";
import { Pairing } from "../src/pairing.ts";
import { Gateway } from "../src/gateway.ts";
import { launch } from "../src/launch.ts";
import { session, visible } from "../src/sessions.ts";
import { State } from "../src/state.ts";
import type { Message, Transport } from "../src/platform.ts";

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "persephone-messages-"));
  return {
    dir,
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const raw = `platforms:
  discord:
    enabled: true
    token: \${DISCORD_PERSONAL_TOKEN}
    allowed_users: [123456789012345678, "<@!456>"]
    extra:
      free_response_channels: [111]
      channel_prompts:
        111: "Be concise."
    channel_overrides:
      111:
        model: small
        provider: local
        system_prompt: parent
      222:
        system_prompt: thread
        allow_silence: true
  slack:
    enabled: false
models: ["local/large"]
personalities: {gardener: "In the garden."}`;
const profile = () => parseSettings(raw, {}).profiles[0] as Personal;
const msg: Message = {
  id: "1",
  room: "111",
  sender: "123456789012345678",
  direct: false,
  addressed: true,
  guild: "77",
  text: "Hello",
};
const fake: Transport = { async listen() {}, async send() {} };

test("both YAML layouts and JSON, exact snowflakes, quoted names, auth and environment", () => {
  const p = profile();
  expect(p.allow).toEqual([msg.sender, "456"]);
  expect(p.transport.options.tokenEnv).toBe("DISCORD_PERSONAL_TOKEN");
  expect(admitted(p, msg)).toBe(true);
  expect(admitted(p, { ...msg, sender: "someone" })).toBe(false);
  const { profiles } = parseSettings("discord: {allowed_channels: [222], allowed_roles: [999]}", {
    DISCORD_ALLOWED_USERS: "123,456",
    GATEWAY_ALLOWED_USERS: "456,789",
  });
  const q = profiles[0] as Personal;
  expect(q.allow).toEqual(["123", "456", "789"]);
  expect(admitted(q, { ...msg, sender: "123" })).toBe(false);
  expect(admitted(q, { ...msg, roleGranted: true, thread: "222" })).toBe(true);
  expect(conversation(msg, p)).not.toEqual(conversation({ ...msg, sender: "456" }, p));
  const m = { ...msg, thread: "222" };
  expect(conversation(m, p)).toEqual(conversation({ ...m, sender: "456" }, p));
  expect(conversation({ ...m, direct: true }, p)).not.toEqual(
    conversation({ ...m, direct: true, sender: "456" }, p),
  );
  expect(parseSettings(JSON.stringify({ profiles: [p] }), {}).profiles).toEqual([p]);
});

test("no accidental authority via ambiguous aliases, plain keys, wildcards or ignored typos", () => {
  for (const invalid of [
    "discord: {token: SECRET_SHOULD_NOT_PRINT}",
    "discord: {allow_all_users: true, persephone: {access: read-host}}",
    "discord: {allowed_users: ['*'], persephone: {access: edit-host}}",
    "discord: {allow_user: '123'}",
    "discord: {enabled: true, enabled: false}",
    "discord: &base {}\nslack: *base",
    "discord: {extra: {constructor: 'x'}}",
    "discord: {}\nplatforms: {discord: {}}",
    "discord: {extra: {allowed_users: []}, allowed_users: ['123']}",
  ])
    expect(() => parseSettings(invalid, {})).toThrow();
});

test("home, private endpoints, mutually exclusive listeners and exact Signal aliases", () => {
  const env = {
    SLACK_HOME_CHANNEL: "C123",
    SLACK_HOME_CHANNEL_THREAD_ID: "77.123",
    BLUEBUBBLES_PASSWORD: "NEVER_STORE_THIS",
  };
  const parsed = parseSettings(
    `slack: {}
bluebubbles: {server_url: "http://127.0.0.1:1234", webhook_port: 3978}
signal: {account: +12345678901, allowed_users: [+12345678901]}
teams: {client_id: 12345678-abcd-1234-abcd-123456789012, tenant_id: 12345678-abcd-1234-abcd-123456789012}`,
    env,
  );
  expect(JSON.stringify(parsed)).not.toContain(env.BLUEBUBBLES_PASSWORD);
  const forType = (id: string) => parsed.profiles.find((p) => p.id === id) as Personal;
  expect(forType("slack").messaging?.home).toEqual({ id: "C123", threadId: "77.123" });
  expect(admitted(forType("signal"), { ...msg, direct: true, senderAlt: "+12345678901" })).toBe(true);
  expect(admitted(forType("slack"), { ...msg, direct: true, senderAlt: "+12345678901" })).toBe(false);
  expect(() => review(parsed.profiles, process.cwd())).toThrow("Duplicate listener port");
});

test("operator approval works while gateway owns state, with no plaintext code or universal grant", () => {
  using root = temp();
  const p = profile();
  const a = new Pairing(root.dir, p);
  const b = new Pairing(root.dir, p);
  const elevated = new Pairing(root.dir, { ...p, access: "read-host" });
  try {
    const code = a.request("unknown", "pair")!;
    expect(code).toMatch(/^[A-Z2-9]{8}$/);
    expect(a.request("unknown", "pair")).toBeUndefined();
    expect(JSON.stringify(b.list())).not.toContain(code);
    expect(b.approve(code)).toBe(true);
    expect(b.approve(code)).toBe(false);
    expect(a.allowed("unknown")).toBe(true);
    expect(elevated.allowed("unknown")).toBe(false);
    expect(b.revoke(b.list().approved[0]!)).toBe(true);
    expect(a.allowed("unknown")).toBe(false);
    const now = Date.now();
    const expired = a.request("other", "pair", now)!;
    expect(b.approve(expired, now + 3600000)).toBe(false);
    for (let i = 0; i < 3; i++) expect(a.request("new" + i, "pair")).toBeTruthy();
    expect(a.request("full", "pair")).toBeUndefined();
    expect(a.request("declined", "decline", now)).toBe("decline");
    expect(a.request("declined", "decline", now + 10)).toBeUndefined();
  } finally {
    a.close();
    b.close();
    elevated.close();
  }
  expect(readFileSync(join(root.dir, "agent.discord", "pairing.sqlite")).includes("unknown")).toBe(false);
});

test("controls persist across restarts, obey thread isolation and never change the agent's grants", () => {
  using root = temp();
  const p = profile();
  let state = new State(root.dir, p);
  const run = (cmd: string, m = msg) => session(state.db, p, m, cmd);
  const model = () => {
    const cfg = run("hi");
    if (typeof cfg === "string") throw new Error("unexpected control");
    return launch(p, msg, state.dir, "", cfg).args;
  };
  try {
    const before = model();
    expect(before).toContain("--session-dir");
    const project = { ...p, sessionStore: "workspace" as const };
    const bind = (sender: string) => launch(project, { ...msg, sender }, state.dir, "");
    expect(bind("A").args).not.toContain("--session-dir");
    expect(bind("A").workspace?.id).toBe(bind("A").workspace?.id);
    expect(bind("A").workspace?.id).not.toBe(bind("B").workspace?.id);
    expect(before).toContain("local/small");
    expect(before.join(" ")).toContain("parent\nBe concise");
    expect(run("/title One")).toContain("One");
    expect(run("/model untrusted:model")).toContain("configured");
    expect(run("/model local:large")).toContain("local/large");
    expect(run("/personality gardener")).toContain("gardener");
    const args = model();
    expect(args).toContain("local/large");
    expect(args.join(" ")).toContain("In the garden.");
    expect(args).toContain("--no-tools");
    expect(args[args.indexOf("--session-id") + 1]).toBe(before[before.indexOf("--session-id") + 1]);
    expect(run("/new")).toContain("2");
    expect(model()).not.toEqual(args);
    state.close();
    state = new State(root.dir, p);
    expect(run("/resume One")).toContain("Resumed");
    expect(model()).toEqual(args);
    const thread = { ...msg, thread: "222" };
    expect(run("hi", thread)).toMatchObject({ silence: true, instructions: "thread\nBe concise." });
    expect(run("/resume One", thread)).toContain("No matching");
    expect(run("/usage")).toMatchObject({ command: "get_session_stats" });
    expect(run("/compress")).toMatchObject({ command: "compact" });
    expect(visible("[SILENT]", true)).toBe("");
    expect(visible("NO_REPLY", false)).toContain("not to reply");
    expect(visible("Here is NO_REPLY", true)).toBe("Here is NO_REPLY");
  } finally {
    state.close();
  }
});

test(
  "new thread and its first reply serialize; stop cancels only that session, without cooldown",
  async () => {
    using root = temp();
    const p = profile();
    const state = new State(root.dir, p);
    const replies: string[] = [];
    const calls: string[] = [];
    const started = Promise.withResolvers<void>();
    const io: Transport = {
      ...fake,
      async prepare(m) {
        return m.route?.startThread ? { ...m, thread: m.id } : m;
      },
      async send(m, text) {
        replies.push(m.room + ":" + text);
      },
    };
    const gateway = new Gateway(p, io, state, async (m, tone, signal) => {
      calls.push(m.id);
      if (m.id === "1") {
        started.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
      return { text: "answer" };
    });
    try {
      await gateway.receive({ ...msg, route: { startThread: "1" } });
      await started.promise;
      await gateway.receive({ ...msg, thread: "1", id: "2" });
      await gateway.receive({ ...msg, id: "3", room: "other" });
      await gateway.receive({ ...msg, id: "4", thread: "1", text: "/stop" });
      await gateway.idle();
      expect(calls).toEqual(["1", "3"]);
      expect(replies.sort()).toEqual(["111:Stopped.", "other:answer"]);
      expect(state.blocked(msg)).toBe(false);
      await gateway.receive({ ...msg, id: "5", thread: "1" });
      await gateway.idle();
      expect(calls).toEqual(["1", "3", "5"]);
    } finally {
      state.close();
    }
  },
  HANG_DEADLINE_MS,
);

test("DM admission, controls and command boundaries precede inference", async () => {
  using root = temp();
  const p = profile();
  const state = new State(root.dir, p);
  const pairs = new Pairing(root.dir, p);
  const replies: string[] = [];
  let count = 0;
  const dm = { ...msg, sender: "stranger", direct: true };
  const io: Transport = {
    ...fake,
    async prepare(m) {
      return { ...m, text: "/new" };
    },
    async send(m, text) {
      replies.push(text);
    },
  };
  const gateway = new Gateway(
    p,
    io,
    state,
    async () => {
      count++;
      return { text: "answer" };
    },
    undefined,
    pairs,
  );
  try {
    await gateway.receive({ ...dm, direct: false });
    expect(replies).toEqual([]);
    await gateway.receive(dm);
    expect(count).toBe(0);
    expect(pairs.approve(replies[0]!.split(" ")[2]!.slice(0, 8))).toBe(true);
    await gateway.receive({ ...dm, id: "post", text: "ok" });
    await gateway.receive({ ...dm, id: "ctl", text: "/status" });
    await gateway.idle();
    expect(replies[1]).toBe("answer");
    expect(replies[2]).toContain("chat");
    expect(count).toBe(1);
  } finally {
    pairs.close();
    state.close();
  }
});

test(
  "default YAML init and legacy config are usable and never clobbered",
  () => {
    using root = temp();
    const file = join(root.dir, "chat.yaml");
    const run = (...args: string[]) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "../src/cli.ts"),
          "--config",
          file,
          ...args,
        ],
        {
          env: {
            ...process.env,
            DISCORD_BOT_TOKEN: "NEVER_COPY_ME",
            GATEWAY_ALLOWED_USERS: "",
            DISCORD_ALLOW_ALL_USERS: "false",
          },
        },
      );
    expect(run("init").exitCode).toBe(0);
    const first = readFileSync(file, "utf8");
    expect(run("init").exitCode).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(first);
    const plan = run("plan", "discord");
    expect(plan.exitCode).toBe(0);
    expect(JSON.parse(plan.stdout.toString())[0]).toMatchObject({ id: "discord", rooms: 0, access: "chat" });
    expect(first + plan.stdout.toString()).not.toContain("NEVER_COPY_ME");
    expect(run("send", "discord").exitCode).toBe(1);
  },
  2 * HANG_DEADLINE_MS,
);

// A missing shelf names itself. An anonymous ENOENT carries a `code`, so the CLI prints its
// generic hint and the operator cannot tell which of several shelves a typo, a relative path
// or an unexpanded ~ actually pointed at.
test("doctor reports which shelf is missing", () => {
  if (!Bun.which("rg")) return; // a shelf needs ripgrep, and that is reported before paths
  process.env.PERSEPHONE_SHELF_DIAG_TEST = "x";
  using t = temp();
  const shelf = join(t.dir, "absent");
  const profile = parseSettings(
    `profiles:
  - id: public
    kind: discord-public
    discord: { tokenEnv: PERSEPHONE_SHELF_DIAG_TEST, guilds: ["1"] }
    rooms: ["2"]
    shelves: { notes: ${shelf} }`,
  ).profiles[0] as Agent;
  try {
    expect(() => check(profile, join(t.dir, "state"), join(t.dir, "config.yaml"))).toThrow(
      "Missing shelves.notes: " + shelf,
    );
  } finally {
    delete process.env.PERSEPHONE_SHELF_DIAG_TEST;
  }
});

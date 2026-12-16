import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSettings } from "../src/settings.ts";
import { admitted, conversation, needsGate, type Personal } from "../src/config.ts";
import { Gateway } from "../src/gateway.ts";
import { launch } from "../src/launch.ts";
import { session, visible } from "../src/sessions.ts";
import { State } from "../src/state.ts";

const yaml = `
gateway:
  platforms:
    discord:
      allowed_users: [12,34]
      extra:
        group_allow_from: [12,34]
        group_allow_admin_from: [12]
        group_user_allowed_commands: [/status, usage]
        allow_admin_from: [34]
      persephone:
        access: edit-host
        gateUsers: [34]
        gatedAccess: chat
        gate:
          url: http://127.0.0.1:9000/v1/systemone
          instructions: project questions
        model: test/base
models: ["test/next"]
`;
const project = () => parseSettings(yaml, {}).profiles[0] as Personal;
const m = { id: "1", room: "100", guild: "77", sender: "34", text: "hi", direct: false, addressed: true };
function setup() {
  const root = mkdtempSync(join(tmpdir(), "team-"));
  const p = project();
  const state = new State(root, p);
  return { p, state, [Symbol.dispose]() { state.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("DM and group command policies never grant admission or leak privileged controls", () => {
  using ctx = setup();
  const { p, state } = ctx;
  expect(admitted(p, { ...m, sender: "99" })).toBe(false);
  const run = (value: string, msg = m) => session(state.db, p, msg, value);
  expect(run("/help")).not.toContain("/stop");
  expect(run("/new")).toContain("permission");
  expect(run("/whoami")).toContain("user");
  expect(run("/usage")).toMatchObject({ command: "get_session_stats" });
  expect(run("/new DM", { ...m, direct: true })).toContain("DM");
  expect(run("/usage", { ...m, direct: true, sender: "12" })).toMatchObject({ command: "get_session_stats" });
  expect(() => parseSettings(yaml.replace("gatedAccess: chat", "gatedAccess: native-with-subagents"), {})).toThrow();
});

test("shared threads partition selected users and never trust an indirect grant", () => {
  const p = project();
  const shared = { ...m, thread: "7" };
  expect(conversation(shared, p)).not.toBe(conversation({ ...shared, sender: "12" }, p));
  expect(needsGate(p, { ...shared, sender: "99", direct: true })).toBe(true);
  expect(needsGate(p, { ...shared, sender: "12" })).toBe(false);
});

test("Jev only receives selected admitted senders; nudges and rejected slash actions have no authority", async () => {
  using ctx = setup();
  const { p, state } = ctx;
  const runs: string[][] = [];
  const decisions: string[] = [];
  const sent: string[] = [];
  const gateway = new Gateway(p, { async listen() {}, async send(_, text) { sent.push(text); } }, state,
    async (msg, tone, _, cfg, personal) => {
      runs.push(launch(personal!, msg, state.dir, tone, cfg).args);
      return { text: "done" };
    }, async (_, text) => {
      decisions.push(text);
      return text === "noise" ? { nudge: "be brief" } : text === "deny" ? null : "";
    });
  await gateway.receive({ ...m, sender: "99", text: "unknown" });
  await gateway.receive({ ...m, id: "2", sender: "12" });
  await gateway.idle();
  for (const text of ["/stop", "hello", "noise", "deny"]) {
    await gateway.receive({ ...m, text, id: text });
    await gateway.idle();
  }
  expect(decisions).toEqual(["hello", "noise", "deny"]);
  expect(sent.some((s) => s.includes("permission"))).toBe(true);
  expect(runs).toHaveLength(3);
  expect(runs[0]).toContain("read,grep,glob,edit,write");
  expect(runs[1]).not.toContain("--tools");
  expect(runs[2]).toContain("--no-session");
  expect(runs[2]).not.toContain("--tools");
});

test("only the same trusted sender can steer; background work does not lock the current session", async () => {
  using ctx = setup();
  const { p, state } = ctx;
  const sent: string[] = [];
  const directions: string[] = [];
  const started: string[] = [];
  const release = Promise.withResolvers<void>();
  p.messaging!.busy_input_mode = "steer";
  p.messaging!.group_allow_from = ["12", "34", "56"];
  p.messaging!.group_allow_admin_from = ["12", "34", "56"];
  const gateway = new Gateway(p, { async listen() {}, async send(_, text) { sent.push(text); } }, state,
    async (message, _, _signal, cfg, _user, steering) => {
      started.push((cfg?.ephemeral ? "bg:" : "") + (cfg?.prompt ?? message.text));
      if (message.id === "1") {
        steering!.send = async (value) => { directions.push(value); return true; };
        await release.promise;
      }
      return { text: "done" };
    });
  const send = (id: string, text: string, sender = "12") =>
    gateway.receive({ ...m, id, text, sender, thread: "7" });
  await send("1", "start");
  await send("2", "/steer turn left");
  await send("3", "now right");
  await send("4", "/steer another", "56");
  await send("5", "/queue last");
  await send("6", "/bg unrelated");
  expect(started).toEqual(["start", "bg:unrelated"]);
  release.resolve();
  await gateway.idle();
  expect(started).toEqual(["start", "bg:unrelated", "another", "last"]);
  expect(directions).toEqual(["turn left", "now right"]);
  expect(sent).toContain("Guidance sent.");
});

test("named resets, find, per-turn model, ephemeral questions and effort are conversation-local", () => {
  using ctx = setup();
  const { p, state } = ctx;
  const run = (value: string) => session(state.db, p, { ...m, sender: "12" }, value);
  expect(run("/new Garden")).toContain("Garden");
  expect(run("/model test:next --once")).toContain("Next prompt");
  expect(run("/reasoning high")).toContain("high");
  expect(run("/usage")).toMatchObject({command: "get_session_stats"});
  expect(run("/queue a\nb")).toMatchObject({prompt: "a\nb", effort: "high", model: "test/next"});
  expect(run("/btw side")).toMatchObject({command: "btw", prompt: "side", model: "test/base"});
  expect(run("/new")).toContain("2");
  expect(run("/resume find gar")).toContain("Garden");
  expect(run("/reasoning")).toContain("inherit");
  expect(run("/resume Garden")).toContain("Resumed");
  expect(run("/reasoning")).toContain("high");
  expect(visible("[ SI\u200bLENT ]", true)).toBe("");
  expect(visible("Please be SILENT", true)).toBe("Please be SILENT");
});

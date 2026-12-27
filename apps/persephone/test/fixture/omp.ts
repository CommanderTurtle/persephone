import { createInterface } from "node:readline";
import { join } from "node:path";
import { appendFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
const send = (o: object) => console.log(JSON.stringify(o));
const mode = process.env.FIXTURE_MODE ?? process.argv[2];
// The gateway child gets a fixed environment allowlist with no test wiring in it, so the replay
// evidence rides a sidecar beside this fixture file. Only the replay driver reads it.
const spawnLog = mode === "replay" ? join(import.meta.dirname, ".replay-spawns.log") : undefined;
let answer: string | undefined;

// A replay turn leaves the same evidence real OMP does: one JSONL under --session-dir carrying the
// user prompt (with the gateway marker), then the assistant answer, appended across turns of one
// session id. That file is exactly what the durable ledger's recovery probe reads.
function transcriptFile(): string {
  const argv = process.argv;
  const dir = argv[argv.indexOf("--session-dir") + 1];
  const id = argv[argv.indexOf("--session-id") + 1];
  if (!dir || !id) throw new Error("replay needs --session-dir and --session-id");
  mkdirSync(dir, { recursive: true });
  const existing = readdirSync(dir).find((name) => name.endsWith(`_${id}.jsonl`));
  return join(dir, existing ?? `${Date.now()}_${id}.jsonl`);
}
const record = (role: string, text: string) =>
  appendFileSync(
    transcriptFile(),
    JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } }) + "\n",
  );
if (mode === "stall") await Bun.sleep(1000000);
if (process.env.PERSEPHONE_TEST_SECRET) process.exit(3);
send({
  type: "ready",
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
});
let tools: string[] = [];
for await (const line of createInterface({ input: process.stdin })) {
  const { type, id, tools: defs, result, message, sessionDir, sessionId, provider, modelId } = JSON.parse(line);
  const ok = (data?: unknown) => send({ id, type: "response", success: true, command: type, data });
  if (type === "get_state") {
    ok({ sessionFile: join(import.meta.dir, "boot"), model: { provider: "example", id: "tiny" } });
  } else if (type === "get_session_lease") {
    ok({ held: mode === "busy" ? ["held"] : [], unknown: [] });
  } else if (type === "open_session") {
    if (sessionDir !== import.meta.dir || provider !== "example" || modelId !== "tiny") process.exit(7);
    ok({ sessionId, sessionFile: join(sessionDir, mode === "moved" ? "../other" : "current"), cancelled: false });
  } else if (type === "btw") {
    const input = JSON.parse(line);
    if (input.inject !== false || input.question.includes("@")) process.exit(10);
    const record = { id: "current-side", status: "running" };
    send({ type: "btw_record", record });
    ok({ record });
    send({ type: "btw_record", record: { id: "stale", status: "complete", answer: "stale" } });
    send({ type: "btw_record", record: { ...record, status: "complete", answer: "side answer" } });
  } else if (type === "get_entries") {
    const user = (id: string) => ({
      id,
      parentId: null,
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: 'Incoming chat (JSON): {"question":1,"text":"' + id + '"}' }],
      },
    });
    ok({
      leafId: "answer",
      entries: [
        user("active"),
        { id: "answer", parentId: "active", type: "message", message: { role: "assistant" } },
        user("other"),
      ],
    });
  } else if (type === "navigate_tree" || type === "set_label") {
    if (JSON.parse(line).entryId !== "active") process.exit(5);
    ok({ cancelled: false });
  } else if (type === "set_host_tools") {
    tools = defs.map((d: { name: string }) => d.name);
    ok({ toolNames: tools });
  } else if (type === "prompt") {
    if (!message.startsWith("Incoming chat (JSON): ") || message.includes("@")) process.exit(1);
    ok();
    if (mode === "replay") {
      const text = String(JSON.parse(message.slice("Incoming chat (JSON): ".length)).text);
      record("user", text);
      if (spawnLog) appendFileSync(spawnLog, "spawn\n");
      const tag = /\[gw:([^\]]+)\]/.exec(text)?.[1] ?? "untagged";
      answer = "answer " + tag;
      await Bun.sleep(400); // the transcript is written before the frame, like a finished model turn
      record("assistant", answer);
      if (spawnLog) appendFileSync(spawnLog, "answered " + tag + "\n");
      // A driver that crashes here finds the answer in the transcript and never re-bills. The
      // environment the gateway passes to a turn is a fixed allowlist, so the crash switch is a file
      // beside the spawn log, not an env var.
      if (spawnLog && existsSync(spawnLog + ".stall")) await Bun.sleep(100000);
      send({ type: "prompt_result", id, status: "completed", agentInvoked: true, sessionSettled: false });
      send({ type: "session_settled" });
      continue;
    }
    if (mode === "retry") {
      if (!message.includes('"text":"active"')) process.exit(6);
      send({ type: "prompt_result", id, status: "completed", agentInvoked: true, sessionSettled: true });
      continue;
    }
    if (mode === "dropped") process.exit(0);
    if (mode === "steer") continue;
    send({ type: "host_tool_call", id: "sample", toolName: tools[0], arguments: { path: "" } });
  } else if (type === "steer") {
    if (!message.startsWith("Incoming chat (JSON): ") || message.includes("@") || !message.includes("direction")) process.exit(9);
    ok();
    send({ type: "prompt_result", id: "prompt", status: "completed", agentInvoked: true, sessionSettled: true });
  } else if (type === "host_tool_result") {
    // A failed host tool answers with one fixed sentence carrying no path, which the client must
    // survive; its reason reaches the operator on stderr, so the stub only checks the run finishes.
    if (JSON.parse(line).isError)
      send({ type: "prompt_result", id: "prompt", status: "completed", agentInvoked: true, sessionSettled: true });
    else {
      if (!result.content[0].text.includes("docs/")) process.exit(2);
      send({
        type: "prompt_result",
        id: "prompt",
        status: mode === "fail" ? "error" : "completed",
        agentInvoked: true,
        sessionSettled: false,
      });
      send({ type: "session_settled" });
    }
  } else if (type === "get_last_assistant_text") ok({ text: answer ?? "Only the final response" });
  else if (type === "get_session_stats")
    ok({ sessionId: "never-send", sessionFile: "private", totalMessages: 8,
      userMessages: 3, assistantMessages: 4, toolCalls: 1,
      tokens: { total: 125, input: 50, output: 60, cacheRead: 10, cacheWrite: 5 } });
  else if (type === "compact") ok({ summary: "private" });
  else ok();
}
if (mode === "flush-failed") process.exit(1);

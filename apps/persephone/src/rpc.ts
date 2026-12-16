import { spawn } from "node:child_process";
import { dirname, isAbsolute, relative } from "node:path";
import type { Session } from "./sessions.ts";
import { latest, prefix } from "./rewind.ts";
import { frames, physical } from "./frames.ts";
import type { launch } from "./launch.ts";

export type Output = { type: "text"; text: string } | { type: "image"; mimeType: "image/png"; data: string };
export interface Tool {
  name: string;
  description: string;
  parameters: object;
  invoke(args: unknown, signal: AbortSignal): Promise<Output[]>;
}

export interface Steering {
  send?: (text: string) => Promise<boolean> | undefined;
}

function question(text: string, speaker?: string) {
  // OMP expands @file mentions before tool dispatch, even with --no-tools.
  return prefix + JSON.stringify({ question: 1, text, speaker }).replaceAll("@", "\\u0040");
}

export async function prompt(
  omp: string,
  plan: ReturnType<typeof launch>,
  text: string,
  tools: Tool[],
  signal: AbortSignal,
  command?: Session["command"],
  speaker?: string,
  steering?: Steering,
) {
  signal.throwIfAborted();
  const grouped = process.platform !== "win32";
  const child = spawn(omp, plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    windowsHide: true,
    detached: grouped,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lifetime = new AbortController();
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => {
      child.stdout.destroy();
      resolve(null);
    });
  });
  const interrupt = () => {
    lifetime.abort();
    child.stdin.destroy();
    child.stdout.destroy();
    if (!child.pid) return;
    try {
      if (grouped) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      /* Process already exited. */
    }
  };
  signal.addEventListener("abort", interrupt, { once: true });
  child.stdin.on("error", interrupt);
  function write(value: object) {
    const line = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(line) > physical) throw new Error("Outbound RPC limit exceeded");
    if (!lifetime.signal.aborted) child.stdin.write(line);
  }

  let calls = 0;
  const active = new Map<string, AbortController>();
  async function answer(id: string, name: unknown, input: unknown) {
    const op = new AbortController();
    active.set(id, op);
    const scope = AbortSignal.any([op.signal, lifetime.signal]);
    try {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error("Not granted");
      const content = await tool.invoke(input, scope);
      scope.throwIfAborted();
      write({ type: "host_tool_result", id, result: { content } });
    } catch (e) {
      // The model only ever sees one fixed sentence, so the reason has to reach the operator here or
      // a failed drawing, recall or reaction disappears entirely.
      if (!lifetime.signal.aborted)
        console.error(
          "Host tool failed: " + name + " " + (e instanceof Error ? e.message.slice(0, 200) : "unknown"),
        );
      if (!scope.aborted)
        write({
          type: "host_tool_result",
          id,
          isError: true,
          result: {
            content: [
              { type: "text", text: "Tool unavailable, invalid parameters or policy limit reached." },
            ],
          },
        });
    } finally {
      active.delete(id);
    }
  }

  let rewind: ReturnType<typeof latest>;
  let sessionDir: string | undefined;
  let model: { provider: string; modelId: string } | undefined;
  let result: string | undefined;
  let sideId: string | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  function finish(text: string) {
    // OMP can report a failed session write only on shutdown. Drain stdout until EOF.
    result = text;
    lifetime.abort();
    grace = setTimeout(interrupt, 10_000);
    child.stdin.end();
  }
  let phase = "ready";
  let steer: { id: string; done: (accepted: boolean) => void } | undefined;
  let sequence = 0;
  if (steering) steering.send = (input) => {
    if (lifetime.signal.aborted || phase !== "running" || steer || sequence >= 4) return;
    const id = "direction-" + ++sequence;
    const ack = Promise.withResolvers<boolean>();
    steer = { id, done: ack.resolve };
    write({ type: "steer", id, message: question(input, speaker) });
    return ack.promise;
  };
  const request = (type: string, fields: object = {}) => {
    phase = type;
    write({ type, id: type, ...fields });
  };
  try {
    for await (const event of frames(child.stdout)) {
      signal.throwIfAborted();
      if (result !== undefined) continue;
      switch (event.type) {
        case "ready":
          if (
            phase !== "ready" ||
            !Array.isArray(event.supportedProtocolVersions) ||
            !event.supportedProtocolVersions.includes(2) ||
            event.maxFrameBytes !== physical ||
            event.maxReassembledFrameBytes !== 64 * physical
          )
            throw new Error("Incompatible RPC handshake");
          request("negotiate_protocol", { protocolVersion: 2 });
          break;
        case "response": {
          if (steer && event.id === steer.id && event.command === "steer") {
            steer.done(event.success === true && phase === "running");
            steer = undefined;
            break;
          }
          if (event.id !== phase || event.command !== phase || event.success !== true)
            throw new Error("RPC command failed");
          const data = event.data as Record<string, unknown> | undefined;
          switch (phase) {
            case "negotiate_protocol":
              request("set_event_filter", { events: [] });
              break;
            case "set_event_filter":
              if (plan.workspace) request("get_state");
              else configure();
              break;
            case "get_state": {
              const file = data?.sessionFile;
              if (!plan.workspace || typeof file !== "string" || !isAbsolute(file))
                throw new Error("Workspace store unavailable");
              sessionDir = dirname(file);
              if (plan.workspace.explicitModel) {
                const m = data?.model as { provider?: string; id?: string } | undefined;
                if (!m || typeof m.provider !== "string" || typeof m.id !== "string")
                  throw new Error("Missing selected model");
                model = { provider: m.provider, modelId: m.id };
              }
              request("get_session_lease", { sessionIds: [plan.workspace.id] });
              break;
            }
            case "get_session_lease":
              if (!Array.isArray(data?.held) || !Array.isArray(data.unknown))
                throw new Error("Invalid session lease response");
              if (data.held.length || data.unknown.length) {
                finish("This session is busy or unavailable. Close it in OMP and try again.");
                break;
              }
              request("open_session", { sessionDir, sessionId: plan.workspace!.id, ...model });
              break;
            case "open_session":
              if (data?.cancelled !== false || !sessionDir || typeof data.sessionFile !== "string" ||
                  !isAbsolute(data.sessionFile) || relative(sessionDir, dirname(data.sessionFile)) ||
                  data.sessionId !== plan.workspace?.id) throw new Error("Unexpected workspace session");
              configure();
              break;
            case "set_thinking_level":
              dispatch();
              break;
            case "btw": {
              const record = data?.record as { id?: unknown } | undefined;
              if (typeof record?.id !== "string" || !record.id) throw new Error("Missing side question");
              sideId = record.id;
              phase = "side";
              break;
            }
            case "set_host_tools": {
              const names = data?.toolNames;
              if (
                !Array.isArray(names) ||
                names.length !== tools.length ||
                tools.some((t) => !names.includes(t.name))
              )
                throw new Error("Host tools not installed");
              sendPrompt();
              break;
            }
            case "prompt":
              if (data?.agentInvoked === false) throw new Error("Prompt was handled locally");
              phase = "running";
              break;
            case "get_entries":
              rewind = latest(data, speaker);
              if (!rewind) {
                finish("No matching turn to rewind in this conversation.");
                break;
              }
              request("navigate_tree", { entryId: rewind.id, summarize: false });
              break;
            case "navigate_tree":
              if (!rewind || data?.cancelled !== false || data.aborted) {
                finish("Conversation not changed.");
                break;
              }
              // Navigation moves the in-memory leaf. A label journals the new path before exit.
              request("set_label", { entryId: rewind.id, label: command === "undo" ? "Undone" : "Retried" });
              break;
            case "set_label":
              if (command !== "retry" || !rewind) {
                finish("Rewound the conversation. External actions are unchanged.");
                break;
              }
              text = rewind.text;
              sendPrompt();
              break;
            case "compact":
              finish("Conversation compressed.");
              break;
            case "get_session_stats": {
              const tokens = data?.tokens as Record<string, unknown> | undefined;
              const count = (value: unknown) => {
                if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
                  throw new Error("Invalid usage");
                return value;
              };
              const lines = [count(data?.totalMessages) + " messages · " + count(tokens?.total) + " tokens"];
              if (command === "insights") lines.push(
                count(data?.userMessages) + " user · " + count(data?.assistantMessages) + " assistant · " +
                  count(data?.toolCalls) + " tool calls",
                count(tokens?.input) + " input · " + count(tokens?.output) + " output",
                count(tokens?.cacheRead) + " cache read · " + count(tokens?.cacheWrite) + " cache write",
              );
              finish(lines.join("\n"));
              break;
            }
            case "get_last_assistant_text":
              if (typeof data?.text !== "string" || !data.text.trim() || data.text.length > 64000)
                throw new Error("Missing or excessive response");
              finish(data.text);
              break;
          }
          break;
        }
        case "btw_record": {
          const record = event.record as { id?: unknown; status?: unknown; answer?: unknown } | undefined;
          if (phase !== "side" || record?.id !== sideId || !record || record.status === "running") break;
          if (record.status !== "complete" || typeof record.answer !== "string" ||
              !record.answer.trim() || record.answer.length > 64000) throw new Error("Side question failed");
          finish(record.answer);
          break;
        }
        case "host_tool_call":
          if (
            !["running", "settling", "prompt"].includes(phase) ||
            typeof event.id !== "string" ||
            event.id.length > 256 ||
            active.has(event.id) ||
            ++calls > 64 ||
            active.size >= 8
          )
            throw new Error("Unexpected RPC tool request");
          void answer(event.id, event.toolName, event.arguments).catch(interrupt);
          break;
        case "host_tool_cancel":
          if (typeof event.targetId === "string") active.get(event.targetId)?.abort();
          break;
        case "prompt_result":
          if (
            event.id !== "prompt" ||
            phase !== "running" ||
            event.status !== "completed" ||
            event.agentInvoked !== true
          )
            throw new Error("Prompt failed");
          if (event.sessionSettled === true) request("get_last_assistant_text");
          else phase = "settling";
          break;
        case "session_settled":
          if (phase === "settling") request("get_last_assistant_text");
          break;
        case "extension_ui_request":
          throw new Error("Interactive confirmation unavailable");
      }
    }
    if (result === undefined) throw new Error("OMP disconnected");
    const code = await closed;
    signal.throwIfAborted();
    if (code !== 0) throw new Error("OMP could not settle the session");
    return result;
  } finally {
    if (steering) delete steering.send;
    steer?.done(false);
    clearTimeout(grace);
    signal.removeEventListener("abort", interrupt);
    if (result === undefined || child.exitCode === null) interrupt();
    await closed;
  }

  function configure() {
    if (plan.effort && (!command || command === "retry" || command === "btw"))
      request("set_thinking_level", { level: plan.effort });
    else dispatch();
  }

  function dispatch() {
    if (command === "insights") return request("get_session_stats");
    if (command === "btw") request("btw", { question: question(text, speaker), inject: false });
    else if (command) request(command === "undo" || command === "retry" ? "get_entries" : command);
    else if (tools.length) request("set_host_tools", {
      tools: tools.map(({ name, description, parameters }) => ({
        name, label: name, description, parameters, loadMode: "essential",
      })),
    });
    else sendPrompt();
  }

  function sendPrompt() {
    request("prompt", { message: question(text, speaker) });
  }
}

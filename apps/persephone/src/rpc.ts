import { spawn } from "node:child_process";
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

export async function prompt(
  omp: string,
  plan: ReturnType<typeof launch>,
  text: string,
  tools: Tool[],
  signal: AbortSignal,
  command?: Session["command"],
  speaker?: string,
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
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.once("error", () => {
      child.stdout.destroy();
      resolve();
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
    } catch {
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
  let phase = "ready";
  const request = (type: string, fields: object = {}) => {
    phase = type;
    write({ type, id: type, ...fields });
  };
  try {
    for await (const event of frames(child.stdout)) {
      signal.throwIfAborted();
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
          if (event.id !== phase || event.command !== phase || event.success !== true)
            throw new Error("RPC command failed");
          const data = event.data as Record<string, unknown> | undefined;
          switch (phase) {
            case "negotiate_protocol":
              request("set_event_filter", { events: [] });
              break;
            case "set_event_filter":
              if (command) {
                request(command === "undo" || command === "retry" ? "get_entries" : command);
                break;
              }
              if (tools.length) {
                request("set_host_tools", {
                  tools: tools.map(({ name, description, parameters }) => ({
                    name,
                    label: name,
                    description,
                    parameters,
                    loadMode: "essential",
                  })),
                });
                break;
              }
              sendPrompt();
              break;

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
              if (!rewind) return "No matching turn to rewind in this conversation.";
              request("navigate_tree", { entryId: rewind.id, summarize: false });
              break;
            case "navigate_tree":
              if (!rewind || data?.cancelled !== false || data.aborted) return "Conversation not changed.";
              // Navigation moves the in-memory leaf. A label journals the new path before exit.
              request("set_label", { entryId: rewind.id, label: command === "undo" ? "Undone" : "Retried" });
              break;
            case "set_label":
              if (command !== "retry" || !rewind)
                return "Rewound the conversation. External actions are unchanged.";
              text = rewind.text;
              sendPrompt();
              break;
            case "compact":
              return "Conversation compressed.";
            case "get_session_stats": {
              const total = (data?.tokens as { total?: unknown } | undefined)?.total;
              if (!Number.isSafeInteger(total) || !Number.isSafeInteger(data?.totalMessages))
                throw new Error("Invalid usage");
              return String(data!.totalMessages) + " messages · " + String(total) + " tokens";
            }
            case "get_last_assistant_text":
              if (typeof data?.text !== "string" || !data.text.trim() || data.text.length > 64000)
                throw new Error("Missing or excessive response");
              return data.text;
          }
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
    throw new Error("OMP disconnected");
  } finally {
    signal.removeEventListener("abort", interrupt);
    interrupt();
    await closed;
  }

  function sendPrompt() {
    // OMP expands @file mentions before tool dispatch, even with --no-tools.
    const payload = JSON.stringify({ question: 1, text, speaker }).replaceAll("@", "\\u0040");
    request("prompt", { message: prefix + payload });
  }
}

/**
 * The Unserve tools as a transport-agnostic JSON-RPC handler.
 *
 * The wish server hosts this over a unix socket inside its own process — same queue, same
 * advisor, same ledger, same single writer the spine demands — and `server.ts` relays stdio to
 * that socket. So a model's `wish` call executes exactly where a Discord button press would,
 * and the MCP process stays what it always claimed to be: a pointer at the running server,
 * with no store of its own to drift.
 */
import { dirname } from "node:path";
import type { Advisor } from "../../shared/advisor.ts";
import { type WishStore } from "../../shared/queue.ts";
import { type Settings } from "../config.ts";
import { mcpIdentity, unserve, type ToolResult } from "./core.ts";

const opt = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

export function unserveHost(
  c: Settings,
  dir: string,
  q: WishStore,
  advisor: Pick<Advisor, "review" | "gate" | "enhance" | "close">,
  signal: AbortSignal,
  yamlPath: string,
) {
  const tools = unserve(c, dir, q, advisor, signal, mcpIdentity(dirname(yamlPath)), yamlPath);

  const defs = [
    {
      name: "wish",
      description:
        "Type `/wish <words>` yourself — the same wish a Discord user sends, matched the same way " +
        "and queued with the same priority behind everyone else. `text` is the whole wish wording " +
        "(an optional leading \"/wish\" is stripped). For an img2img wish pass `image` (a local file " +
        "path) or `tag` (the 16-hex @id of one of your own finished wishes); while a typed question " +
        "is the open one, calling wish with the answer as its words answers it. The result presents " +
        "the next options exactly where the bot's buttons would; answer them with wish_step.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "The wish wording, of any length up to 24,000 characters." },
          image: { type: "string", description: "Local path to a PNG/JPEG/WebP to wish with (img2img workflows)." },
          tag: { type: "string", description: "The @id of one of your own rendered wishes, instead of a file." },
        },
        required: ["text"],
      },
    },
    {
      name: "wish_step",
      description:
        "Press the next button: pass back one option exactly as the last result presented it " +
        "(keep, use, rewrite:<words>, pick:<step>:<index>, seed:<step>:<value>, default:<step>, " +
        "roll:<step>, fill:<step>:<answer>, done, or cancel at any step). `code` is the wish code " +
        "from the last result; omit it to act on your open wish.",
      inputSchema: {
        type: "object",
        properties: {
          choose: { type: "string", description: "One option, verbatim, from the options listed in the last result." },
          code: { type: "string", description: "The wish code (`id.rev`) from the last result." },
        },
        required: ["choose"],
      },
    },
    {
      name: "read_tutorial",
      description:
        "The instruction set, read live from the wish file: every workflow name with the plain-language " +
        "definitions that route a wish to it, in the operator's own words. Call it whenever you want " +
        "to know what you may wish for; it can never drift from the file.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "wish_status",
      description:
        "Where your wish stands: queue position, render state, your usage windows, the `@id` tag, and " +
        "the shelf path where a finished picture landed — nothing is ever posted to a channel, the " +
        "shelf is the delivery. Pass the wish code to follow a finished wish after it leaves the queue.",
      inputSchema: {
        type: "object",
        properties: { code: { type: "string", description: "A wish code (`id`) from an earlier result." } },
      },
    },
  ];

  // One call at a time: the Jev looks inside are awaited before the next line is answered.
  async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "wish":
        return await tools.wish(String(args.text ?? ""), opt(args.image), opt(args.tag));
      case "wish_step":
        return await tools.step(String(args.choose ?? ""), opt(args.code));
      case "read_tutorial":
        return { text: tools.tutorial() };
      case "wish_status":
        return await tools.status(opt(args.code));
      default:
        return { text: "Unknown tool: " + name, isError: true };
    }
  }

  /** One JSON-RPC message in, the answer out; null for a message that needs none. */
  async function handle(msg: {
    id?: number | string | null;
    method?: string;
    params?: Record<string, unknown>;
  }): Promise<object | null> {
    const { id, method, params } = msg;
    if (id === undefined || method === undefined) return null; // notifications need no answer
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: { name: "Unserve MCP", version: "1.0.0" },
          },
        };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: defs } };
      case "tools/call": {
        const result = await call(String(params?.name ?? ""), (params?.arguments ?? {}) as Record<string, unknown>);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: result.text }], ...(result.isError ? { isError: true } : {}) },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } };
    }
  }

  return { defs, handle };
}

export const PROTOCOL = "2025-06-18";

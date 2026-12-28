#!/usr/bin/env bun
/**
 * Unserve MCP — a stdio MCP front end for a Persephone wish server that is already running.
 *
 * Nothing here reimplements the wish flow. The queue, the step order, the Jev router, the shelf
 * and the render are the running server's (`../mcp/core.ts` presses the very functions the Discord
 * buttons press); this file only points them at a config file, speaks JSON-RPC over stdio, and
 * keeps every state on the server's side under the synthetic `mcp:<id>` wisher.
 */
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Advisor, readAdapter } from "../../shared/advisor.ts";
import { root } from "../../shared/discord.ts";
import { Notice, Queue } from "../../shared/queue.ts";
import { type Settings } from "../config.ts";
import { discardUpload, initShelf } from "../shelf.ts";
import { mcpIdentity, openWishFile, unserve, type ToolResult } from "./core.ts";

const PROTOCOL = "2025-06-18";

// argv[2] is the wish YAML — the pointer and the pointed-at are the same thing. With none given,
// the repo's own example answers so the server runs out of the box.
const yamlPath = resolve(process.argv[2] ?? import.meta.dir + "/../../../../docs/yamls/wish-example.yaml");
const directory = dirname(yamlPath);
const cfg: Settings = openWishFile(yamlPath);
// The same local contract `start()` applies: file-relative paths resolve from the YAML directory.
const c = { ...cfg, comfy_dir: resolve(directory, cfg.comfy_dir) };
const dir = root(directory, cfg.state_dir, "persephone-wish-shelf");
initShelf(dir);
const q = new Queue(dir); // WAL beside the live server's own — writes are waited out, not fought
q.onDiscard = (body) => discardUpload(dir, body.input);
// Deliberately no `q.abandon()` here: the open wishes this server is mid-answering are not ours to
// clear, and a front end that swept them would strand real people's presses.
const advisor = new Advisor(readAdapter(c.advisor, directory, c.token_env), join(dir, "mcp"));
const stop = new AbortController();
const tools = unserve(c, dir, q, advisor, stop.signal, mcpIdentity(yamlPath), yamlPath);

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
      "Press the next button: pass back one option exactly as the last result presented it "
      + "(keep, use, rewrite:<words>, pick:<step>:<index>, seed:<step>:<value>, default:<step>, "
      + "roll:<step>, fill:<step>:<answer>, done, or cancel at any step). `code` is the wish code "
      + "from the last result; omit it to act on your open wish.",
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

// One call at a time: the Jev looks inside are awaited before the next line off stdin is answered.
async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  switch (name) {
    case "wish":
      return await tools.wish(String(args.text ?? ""), opt(args.image), opt(args.tag));
    case "wish_step":
      return await tools.step(String(args.choose ?? ""), opt(args.code));
    case "read_tutorial":
      return { text: tools.tutorial() };
    case "wish_status":
      return tools.status(opt(args.code));
    default:
      return { text: "Unknown tool: " + name, isError: true };
  }
}
const opt = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

const send = (m: object) => process.stdout.write(JSON.stringify(m) + "\n");

async function main() {
  const lines = createInterface({ input: process.stdin, terminal: false });
  for await (const line of lines) {
    let msg: { id?: number | string | null; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      continue;
    }
    const { id, method, params } = msg;
    if (id === undefined || method === undefined) continue; // notifications need no answer
    try {
      switch (method) {
        case "initialize":
          send({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL,
              capabilities: { tools: {} },
              serverInfo: { name: "Unserve MCP", version: "1.0.0" },
            },
          });
          break;
        case "tools/list":
          send({ jsonrpc: "2.0", id, result: { tools: defs } });
          break;
        case "tools/call": {
          const result = await call(String(params?.name ?? ""), (params?.arguments ?? {}) as Record<string, unknown>);
          send({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: result.text }], ...(result.isError ? { isError: true } : {}) },
          });
          break;
        }
        case "ping":
          send({ jsonrpc: "2.0", id, result: {} });
          break;
        default:
          send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
      }
    } catch (e) {
      // A Notice is a sentence written for the wisher; anything else is a fault, and faults get logged.
      if (!(e instanceof Notice)) console.error("unserve:", e);
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: e instanceof Notice ? e.message : "Could not complete that call." }], isError: true },
      });
    }
  }
  stop.abort();
  advisor.close();
  q.close();
}

for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
main().catch((e) => {
  console.error("Unserve MCP stopped:", e);
  process.exit(1);
});

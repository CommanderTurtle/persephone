#!/usr/bin/env bun
/**
 * Unserve MCP — a stdio MCP front end for a Persephone wish server that is already running.
 *
 * Nothing here reimplements the wish flow, and nothing here opens the ledger: the running wish
 * server hosts the tools themselves (`mcp/host.ts`, in its own process, over a unix socket beside
 * the shelf), and this file relays one JSON line per stdio line to that socket. The wish, the
 * steps, the Jev router, the queue and the render all live server-side under the synthetic
 * `mcp:<id>` wisher; the pointer this process holds is the wish YAML, whose directory names both
 * the shelf and the socket, exactly like the server's own launcher.
 */
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { root } from "../../shared/discord.ts";
import { openWishFile } from "./core.ts";

// argv[2] is the wish YAML — the pointer and the pointed-at are the same thing. With none given,
// the repo's own example answers so the server runs out of the box.
const yamlPath = resolve(process.argv[2] ?? import.meta.dir + "/../../../../docs/yamls/wish-example.yaml");
const directory = dirname(yamlPath);
const cfg = openWishFile(yamlPath);
const socket = join(root(directory, cfg.state_dir, "persephone-wish-shelf"), "unserve.sock");

const lines = createInterface({ input: process.stdin, terminal: false });
for await (const line of lines) {
  if (!line.trim()) continue;
  let id: number | string | null | undefined;
  try {
    id = (JSON.parse(line) as { id?: number | string | null }).id;
  } catch {
    continue;
  }
  try {
    const answer = await fetch("http://unserve/", { method: "POST", body: line, unix: socket });
    const text = await answer.text();
    if (text) process.stdout.write(text + "\n"); // a notification earns silence, like any other
  } catch {
    if (id !== undefined && id !== null)
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: "The wish server is not answering on " + socket + ". Start it: persephone --config <wish.yaml> serve",
          },
        }) + "\n",
      );
  }
}

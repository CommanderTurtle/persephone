import { test, expect } from "bun:test";
import type { Client } from "discord.js";
import { publish } from "./discord.ts";
import type { Ticket } from "./queue.ts";

// A wish addressed to the synthetic `mcp:` front end is queued, rendered, tagged and counted like
// any channel wish — it is simply nobody's post. The fake client below would record every fetch.
test("publish skips synthetic mcp: channels and still gates real ones", async () => {
  const calls: string[] = [];
  const client = {
    channels: {
      fetch: async (id: string) => {
        calls.push(id);
        return null; // even the failure path proves whether a fetch was attempted
      },
    },
  } as unknown as Client;
  const t = { channel: "mcp:ab12cd34ef56", guild: "7", user: "mcp:ab12cd34ef56", id: "f0f0f0f0f0f0f0f0", rev: 1 } as unknown as Ticket;
  expect(await publish(client, t, ["40"], { content: "done" })).toBeUndefined();
  expect(calls).toEqual([]);
  // A real channel still walks the original door: fetch, verify, then send — the null fake fails
  // the verify, which is proof enough that the fetch was attempted.
  expect(publish(client, { ...t, channel: "40" }, ["40"], { content: "done" })).rejects.toThrow("Original destination unavailable");
  expect(calls).toEqual(["40"]);
});

import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Advisor, readAdapter } from "./advisor.ts";
import type { Requester } from "../../persephone/src/platforms/private.ts";

test("same public persona with no tools, two gates, optional routing and a private nudge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "request-"));
  // The connector is written here rather than read from a shipped example: an example demonstrates
  // every field a profile can carry, and this test only needs one that admits the request below.
  writeFileSync(
    join(dir, "connector.yaml"),
    `profiles:
  - id: connector
    kind: discord-public
    discord: { tokenEnv: CONNECTOR_DISCORD_TOKEN, guilds: ["1000000000000000001"] }
    rooms: ["1000000000000000002"]
    # The profile carries a server on purpose: a rewrite must not inherit it. The plain route in
    # launch is what keeps --no-tools true for a connector that could otherwise browse the web.
    mcp: { only: [localflame] }
    persona: >-
      You are the public OMP helper. {{tone}}
    gate:
      url: http://127.0.0.1:8000
      model: example-latest
      instructions: Decide whether the request is safe to answer in a public server.
      categories:
        entries:
          - { id: research, criteria: A request to look something up. }
          - { id: normal, criteria: An ordinary interaction. }
        success: [research, normal]
`,
    { mode: 0o600 },
  );
  const source = readAdapter({ config: "connector.yaml", profile: "connector" }, dir, "NEW_BOT_TOKEN");
  const profile = source.profile;
  // Suggestions never enter the profile's recall, whatever the file asked for.
  expect(profile.memoryDays).toBe(0);
  expect(profile.cards).toBe(false);
  profile.gate!.categories = {
    entries: [
      { id: "yes", criteria: "welcome" },
      { id: "no", criteria: "no", instruction: "nudge it" },
    ],
    success: ["yes"],
  };
  let decision = "yes",
    route = "edit",
    calls = 0,
    expected = "Polish this prompt.";
  const requests: string[] = [];
  const launches: string[][] = [];
  const fake: Requester = async (_, init) => {
    const asked = JSON.parse(String(init.body));
    requests.push(asked.questions.workflow ? "route" : "gate");
    return Response.json({
      answers: { tone: { choice: "brief" }, category: { choice: decision }, workflow: { choice: route } },
    });
  };
  const agent = new Advisor(
    source,
    dir,
    async (bin, plan, text, tools) => {
      calls++;
      launches.push(plan.args);
      expect(bin).toBe("omp");
      expect(tools).toHaveLength(0);
      // The advisor's copy of the profile carries no MCP server, no computer and no media fixtures,
      // so every turn it launches is the plain route even though the operator's own profile could
      // browse the web: a rewrite and a decline nudge read the wording in front of them.
      expect(plan.args).toContain("--no-tools");
      expect(plan.args).not.toContain("--only-mcp");
      // …and every turn belongs to a conversation, keyed per person and room, never a one-shot
      // process that has never seen what this person asked a minute ago.
      expect(plan.args).toContain("--session-dir");
      expect(plan.args).toContain("--session-id");
      expect(plan.args.join(" ")).toContain("You are the public OMP helper.");
      expect(plan.args.join(" ")).toContain(decision === "yes" ? expected : "nudge it");
      return "Better " + text;
    },
    fake,
  );
  try {
    // IDs the shipped public example admits: its second room, its one allowlisted sender.
    const msg = {
      id: "1",
      sender: "1000000000000000011",
      guild: "1000000000000000001",
      room: "1000000000000000002",
      addressed: true,
      direct: false,
      text: "flowers",
    };
    const signal = new AbortController().signal;
    const suggest = "Polish this prompt.";
    const routes = { options: { edit: { criteria: "edit" }, new: { criteria: "new" } } };
    await expect(agent.review({ ...msg, room: "other" }, suggest, signal)).rejects.toThrow();
    expect(await agent.review(msg, suggest, signal)).toEqual({ suggestion: "Better flowers" });
    expect(await agent.review(msg, suggest, signal, routes)).toEqual({ category: "edit" });
    expect(await agent.review(msg, suggest, signal, { options: { edit: routes.options.edit } })).toEqual({
      category: "edit",
    });
    expect(requests).toEqual(["gate", "gate", "route", "gate"]);
    route = "invented";
    await expect(agent.review(msg, suggest, signal, routes)).rejects.toThrow("No matching");
    decision = "no";
    await expect(agent.review(msg, suggest, signal, routes)).rejects.toThrow("declined");
    decision = "unknown";
    await expect(agent.review(msg, suggest, signal, routes)).rejects.toThrow("declined");
    expect(calls).toBe(2);
    expect(requests.at(-1)).toBe("gate");
    // `enhance` is the caller's already-gated wording on the same plain route: one OMP turn, the
    // operator's instruction as the session's instructions, and no second look at the gate.
    decision = "yes";
    expected = "Expand the wish below.";
    const looks = requests.length;
    expect(await agent.enhance(msg, expected, signal)).toBe("Better flowers");
    expect(requests).toHaveLength(looks);
    // One conversation per person, whichever turn runs in it — a rewrite and a nudge alike.
    const key = (args: string[]) => args[args.indexOf("--session-id") + 1];
    const ids = launches.map(key);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    // Another thread is another conversation, and rewording the instruction does not start one.
    expect(await agent.enhance({ ...msg, thread: "1000000000000000009" }, expected, signal)).toBe(
      "Better flowers",
    );
    expect(key(launches.at(-1)!)).not.toBe(ids[0]);
    expect(calls).toBe(4);
  } finally {
    agent.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-JEV discord-public profile runs without a gate, returns empty category for routing, and still enhances", async () => {
  const dir = mkdtempSync(join(tmpdir(), "request-nogate-"));
  writeFileSync(
    join(dir, "nogate.yaml"),
    `profiles:
  - id: open
    kind: discord-public
    discord: { tokenEnv: CONNECTOR_DISCORD_TOKEN, guilds: ["1000000000000000001"] }
    rooms: ["1000000000000000002"]
    persona: >-
      You are the public helper.
`,
    { mode: 0o600 },
  );
  const source = readAdapter({ config: "nogate.yaml", profile: "open" }, dir, "NEW_BOT_TOKEN");
  let calls = 0;
  const agent = new Advisor(source, dir, async (_bin, plan, text) => {
    calls++;
    expect(plan.args).toContain("--no-tools");
    return "Enhanced " + text;
  });
  try {
    const msg = {
      id: "1",
      sender: "1000000000000000011",
      guild: "1000000000000000001",
      room: "1000000000000000002",
      addressed: true,
      direct: false,
      text: "sunset",
    };
    const signal = new AbortController().signal;
    await expect(agent.gate({ ...msg, room: "other" }, signal)).rejects.toThrow();
    await expect(agent.gate(msg, signal)).resolves.toBeUndefined();
    const routes = { options: { create: { criteria: "make" }, upscale: { criteria: "bigger" } } };
    expect(await agent.review(msg, undefined, signal, routes)).toEqual({});
    expect(await agent.review(msg, "Polish this prompt.", signal)).toEqual({ suggestion: "Enhanced sunset" });
    expect(calls).toBe(1);
  } finally {
    agent.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

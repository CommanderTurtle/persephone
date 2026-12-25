import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Interaction } from "discord.js";
import { config, type Public } from "../src/config.ts";
import { configureTelemetry, type TelemetrySnapshot } from "../src/telemetry.ts";
import {
  createPublicCommandsRuntime,
  parseModelsYaml,
  resolvedCommandNames,
} from "../src/platforms/public-commands.ts";

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.PERSEPHONE_TELEMETRY_DIR;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProfile(overrides: Record<string, unknown> = {}): Public {
  return config.parse({
    profiles: [
      {
        id: "demo",
        kind: "discord-public",
        discord: { tokenEnv: "T", guilds: ["100"], messageContent: true },
        rooms: ["200"],
        model: "local/TestModel",
        ...overrides,
      },
    ],
  }).profiles[0] as Public;
}

function fakeSlashInteraction(
  commandName: string,
  opts: { guildId?: string; channelId?: string; strings?: Record<string, string> } = {},
) {
  const replies: Array<{ kind: string; content: string; flags?: unknown }> = [];
  const interaction = {
    id: "i1",
    commandName,
    guildId: opts.guildId ?? "100",
    channelId: opts.channelId ?? "200",
    user: { id: "u1", username: "alice", displayName: "Alice", bot: false },
    channel: { isThread: () => false },
    options: {
      getString: (name: string) => opts.strings?.[name] ?? null,
      getInteger: () => null,
    },
    isChatInputCommand: () => true,
    reply: async (payload: { content: string; flags?: unknown }) => {
      replies.push({ kind: "reply", ...payload });
    },
    deferReply: async () => {
      replies.push({ kind: "defer", content: "" });
    },
    editReply: async (payload: { content: string }) => {
      replies.push({ kind: "edit", content: payload.content });
    },
    followUp: async (payload: { content: string }) => {
      replies.push({ kind: "followup", content: payload.content });
    },
  };
  return { interaction: interaction as unknown as Interaction, replies };
}

describe("generic public slash commands", () => {
  test("registers only opted-in commands with YAML aliases and rejects duplicates", () => {
    const profile = makeProfile({
      slashCommands: {
        displayName: "Helper",
        commands: {
          help: "commands",
          status: true,
          ask: "chat",
          search: false,
        },
      },
    });
    expect(resolvedCommandNames(profile.slashCommands!)).toEqual(["commands", "status", "chat"]);
    const runtime = createPublicCommandsRuntime(profile);
    expect(runtime.commands.map((c) => c.name)).toEqual(["commands", "status", "chat"]);

    expect(() =>
      makeProfile({
        slashCommands: {
          commands: { help: "info", status: "info" },
        },
      }),
    ).toThrow("Duplicate slash command name /info");
  });

  test("executes /commands, /status with custom services, channel guard, and telemetry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pubcmd-tel-"));
    tempDirs.push(dir);
    configureTelemetry({ id: "demo", kind: "discord-public", model: "local/TestModel" }, dir);

    const profile = makeProfile({
      slashCommands: {
        displayName: "Helper",
        searxngUrl: "http://127.0.0.1:8080",
        services: { indexer: "http://127.0.0.1:9000/health" },
        commands: { help: "commands", status: true, search: true },
      },
    });
    const seenUrls: string[] = [];
    const runtime = createPublicCommandsRuntime(profile, {
      fetch: (async (input: string | URL | Request) => {
        seenUrls.push(String(input));
        return new Response(JSON.stringify({ results: [{ title: "Doc", url: "https://example.com", snippet: "ok" }] }), {
          status: 200,
        });
      }) as unknown as typeof globalThis.fetch,
      loadModels: () =>
        parseModelsYaml(
          [
            "providers:",
            "  local:",
            "    baseUrl: http://127.0.0.1:8081/v1",
            "    models:",
            "      - id: TestModel",
            "        name: Test Model",
          ].join("\n"),
        ),
    });

    const helpCall = fakeSlashInteraction("commands");
    await runtime.handle(helpCall.interaction, async () => true, new AbortController().signal);
    const helpText = helpCall.replies.find((r) => r.kind === "edit")?.content ?? "";
    expect(helpText).toContain("**Helper Slash Commands**");
    expect(helpText).toContain("/commands");
    expect(helpText).toContain("/status");
    expect(helpText).toContain("/search");

    const statusCall = fakeSlashInteraction("status");
    await runtime.handle(statusCall.interaction, async () => true, new AbortController().signal);
    const statusText = statusCall.replies.find((r) => r.kind === "edit")?.content ?? "";
    expect(statusText).toContain("**LLM**: online");
    expect(statusText).toContain("**searxng**: online");
    expect(statusText).toContain("**indexer**: online");
    expect(seenUrls).toContain("http://127.0.0.1:9000/health");

    const searchCall = fakeSlashInteraction("search", { strings: { query: "persephone" } });
    await runtime.handle(searchCall.interaction, async () => true, new AbortController().signal);
    expect(searchCall.replies.find((r) => r.kind === "edit")?.content).toContain("Doc");

    const blockedCall = fakeSlashInteraction("commands", { channelId: "999" });
    await runtime.handle(blockedCall.interaction, async () => true, new AbortController().signal);
    expect(blockedCall.replies[0]?.content).toBe("Helper is not enabled in this channel.");

    const snap = JSON.parse(readFileSync(join(dir, "status.json"), "utf-8")) as TelemetrySnapshot;
    expect(snap.totals.received).toBe(4);
    expect(snap.totals.completed).toBe(3);
    expect(snap.totals.declined).toBe(1);
  });

  test("omitted slashCommands registers nothing", () => {
    const profile = makeProfile();
    expect(createPublicCommandsRuntime(profile).commands).toEqual([]);
  });
});

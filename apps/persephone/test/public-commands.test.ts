import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Interaction } from "discord.js";
import { config, type Public } from "../src/config.ts";
import { configureTelemetry, type TelemetrySnapshot } from "../src/telemetry.ts";
import {
  createPublicCommandsRuntime,
  formatPromptReviewMessage,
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

function fakeSlashInteraction(commandName: string, opts: { guildId?: string; channelId?: string; strings?: Record<string, string> } = {}) {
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
      getBoolean: () => null,
      getInteger: () => null,
      getAttachment: () => null,
    },
    isAutocomplete: () => false,
    isButton: () => false,
    isModalSubmit: () => false,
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

describe("public slash commands config and aliases", () => {
  test("registers only opted-in commands with YAML aliases and rejects duplicates", () => {
    const profile = makeProfile({
      slashCommands: {
        displayName: "Atelier",
        commands: {
          help: "commands",
          imagine: "wish",
          status: true,
          loras: false,
        },
      },
    });
    expect(resolvedCommandNames(profile.slashCommands!)).toEqual(["commands", "status", "wish"]);
    const runtime = createPublicCommandsRuntime(profile);
    expect(runtime.commands.map((c) => c.name)).toEqual(["commands", "status", "wish"]);

    expect(() =>
      makeProfile({
        slashCommands: {
          commands: {
            imagine: "wish",
            upscale: "wish",
          },
        },
      }),
    ).toThrow("Duplicate slash command name /wish");
  });

  test("omitted slashCommands registers nothing", () => {
    const profile = makeProfile();
    const runtime = createPublicCommandsRuntime(profile);
    expect(runtime.commands).toEqual([]);
  });
});

describe("public slash command execution", () => {
  test("executes aliased /commands help, enforces channel guard, and records telemetry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pubcmd-tel-"));
    tempDirs.push(dir);
    configureTelemetry({ id: "demo", kind: "discord-public", model: "local/TestModel" }, dir);

    const profile = makeProfile({
      slashCommands: {
        displayName: "Atelier",
        commands: { help: "commands", imagine: "wish", workflow: "graph" },
      },
    });
    const runtime = createPublicCommandsRuntime(profile, {
      fetch: (async () => new Response("{}", { status: 200 })) as unknown as typeof globalThis.fetch,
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

    expect(parseModelsYaml("providers:\n  local:\n    baseUrl: http://127.0.0.1:8081/v1\n    apiKey: MY_KEY\n    models:\n      - id: TestModel\n")).toMatchObject([
      { provider: "local", modelId: "TestModel", apiKeyEnvName: "MY_KEY" },
    ]);
    const helpCall = fakeSlashInteraction("commands");
    await runtime.handle(helpCall.interaction, async () => true, new AbortController().signal);
    const helpText = helpCall.replies.find((r) => r.kind === "edit")?.content ?? "";
    expect(helpText).toContain("**Atelier Slash Commands**");
    expect(helpText).toContain("/commands");
    expect(helpText).toContain("/wish");
    expect(helpText).toContain("/graph");
    expect(helpText).not.toContain("/loras");

    const blockedCall = fakeSlashInteraction("commands", { channelId: "999" });
    await runtime.handle(blockedCall.interaction, async () => true, new AbortController().signal);
    expect(blockedCall.replies[0]?.content).toBe("Atelier is not enabled in this channel.");

    const snap = JSON.parse(readFileSync(join(dir, "status.json"), "utf-8")) as TelemetrySnapshot;
    expect(snap.totals.received).toBe(2);
    expect(snap.totals.completed).toBe(1);
    expect(snap.totals.declined).toBe(1);
    expect(snap.recent.some((r) => r.label === "/commands" && r.status === "completed")).toBe(true);
  });

  test("formats prompt review message using resolved command aliases", () => {
    const text = formatPromptReviewMessage(
      {
        id: "r1",
        userId: "u1",
        guildId: "100",
        roomId: "200",
        originalPrompt: "a cabin",
        enhancedPrompt: "a sunlit timber cabin",
        target: { kind: "wish", channelId: "200", values: {} },
        createdAt: 1,
        expiresAt: 2,
        status: "pending",
      },
      undefined,
      { imagine: "wish" },
    );
    expect(text).toContain("`/wish` (wish pipeline)");
  });
});

import { test, expect } from "bun:test";
import {
  ApplicationCommandType,
  MessageFlags,
  type ChatInputCommandInteraction,
  type Client,
} from "discord.js";
import { invokeCommand, syncCommands } from "../src/platforms/discord-commands.ts";
import { discordSettings } from "../src/platforms/discord-settings.ts";
const signal = new AbortController().signal;
test("safe startup sync patches owned commands only; bulk refuses unrelated registrations and off never fetches", async () => {
  const writes: string[] = [];
  const manager = {
    async fetch() {
      writes.push("fetch");
      return ["status", "help", "new"].map((name) => ({
        type: ApplicationCommandType.ChatInput,
        name,
        description: name === "status" ? "Unrelated" : "Persephone: previous",
        equals: () => name === "new",
        async edit() {
          writes.push("edit " + name);
        },
      }));
    },
    async create(cmd: { name: string }) {
      writes.push("create " + cmd.name);
    },
    async set() {
      writes.push("bulk");
    },
  };
  const client = { application: { commands: manager } } as unknown as Client<true>;
  await syncCommands(client, "off", signal);
  expect(writes).toEqual([]);
  await syncCommands(client, "safe", signal);
  expect(writes).toContain("edit help");
  expect(writes).toContain("create model");
  expect(writes).not.toContain("edit status");
  expect(writes).not.toContain("edit new");
  await expect(syncCommands(client, "bulk", signal)).rejects.toThrow("shared");
  expect(writes).not.toContain("bulk");
});
test("a slash interaction targets the parent policy and the current thread, with private delivery", async () => {
  const options = discordSettings({ allowed_roles: ["456"] }, {});
  const sent: unknown[] = [];
  const input = {
    token: "FAKE_TOKEN_NOT_FOR_THE_AGENT",
    id: "1",
    user: { id: "23" },
    commandName: "model",
    command: { description: "Persephone: Model" },
    channelId: "24",
    guildId: "66",
    channel: { isThread: () => true, parentId: "25" },
    member: { roles: ["456"] },
    options: { getString: () => "provider:name" },
    async deferReply(body: unknown) {
      sent.push(body);
    },
    async editReply(body: unknown) {
      sent.push(body);
    },
  } as unknown as ChatInputCommandInteraction;
  const role = async () => false;
  let received = false;
  await invokeCommand(
    input,
    options,
    true,
    async (m) => {
      received = true;
      expect(m).toMatchObject({
        id: "1",
        room: "25",
        thread: "24",
        text: "/model provider:name",
        roleGranted: true,
      });
      expect(JSON.stringify(m)).not.toContain("FAKE_TOKEN");
      await m.respond!("available", signal);
      return true;
    },
    role,
    signal,
  );
  expect(received).toBe(true);
  expect(sent).toEqual([
    { flags: MessageFlags.Ephemeral },
    { content: "available", allowedMentions: { parse: [] } },
  ]);
  await invokeCommand(input, options, true, async () => false, role, signal);
  expect(sent.at(-1)).toMatchObject({ content: "Not available in this chat." });
});

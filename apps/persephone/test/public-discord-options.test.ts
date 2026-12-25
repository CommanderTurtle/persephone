import { describe, expect, test } from "bun:test";
import { ChannelType, Collection, MessageType, type ClientEvents } from "discord.js";
import { config, type Public } from "../src/config.ts";
import { launch } from "../src/launch.ts";
import { inbound } from "../src/platforms/discord.ts";
import { discordSettings } from "../src/platforms/discord-settings.ts";

function makeMessage(content: string, extra: object = {}): ClientEvents["messageCreate"][0] {
  return {
    id: "100",
    channelId: "20",
    guildId: "10",
    content,
    type: MessageType.Default,
    author: { id: "51", username: "test", bot: false },
    channel: { type: ChannelType.GuildText, isThread: () => false },
    mentions: { users: new Collection() },
    attachments: new Collection(),
    ...extra,
  } as ClientEvents["messageCreate"][0];
}

describe("opt-in allowedBotIds and includeAttachments", () => {
  test("ignores bots by default and allows only listed bot IDs when mentioned", () => {
    const botMsg = makeMessage("<@42> run check", {
      author: { id: "999", username: "allybot", bot: true },
    });
    const otherBotMsg = makeMessage("<@42> run check", {
      author: { id: "888", username: "stranger", bot: true },
    });
    const webhookMsg = makeMessage("<@42> run check", {
      author: { id: "999", username: "allybot", bot: true },
      webhookId: "777",
    });

    expect(inbound(botMsg, "42", { tokenEnv: "T", messageContent: true })).toBeUndefined();
    const opts = { tokenEnv: "T", messageContent: true, allowedBotIds: ["999"] };
    expect(inbound(botMsg, "42", opts)).toMatchObject({ sender: "999", text: "run check" });
    expect(inbound(otherBotMsg, "42", opts)).toBeUndefined();
    expect(inbound(webhookMsg, "42", opts)).toBeUndefined();

    const replyOnly = makeMessage("follow up", {
      author: { id: "999", username: "allybot", bot: true },
      mentions: { users: new Collection(), repliedUser: { id: "42" } },
    });
    expect(inbound(replyOnly, "42", opts)).toMatchObject({ sender: "999", text: "follow up" });
  });

  test("appends attachment links only when includeAttachments is enabled", () => {
    const attachments = new Collection([
      ["a1", { name: "workflow.json", url: "https://cdn.discordapp.com/attachments/1/2/workflow.json" }],
    ]);
    const msg = makeMessage("<@42> run this", { attachments });

    expect(inbound(msg, "42", { tokenEnv: "T", messageContent: true })?.text).toBe("run this");
    expect(
      inbound(msg, "42", { tokenEnv: "T", messageContent: true, includeAttachments: true })?.text,
    ).toBe("run this\n[Attachment: workflow.json](https://cdn.discordapp.com/attachments/1/2/workflow.json)");
  });

  test("parses allowed_bot_ids and include_attachments through discordSettings", () => {
    const parsed = discordSettings(
      { allowed_bot_ids: "111, 222", include_attachments: true },
      {},
    );
    expect(parsed.allowedBotIds).toEqual(["111", "222"]);
    expect(parsed.includeAttachments).toBe(true);
  });
});

describe("opt-in mcp.passChannelId", () => {
  test("passes DISCORD_CURRENT_CHANNEL_ID only when enabled", () => {
    const base = {
      id: "pub",
      kind: "discord-public",
      discord: { tokenEnv: "T", guilds: ["10"], messageContent: true },
      rooms: ["20"],
      mcp: { only: ["web"] },
    };
    const offProfile = config.parse({ profiles: [base] }).profiles[0] as Public;
    const onProfile = config.parse({
      profiles: [{ ...base, mcp: { only: ["web"], passChannelId: true } }],
    }).profiles[0] as Public;

    const msg = {
      id: "1",
      room: "20",
      thread: "30",
      sender: "u1",
      author: "alice",
      direct: false,
      addressed: true,
      text: "hi",
    };

    expect(launch(offProfile, msg, "/tmp/state", "").env.DISCORD_CURRENT_CHANNEL_ID).toBeUndefined();
    expect(launch(onProfile, msg, "/tmp/state", "").env.DISCORD_CURRENT_CHANNEL_ID).toBe("30");
    const { thread: _ignored, ...roomOnly } = msg;
    expect(launch(onProfile, roomOnly, "/tmp/state", "").env.DISCORD_CURRENT_CHANNEL_ID).toBe("20");
  });
});

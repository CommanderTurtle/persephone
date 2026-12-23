// SPDX-License-Identifier: AGPL-3.0-only
import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type SlashCommandChannelOption,
} from "discord.js";
import type { Store } from "./store.ts";

function command(name: string, description: string) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);
}

function target(option: SlashCommandChannelOption) {
  return option
    .setName("channel")
    .setDescription("Countku channel (defaults to this one).")
    .addChannelTypes(ChannelType.GuildText);
}

export const commands = [
  command("countku", "Configure or inspect a Countku counting channel.")
    .addSubcommand((sub) =>
      sub
        .setName("setup")
        .setDescription("Start a fresh Countku run.")
        .addChannelOption(target)
        .addBooleanOption((option) =>
          option
            .setName("alternate-users")
            .setDescription("Disallow counting twice in a row (default: true)."),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName("status").setDescription("Show the current run.").addChannelOption(target),
    )
    .addSubcommand((sub) => sub.setName("reset").setDescription("Restart at zero.").addChannelOption(target))
    .addSubcommand((sub) => sub.setName("disable").setDescription("Stop counting.").addChannelOption(target)),
  command("chat", "Allow short, non-numeric chat in a configured Countku channel.")
    .addBooleanOption((option) =>
      option
        .setName("enabled")
        .setRequired(true)
        .setDescription("Allow casual chat (true) or keep strict counting (false)."),
    )
    .addChannelOption(target),
  command("griefer", "Protect a Countku channel from selected users' failed counts.")
    .addStringOption((option) =>
      option
        .setName("users")
        .setRequired(true)
        .setDescription("User mentions or IDs separated by commas or spaces."),
    )
    .addBooleanOption((option) =>
      option
        .setName("enabled")
        .setDescription("Designate griefers (true, default) or remove their designation (false)."),
    )
    .addChannelOption(target),
];

function grieferIds(source: string) {
  const users = new Set<string>();
  for (const entry of source.split(/[\s,]+/u).filter(Boolean)) {
    const match = /^(?:<@!?(\d{17,20})>|(\d{17,20}))$/.exec(entry);
    if (!match) return { error: "Use user mentions or user IDs, separated by spaces or commas." };
    users.add(match[1] ?? match[2]!);
  }
  if (users.size === 0) return { error: "Provide at least one user mention or user ID." };
  return { ids: [...users] };
}

const onOff = (enabled: boolean | number) => (enabled ? "on" : "off");

export async function manage(input: ChatInputCommandInteraction, store: Store) {
  const { guildId, commandName, options } = input;
  const privateReply = (content: string) => input.reply({ content, flags: MessageFlags.Ephemeral });
  if (!guildId) return privateReply("Countku channels belong to a server.");
  if (!input.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
    return privateReply("Manage Server is required to manage Countku.");

  const channel = options.getChannel("channel")?.id ?? input.channelId;
  const mention = `<#${channel}>`;
  const action = commandName === "countku" ? options.getSubcommand() : commandName;
  const run = store.get(channel);
  if (run && run.guild_id !== guildId) return privateReply("Choose a channel in this server.");
  if (action === "setup") {
    const alternate = options.getBoolean("alternate-users") ?? true;
    store.setup(channel, guildId, alternate);
    return input.reply(
      `Countku is live in ${mention}. Next number: **1**. Alternating users: **${onOff(alternate)}**.`,
    );
  }
  if (!run) return privateReply(`${mention} has not been configured for Countku.`);

  switch (action) {
    case "status":
      return privateReply(
        `${mention} is **${run.enabled ? "active" : "disabled"}**. ` +
          `Last count: **${run.count}**. Next number: **${run.count + 1}**. ` +
          `Alternating users: **${onOff(run.require_alternating_users)}**.`,
      );
    case "disable":
      store.disable(channel);
      return input.reply(`${mention} is no longer a Countku channel.`);
    case "reset":
      store.reset(channel);
      return input.reply(`${mention} was reset. Next number: **1**.`);
    case "chat": {
      const enabled = options.getBoolean("enabled", true);
      store.chat(channel, enabled);
      return privateReply(`Casual chat in ${mention} is **${onOff(enabled)}**. The count is unchanged.`);
    }
    case "griefer": {
      const users = grieferIds(options.getString("users", true));
      if (users.error !== undefined) return privateReply(users.error);
      const enabled = options.getBoolean("enabled") ?? true;
      store.designate(channel, users.ids, enabled);
      return privateReply(
        `${enabled ? "Designated" : "Removed"} ${users.ids.length} griefer(s) in ${mention}. The count is unchanged.`,
      );
    }
  }
}

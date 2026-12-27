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

// The guild rank: which role carries it, and how long one correct count keeps it. Absent for an
// instance with no rank at all.
export type Rank = { role: string; windowMs: number };

// What the service YAML says about who may act and where: the rank, the member who owns the
// instance, the channels Countku answers in, and how long a moderator's ❌ suspends a griefer's
// protection. `channels` absent means every channel the guild shows the bot.
export type Managed = {
  rank?: Rank | undefined;
  admin?: string | undefined;
  channels?: readonly string[] | undefined;
  suspensionMinutes?: number | undefined;
};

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

// Giving up a rank is self-service, so unlike the commands above it carries no Manage Server
// gate. The optional target is honoured only for the administrator named in the service YAML.
export const trophy = new SlashCommandBuilder()
  .setName("trophy")
  .setDescription("Give up the Countku rank; the next correct count wins it back.")
  .setDefaultMemberPermissions(null)
  .addUserOption((option) =>
    option.setName("user").setDescription("Administrator: give up another member's rank."),
  );

// What this instance registers and answers: /trophy exists exactly while the rank is enabled.
export const commandSet = (rank: boolean) => (rank ? [...commands, trophy] : commands);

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

// /trophy ends the window early instead of waiting it out, and says so only to the member who
// used it: giving up a rank is private, and no count ever prints a private line either. There is
// no waiting period -- the next correct count wins the rank straight back. The ledger goes first,
// so a rank the bot cannot reach in Discord still stops being held when it is handed back.
async function giveUp(
  input: ChatInputCommandInteraction,
  store: Store,
  guild: string,
  privateReply: (content: string) => Promise<unknown>,
  managed?: Managed,
) {
  const rank = managed?.rank;
  if (!rank) return privateReply("The Countku rank is not enabled for this instance.");
  const named = input.options.getUser("user");
  if (named && (named.bot || managed?.admin !== input.user.id))
    return privateReply("Only the Countku administrator can give up someone else's rank.");
  const holder = named?.id ?? input.user.id;
  // One member shape for both cases: an interaction's own member can arrive as raw API data,
  // whose roles carry no manager to take the role off with.
  const member = await input.guild?.members.fetch(holder).catch(() => null);
  if (!member) return privateReply("That member is not in this server.");
  store.strip(guild, holder);
  try {
    if (member.roles.cache.has(rank.role)) await member.roles.remove(rank.role, "Countku trophy");
  } catch {
    console.error("Countku could not remove its rank role; check Manage Roles and role position.");
  }
  // A name, not a mention: a line only its reader can see must not ping someone who cannot read it.
  return privateReply(
    named
      ? `Took the Countku rank from ${member.displayName}. One correct count wins it back.`
      : "You gave up the Countku rank. One correct count wins it back.",
  );
}

export async function manage(input: ChatInputCommandInteraction, store: Store, managed?: Managed) {
  const { guildId, commandName, options } = input;
  const privateReply = (content: string) => input.reply({ content, flags: MessageFlags.Ephemeral });
  if (!guildId) return privateReply("Countku channels belong to a server.");
  // A rank belongs to its holder, so /trophy answers ahead of the Manage Server gate.
  if (commandName === "trophy") return giveUp(input, store, guildId, privateReply, managed);
  // The member the YAML names owns this instance, so they need no Manage Server to configure it.
  const admin = input.user.id === managed?.admin;
  if (!admin && !input.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
    return privateReply("Manage Server is required to manage Countku.");

  const channel = options.getChannel("channel")?.id ?? input.channelId;
  // A narrowed instance answers nowhere else, so nobody can reach past the YAML with a channel:
  // option. The member who owns it can.
  if (!admin && managed?.channels && !managed.channels.includes(channel))
    return privateReply("That channel is outside this Countku instance's configured channels.");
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

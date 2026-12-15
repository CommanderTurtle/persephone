import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  MessageFlags,
  type ChatInputCommandInteraction,
  type Client,
  type ChatInputApplicationCommandData,
} from "discord.js";
import type { PersonalDiscord } from "./discord-settings.ts";
import type { Message, Receive } from "../platform.ts";

const tag = "Persephone: ";
const commands: ChatInputApplicationCommandData[] = [
  ["help", "Show conversation commands"],
  ["status", "Show this session's model and permissions"],
  ["whoami", "Show your access"],
  ["new", "Start a fresh conversation"],
  ["reset", "Start a fresh conversation"],
  ["stop", "Stop this conversation's pending work"],
  ["usage", "Show session usage"],
  ["compress", "Compact the conversation"],
  ["undo", "Rewind your last turn, not external actions"],
  ["retry", "Retry your last chat turn"],
  ["model", "Show or change the model", "Provider:model or default"],
  ["title", "Show or change the title", "Title"],
  ["resume", "List or resume conversations", "Number or title"],
  ["personality", "Show or change the personality", "Name or none"],
].map(([name, description, hint]) => ({
  type: ApplicationCommandType.ChatInput,
  name: name!,
  description: tag + description,
  options: hint
    ? [
        {
          name: "value",
          type: ApplicationCommandOptionType.String,
          description: hint,
          required: false,
          maxLength: 256,
        },
      ]
    : [],
}));

export async function syncCommands(
  client: Client<true>,
  policy: PersonalDiscord["commandSyncPolicy"],
  signal: AbortSignal,
) {
  if (!policy || policy === "off") return;
  const manager = client.application.commands;
  const current = await manager.fetch();
  signal.throwIfAborted();
  if (policy === "bulk") {
    if (
      current.some((cmd) => cmd.type !== ApplicationCommandType.ChatInput || !cmd.description.startsWith(tag))
    )
      throw new Error("Cannot bulk sync a shared Discord application");
    await manager.set(commands);
    return;
  }
  for (const desired of commands) {
    signal.throwIfAborted();
    const existing = current.find(
      (cmd) => cmd.type === ApplicationCommandType.ChatInput && cmd.name === desired.name,
    );
    if (!existing) await manager.create(desired);
    else if (existing.description.startsWith(tag) && !existing.equals(desired)) await existing.edit(desired);
  }
}

export async function invokeCommand(
  input: ChatInputCommandInteraction,
  options: PersonalDiscord,
  direct: boolean,
  receive: Receive,
  role: (sender: string) => Promise<boolean>,
  signal: AbortSignal,
) {
  if (
    input.user.bot ||
    !commands.some((cmd) => cmd.name === input.commandName) ||
    !input.command?.description.startsWith(tag) ||
    input.commandGuildId
  )
    return;
  const channel = input.channel;
  const thread = channel?.isThread();
  if (input.guildId && (!channel || (thread && !channel.parentId))) return;
  const room = thread ? channel.parentId! : input.channelId;
  const ignored = options.ignoredChannels ?? [];
  if (
    (!input.guildId && !direct) ||
    ignored.some((id) => id === "*" || id === room || id === input.channelId)
  )
    return;
  const value = input.options.getString("value") ?? "";
  const roles = input.member?.roles;
  await input.deferReply({ flags: MessageFlags.Ephemeral });
  const roleGranted = input.guildId
    ? options.allowedRoles?.some(
        (id) => id !== input.guildId && (Array.isArray(roles) ? roles.includes(id) : roles?.cache.has(id)),
      )
    : options.dmRoleAuthGuild && (await role(input.user.id));
  const m: Message = {
    id: input.id,
    room,
    sender: input.user.id,
    direct: !input.guildId,
    addressed: true,
    ...(input.guildId ? { guild: input.guildId } : {}),
    ...(thread ? { thread: input.channelId } : {}),
    ...(roleGranted ? { roleGranted: true } : {}),
    text: ("/" + input.commandName + " " + value).trim(),
    async respond(text, stop) {
      stop.throwIfAborted();
      const body = { content: text, allowedMentions: { parse: [] } };
      if (input.replied) await input.followUp({ ...body, flags: MessageFlags.Ephemeral });
      else await input.editReply(body);
    },
  };
  if (!signal.aborted && !(await receive(m)) && !input.replied)
    await m.respond!("Not available in this chat.", signal);
}

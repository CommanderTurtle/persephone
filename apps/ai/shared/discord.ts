import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  SlashCommandBuilder,
  ButtonStyle,
  ActionRowBuilder,
  ButtonBuilder,
  type Attachment,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type InteractionEditReplyOptions,
  type MessageCreateOptions,
  type ModalSubmitInteraction,
} from "discord.js";
import { once } from "node:events";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import { secret } from "../../persephone/src/config.ts";
import { privateDir } from "../../persephone/src/state.ts";
import { code, Notice, Queue, type Person, type Ticket, type WishStore } from "./queue.ts";

export const snowflake = z.string().regex(/^\d{1,20}$/);
export const common = {
  guild_id: snowflake,
  channels: z.array(snowflake).min(1),
  state_dir: z.string().min(1).optional(),
};
export const tokenEnv = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);
export function root(dir: string, path: string | undefined, name: string) {
  return privateDir(path ? resolve(dir, path) : resolve(homedir(), ".local/state/persephone", name));
}
// `more` is the rest of a dialog too large for one message, sent as further hidden messages after
// the first lands. `dismiss` says the answer was the public post, so this interaction's hidden
// messages are deleted once they have been seen rather than left under the result.
export type Reply = InteractionEditReplyOptions & { more?: MessageCreateOptions[]; dismiss?: boolean };
// A modal submit is a third way a control comes back; its custom id works the
// same way a button's does, and its typed answer arrives in `fields`.
export type Hit = ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction;
export function person(i: Hit): Person {
  if (!i.channelId) throw new Notice("Use this control in a configured channel.");
  return { guild: i.guildId!, channel: i.channelId, user: i.user.id };
}
export function question(i: Hit, text: string) {
  const room = i.channel?.isThread() ? i.channel.parentId : i.channelId;
  if (!room) throw new Notice("No parent channel.");
  // A thread's parent is what the public profile admits, so the thread id rides
  // along as a side note and only when it differs from that room.
  const thread = room === i.channelId ? undefined : room;
  return {
    room,
    guild: i.guildId!,
    id: i.id,
    sender: i.user.id,
    author: i.user.username,
    text,
    addressed: true,
    direct: false,
    ...(thread ? { thread } : {}),
  };
}
export const command = (name: string, description: string) =>
  new SlashCommandBuilder().setName(name).setDescription(description);
export const draftCommands = () => [
  command("status", "Review your private draft or most recent request").addStringOption((o) =>
    o.setName("id").setDescription("Request ID"),
  ),
  command("append", "Add text to your prompt")
    .addStringOption((o) =>
      o.setName("prompt").setDescription("Additional instructions").setRequired(true).setMaxLength(6000),
    )
    .addStringOption((o) => o.setName("id").setDescription("Request ID")),
  command("cancel", "Cancel your draft or queued request").addStringOption((o) =>
    o.setName("id").setDescription("Request ID"),
  ),
];
// A wish that is still being asked about has nothing to confirm yet, so its
// only control is giving up.
export function givingUp(t: Ticket) {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("cancel:" + code(t)).setLabel("Cancel").setStyle(ButtonStyle.Danger),
    ),
  ];
}
// `done` names the button that accepts the draft: an app whose draft is a prompt
// asks to confirm it, one whose draft is a render asks to be done.
export function controls(t: Ticket, suggest: boolean, done = "Confirm prompt") {
  const row = new ActionRowBuilder<ButtonBuilder>();
  const add = (action: string, label: string, style = ButtonStyle.Secondary) =>
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(action + ":" + code(t))
        .setLabel(label)
        .setStyle(style),
    );
  if (t.status === "draft") {
    add("confirm", done, ButtonStyle.Success);
    if (suggest) add("suggest", "Suggest");
    if (t.body.suggestion) add("use", "Use suggestion");
    add("cancel", "Cancel", ButtonStyle.Danger);
  } else if (t.status === "queued") add("cancel", "Cancel", ButtonStyle.Danger);
  return row.components.length ? [row] : [];
}
export function privateText(title: string, text: string) {
  return title.length + text.length < 1930 && !text.includes("```")
    ? { content: title + "\n```\n" + text + "\n```" }
    : { content: title, files: [{ attachment: Buffer.from(text), name: "prompt.txt" }] };
}

export function preview(t: Ticket, suggest: boolean, extra = ""): Reply {
  const title =
    "Private draft · `" +
    t.id +
    "`" +
    (extra ? "\n" + extra : "") +
    "\nConfirm sends the current prompt. /append adds text.";
  const text = t.body.prompt;
  const prompt = privateText(title, text);
  const suggestion = t.body.suggestion;
  if (suggestion) {
    const details = "\n**Suggestion · not applied**\n```\n" + suggestion + "\n```";
    if (prompt.content.length + details.length <= 1990 && !suggestion.includes("```"))
      prompt.content += details;
    else {
      prompt.content += "\nSuggestion attached separately.";
      (prompt.files ??= []).push({ attachment: Buffer.from(suggestion), name: "suggestion.txt" });
    }
  }
  return { ...prompt, components: controls(t, suggest) };
}
export async function current(i: Hit, queue: WishStore) {
  if (!i.isChatInputCommand()) {
    const [action, ...rest] = i.customId.split(":");
    const ref = rest.pop();
    if (!ref || !action) throw new Notice("Expired control.");
    return { action, t: await queue.owned(person(i), ref), text: i.isModalSubmit() ? i.fields.getTextInputValue("text") : undefined };
  }
  const t = await queue.active(person(i), i.options.getString("id") ?? undefined);
  if (!t) throw new Notice("No open request from you in this channel.");
  return { action: i.commandName, t };
}
export async function edit(i: Hit, t: Ticket, queue: WishStore, queued = false) {
  if (i.isChatInputCommand()) {
    const { suggestion: _, ...body } = t.body;
    return await queue.edit(t, { ...body, prompt: body.prompt + "\n" + i.options.getString("prompt", true) }, queued);
  }
  if (!t.body.suggestion) throw new Notice("No suggestion to apply.");
  const { suggestion, ...body } = t.body;
  return await queue.edit(t, { ...body, prompt: suggestion });
}
export async function publish(client: Client, t: Ticket, channels: string[], payload: MessageCreateOptions) {
  // The MCP front end delivers from the shelf: a wish addressed to a synthetic `mcp:` channel is
  // queued, rendered, tagged and counted exactly like a channel wish — it is simply nobody's post.
  // The outputs row still lands when the row moves to `sent`, so its `@id` tags just like any other.
  if (t.channel.startsWith("mcp:")) return undefined;
  const channel = await client.channels.fetch(t.channel);
  if (!channel?.isSendable() || !("guildId" in channel) || channel.guildId !== t.guild)
    throw new Error("Original destination unavailable");
  if (
    !channels.includes(t.channel) &&
    !(channel.isThread() && channel.parentId && channels.includes(channel.parentId))
  )
    throw new Error("Original channel is no longer enabled");
  return channel.send({ ...payload, allowedMentions: { parse: [], users: [t.user] } });
}
export async function download(a: Attachment, max: number, signal: AbortSignal) {
  const url = new URL(a.url);
  if (
    url.protocol !== "https:" ||
    url.host !== "cdn.discordapp.com" ||
    !/^\/(?:ephemeral-)?attachments\//.test(url.pathname) ||
    a.size < 1 ||
    a.size > max
  )
    throw new Notice("Use a Discord attachment within the configured file size limit.");
  const r = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
    redirect: "error",
  });
  if (!r.ok || !r.body) throw new Notice("Could not read that attachment. Please upload it again.");
  const file = Buffer.alloc(a.size);
  let n = 0;
  for await (const chunk of r.body) {
    if (n + chunk.length > file.length) throw new Notice("Attachment exceeds its declared size.");
    file.set(chunk, n);
    n += chunk.length;
  }
  if (n !== file.length) throw new Notice("Incomplete attachment.");
  return file;
}

type Bot = {
  commands: { toJSON(): ReturnType<SlashCommandBuilder["toJSON"]> }[];
  handle(i: Hit): Promise<Reply>;
  // A modal replaces the reply rather than editing it, so it is shown first
  // and the interaction is never deferred. Returning false defers as usual.
  modal?(i: Hit): Promise<boolean>;
  worker?(): Promise<void>;
  close?(): void | Promise<void>;
};
type Scope = { token_env: string; guild_id: string; channels: string[] };
export async function connect(
  scope: Scope,
  dir: string,
  build: (client: Client, q: WishStore, signal: AbortSignal) => Bot | Promise<Bot>,
  // A server that has moved to the durable spine passes its ledger-backed store; everyone else
  // keeps the requests.sqlite queue, which answers the same questions synchronously.
  store?: WishStore,
) {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
    allowedMentions: { parse: [] },
    rest: { timeout: 30000 },
  });
  const queue = store ?? new Queue(dir);
  const stop = new AbortController();
  const pending = new Set<Promise<void>>();
  let bot: Bot | undefined;
  const close = async () => {
    stop.abort();
    await Promise.allSettled([...pending]);
    await client.destroy();
    await Promise.resolve(bot?.close?.());
    await Promise.resolve(queue.close());
  };
  // One hidden dialog per person per channel. Every press answers in a fresh message, so the dialog
  // it replaces is deleted instead of stacking under the last answer: ephemerals do fade on their
  // own, in someone else's client, eventually, which is not the same as leaving a pile.
  const dialogs = new Map<string, string>();
  // Delete a message this bot posted in this interaction's channel. Gone already, or never visible
  // here: the dialog was cosmetic either way, so nothing downstream waits on the answer.
  async function erase(i: Hit, id: string) {
    const channel = await client.channels.fetch(i.channelId!).catch(() => null);
    if (!channel?.isTextBased()) return;
    await channel.messages.delete(id).catch(() => {});
  }
  async function respond(i: Hit, app: Bot) {
    if (i.isButton() && (await app.modal?.(i))) return;
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const room = i.channelId ? i.user.id + ":" + i.channelId : undefined;
    const seen: string[] = [];
    const keep = (m: { id: string } | null) => {
      if (m) seen.push(m.id);
      return m;
    };
    try {
      const parent = i.channel?.isThread() && i.channel.parentId;
      if (
        i.guildId !== scope.guild_id ||
        !i.channelId ||
        !(scope.channels.includes(i.channelId) || (parent && scope.channels.includes(parent)))
      )
        throw new Notice("Use this command in a configured channel.");
      const reply = await app.handle(i);
      // A typed answer is not carried here: the interaction is already deferred to a message, and
      // Discord only opens a text input as an interaction response, so the app's own pre-handler
      // (`modal`) answers that question while the interaction is still untouched.
      keep(await i.editReply({ ...reply, allowedMentions: { parse: [] } }));
      // The rest of a dialog that did not fit in one message, sent only once the first is on screen,
      // so what is read matches the order it was written in.
      for (const more of reply.more ?? [])
        keep(await i.followUp({ ...more, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }));
      if (room) {
        const stale = dialogs.get(room);
        dialogs.set(room, seen[0]!);
        if (stale && !seen.includes(stale)) await erase(i, stale);
      }
      // The public post carried the answer, so the hidden pair goes with it.
      if (reply.dismiss) {
        if (room) dialogs.delete(room);
        for (const id of seen) await erase(i, id);
      }
    } catch (e) {
      // Anything that is not a sentence written for the wisher is a fault, and a fault nobody can
      // see is a fault nobody can fix: the dialog says one thing, the log says what happened.
      const doing = i.isChatInputCommand() ? i.commandName : i.isButton() ? i.customId : "modal";
      if (!(e instanceof Notice)) console.error(doing, e);
      keep(
        await i.editReply({
          content:
            e instanceof Notice ? e.message : "Could not complete that action. Check /status before retrying.",
          allowedMentions: { parse: [] },
        }),
      );
      if (room) {
        const stale = dialogs.get(room);
        dialogs.set(room, seen[0]!);
        if (stale && !seen.includes(stale)) await erase(i, stale);
      }
    }
  }
  try {
    client.on(Events.Error, () => console.error("Discord connection error"));
    await client.login(secret(scope.token_env));
    if (!client.isReady()) await once(client, Events.ClientReady, { signal: AbortSignal.timeout(30000) });
    const app = await build(client, queue, stop.signal);
    bot = app;
    queue.bind?.(client.user!.id, scope.guild_id, app.commands[0]!.toJSON().name);
    queue.prune();
    for (const cmd of app.commands) await client.application!.commands.create(cmd.toJSON(), scope.guild_id);
    client.on(Events.InteractionCreate, (i) => {
      if (stop.signal.aborted || !(i.isChatInputCommand() || i.isButton() || i.isModalSubmit())) return;
      const task = respond(i, app).catch(() => console.error("Private interaction unavailable"));
      pending.add(task);
      void task.finally(() => pending.delete(task));
    });
    if (app.worker) {
      const task = app.worker().catch((e) => {
        if (!stop.signal.aborted) {
          // The reason is the actionable half of this line: "restart" alone leaves the operator
          // guessing which service died, and the worker is holding the reason already.
          console.error(
            "Request worker stopped (" + ((e as Error)?.message ?? e) + "). Check local services and restart.",
          );
          process.exitCode = 1;
          process.emit("SIGTERM", "SIGTERM");
        }
      });
      pending.add(task);
    }
    return close;
  } catch (e) {
    await close();
    throw e;
  }
}

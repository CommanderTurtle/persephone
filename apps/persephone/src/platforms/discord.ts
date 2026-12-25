import {
  Client,
  ChannelType,
  Events,
  GatewayIntentBits as Intent,
  MessageType,
  Options,
  Partials,
  type Message as DiscordMessage,
} from "discord.js";
import { invokeCommand, syncCommands } from "./discord-commands.ts";
import type { PublicCommandsRuntime } from "./public-commands.ts";
import { markInvalidated, markOnline, markReconnecting } from "../telemetry.ts";
import type { PersonalDiscord } from "./discord-settings.ts";
import type { Message, Secret, Transport } from "../platform.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { record, type Requester } from "./private.ts";

// Resolve only Discord's own mention metadata. Never fetch members or trust a nickname for routing.
function named(text: string, mentions: Iterable<unknown>) {
  const users = new Map<string, string>();
  for (const entry of mentions) {
    const { id, username } = record(entry);
    if (typeof id === "string" && typeof username === "string" && /^[\w.]{1,32}$/.test(username))
      users.set(id, username);
  }
  return text.replace(/<@!?(\d{1,20})>/g, (raw, id) => users.has(id) ? "@" + users.get(id) : raw);
}

function historyText(item: Record<string, unknown>, text: string) {
  return named(text, Array.isArray(item.mentions) ? item.mentions : []);
}

export function inbound(msg: DiscordMessage, bot: string, options?: PersonalDiscord): Message | undefined {
  if (msg.system || !bot || msg.author.id === bot) return;
  const thread = msg.channel.isThread();
  const parent = thread ? msg.channel.parentId : null;
  if (thread && !parent) return;
  const mention = new RegExp("<@!?" + bot + ">", "g");
  const inline = mention.test(msg.content);
  const mentioned =
    inline ||
    msg.mentions.repliedUser?.id === bot ||
    (options?.requireMention !== undefined && !!msg.mentions.users?.has(bot));
  const automated = !!(msg.author.bot || msg.webhookId);
  if (automated) {
    const explicitlyAllowed = !msg.webhookId && Boolean(options?.allowedBotIds?.includes(msg.author.id));
    if (explicitlyAllowed) {
      if (!mentioned) return;
    } else {
      if (!options?.allowBots || options.allowBots === "none") return;
      if (options.allowBots === "mentions" && !mentioned) return;
      if ((options.botsRequireInlineMention ?? true) && !inline) return;
    }
  }
  const matches = (channels?: string[]) =>
    channels?.some((id) => id === "*" || id === msg.channelId || id === parent);
  const free = matches(options?.freeResponseChannels);
  const joined =
    thread && options?.threadRequireMention === false && (msg.channel.joined || msg.channel.ownerId === bot);
  if (msg.guildId) {
    if (matches(options?.ignoredChannels)) return;
    if (!mentioned && msg.mentions.users?.size) {
      if (msg.mentions.users.some((user) => user.bot) || (options?.ignoreNoMention && !free && !joined))
        return;
    }
  }
  const isReply = msg.type === MessageType.Reply || !!msg.reference?.messageId;
  const startThread =
    msg.guildId &&
    options?.autoThread &&
    !thread &&
    msg.channel.type === ChannelType.GuildText &&
    !isReply &&
    !matches(options.noThreadChannels) &&
    (!free || options.freeResponseAutoThread);
  const backfill =
    msg.guildId &&
    options?.historyBackfill &&
    (thread || isReply || (options.requireMention !== false && !free));
  const roles = msg.guildId && !automated && options?.allowedRoles?.length ? msg.member?.roles.cache : null;
  const roleGranted = roles && options?.allowedRoles?.some((id) => id !== msg.guildId && roles.has(id));
  return {
    id: msg.id,
    room: parent ?? msg.channelId,
    sender: msg.author.id,
    author: msg.author.username,
    direct: !msg.guildId,
    addressed: !!(mentioned || free || joined || options?.requireMention === false),
    text: options?.includeAttachments
      ? [
          named(msg.content.replace(mention, " ").trim(), msg.mentions.users?.values() ?? []),
          ...Array.from(msg.attachments?.values?.() ?? []).map(
            (att) => `[Attachment: ${att.name || "file"}](${att.url || ""})`,
          ),
        ]
          .filter(Boolean)
          .join("\n")
      : named(msg.content.replace(mention, " ").trim(), msg.mentions.users?.values() ?? []),
    ...(msg.guildId ? { guild: msg.guildId } : {}),
    ...(thread ? { thread: msg.channelId } : {}),
    ...(roleGranted ? { roleGranted: true } : {}),
    ...(startThread || backfill
      ? {
          route: {
            ...(startThread ? { startThread: "1" } : {}),
            ...(backfill ? { stopAtBot: bot } : {}),
          },
        }
      : {}),
  };
}

const snowflake = (id: string) => {
  if (!/^[1-9]\d{0,19}$/.test(id)) throw new Error("Invalid Discord route");
  return id;
};

function title(text: string) {
  const chars = Array.from(
    text
      .replace(/<(@[!&]?|#)\d+>/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
  return chars.length > 80 ? chars.slice(0, 77).join("") + "..." : chars.join("") || "Conversation";
}

async function readJSON(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Missing Discord response");
  const decoder = new TextDecoder();
  let raw = "";
  let count = 0;
  for await (const chunk of response.body) {
    count += chunk.byteLength;
    if (count > 2 * 1024 * 1024) throw new Error("Oversized Discord response");
    raw += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(raw + decoder.decode());
}

export function discord(
  options: PersonalDiscord,
  secret: Secret,
  direct: boolean,
  fetcher: Requester = fetch,
  publicCommands?: PublicCommandsRuntime,
): Transport {
  const token = secret(options.tokenEnv);
  const mentions = options.allowMentions;
  const allowed_mentions = {
    parse: (["users", "roles", "everyone"] as const).filter((key) => mentions?.[key]),
    replied_user: mentions?.replied_user ?? false,
  };
  const mode = options.replyToMode ?? "all";
  async function post(m: Message, body: object, signal: AbortSignal, files?: FormData) {
    const reference = m.thread !== m.id && (mode === "all" || (mode === "first" && !m.chunkIndex));
    const json = JSON.stringify({
      allowed_mentions,
      ...(reference ? { message_reference: { message_id: snowflake(m.id), fail_if_not_exists: true } } : {}),
      ...body,
    });
    files?.append("payload_json", json);
    await request("channels/" + snowflake(m.thread ?? m.room) + "/messages", signal, "POST", files ?? json);
  }
  async function request(
    route: string,
    signal: AbortSignal,
    method: "POST" | "GET" | "PUT" | "DELETE",
    body?: string | FormData,
    retries = 2,
  ): Promise<unknown> {
    signal.throwIfAborted();
    const res = await fetcher(new URL("https://discord.com/api/v10/" + route), {
      method,
      headers: {
        Authorization: "Bot " + token,
        ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
      signal,
      redirect: "error",
    }).catch(() => {
      throw new Error("Discord unavailable");
    });
    if (res.ok && method === "GET") return readJSON(res);
    await res.body?.cancel();
    if (res.status === 429 && retries > 0) {
      const retry = Number(res.headers.get("Retry-After"));
      if (retry > 0 && retry <= 30) {
        await sleep(Math.ceil(1000 * retry), undefined, { signal });
        return request(route, signal, method, body, retries - 1);
      }
    }
    if (!res.ok) throw new Error("Discord delivery failed");
  }
  async function reaction(m: Message, emoji: string, signal: AbortSignal, remove = false) {
    const origin = m.thread && m.thread !== m.id ? m.thread : m.room;
    await request(
      "channels/" +
        snowflake(origin) +
        "/messages/" +
        snowflake(m.id) +
        "/reactions/" +
        encodeURIComponent(emoji) +
        "/@me",
      signal,
      remove ? "DELETE" : "PUT",
      undefined,
      0,
    );
  }
  const typing = new Map<string, { stop: AbortController; active: Set<string> }>();
  const endTyping = new Map<string, () => void>();
  function startTyping(m: Message, signal: AbortSignal) {
    if (!options.typingIndicator || signal.aborted || endTyping.has(m.id)) return;
    const id = m.id;
    const channel = snowflake(m.thread ?? m.room);
    const group = typing.get(channel) ?? { stop: new AbortController(), active: new Set<string>() };
    const end = () => {
      signal.removeEventListener("abort", end);
      endTyping.delete(id);
      group.active.delete(id);
      if (!group.active.size) {
        group.stop.abort();
        typing.delete(channel);
      }
    };
    group.active.add(id);
    endTyping.set(id, end);
    signal.addEventListener("abort", end, { once: true });
    if (typing.has(channel)) return;
    typing.set(channel, group);
    const scope = group.stop.signal;
    async function pulse() {
      while (!scope.aborted) {
        await request(
          "channels/" + channel + "/typing",
          AbortSignal.any([scope, AbortSignal.timeout(3000)]),
          "POST",
          undefined,
          0,
        );
        await sleep(8000, undefined, { signal: scope, ref: false });
      }
    }
    void pulse().catch(() => {});
  }
  async function prepare(m: Message, signal: AbortSignal) {
    const optional = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    if (options.autoThread && m.route?.startThread && !m.direct && !m.thread) {
      const channel = snowflake(m.room);
      const id = snowflake(m.id);
      try {
        await request(
          "channels/" + channel + "/messages/" + id + "/threads",
          optional,
          "POST",
          JSON.stringify({ name: title(m.text), auto_archive_duration: 1440 }),
          0,
        );
        // Discord's Start Thread from Message endpoint uses the source message ID.
        return { ...m, thread: id };
      } catch {
        signal.throwIfAborted();
      }
    }
    const limit = options.historyBackfillLimit ?? 50;
    if (m.direct || !options.historyBackfill || !m.route?.stopAtBot || !limit) return m;
    const channel = snowflake(m.thread ?? m.room);
    const rows = await request(
      "channels/" + channel + "/messages?before=" + snowflake(m.id) + "&limit=" + limit,
      optional,
      "GET",
      undefined,
      0,
    ).catch(() => undefined);
    if (!Array.isArray(rows)) return m;
    const recent: string[] = [];
    const mention = new RegExp("<@!?" + snowflake(m.route.stopAtBot) + ">", "g");
    let space = Math.min(8000, 23800 - m.text.length);
    for (const row of rows.slice(0, limit)) {
      const item = record(row);
      const author = record(item.author);
      if (author.id === m.route.stopAtBot) break;
      // Never promote unapproved third-party messages to input for a personal agent.
      if (author.id !== m.sender || item.webhook_id || author.bot || item.channel_id !== channel) continue;
      if (item.type !== MessageType.Default && item.type !== MessageType.Reply) continue;
      if (typeof item.content !== "string" || !item.content.trim()) continue;
      const text = historyText(item, item.content.replace(mention, " ").trim());
      if (text.startsWith("/") || text.length + 1 > space) break;
      space -= text.length + 1;
      if (text) recent.push(text);
    }
    return recent.length
      ? {
          ...m,
          text:
            "[Earlier messages from this sender; context only]\n" +
            recent.reverse().join("\n") +
            "\n[Current message]\n" +
            m.text,
        }
      : m;
  }
  async function dmRole(sender: string, signal: AbortSignal) {
    const guild = options.dmRoleAuthGuild;
    if (!guild || !options.allowedRoles?.length) return false;
    const member = record(
      await request(
        "guilds/" + snowflake(guild) + "/members/" + snowflake(sender),
        AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        "GET",
        undefined,
        0,
      ).catch(() => undefined),
    );
    const roles = member.roles;
    return (
      record(member.user).id === sender &&
      Array.isArray(roles) &&
      options.allowedRoles.some((id) => roles.includes(id))
    );
  }
  return {
    async listen(receive, signal, observe) {
      signal.throwIfAborted();
      const client = new Client({
        intents: [
          Intent.Guilds,
          Intent.GuildMessages,
          ...(options.messageContent ? [Intent.MessageContent] : []),
          ...(direct ? [Intent.DirectMessages] : []),
        ],
        partials: [Partials.Channel],
        makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
      });
      client.once(Events.ClientReady, () => markOnline());
      client.on(Events.ShardDisconnect, () => markReconnecting());
      client.on(Events.ShardResume, () => markOnline());
      client.once(Events.Invalidated, () => markInvalidated());
      if (options.commandSyncPolicy && options.commandSyncPolicy !== "off") {
        client.once(Events.ClientReady, (ready) => {
          void syncCommands(ready, options.commandSyncPolicy, signal).catch(() => {
            if (!signal.aborted)
              console.error(
                "Discord command sync failed. Use text commands or check application permissions.",
              );
          });
        });
        client.on(Events.InteractionCreate, (input) => {
          if (!input.isChatInputCommand() || signal.aborted) return;
          void invokeCommand(input, options, direct, receive, (sender) => lookup(sender), signal).catch(() =>
            console.error("Discord command failed"),
          );
        });
      }
      if (publicCommands) {
        client.once(Events.ClientReady, (ready) => {
          void publicCommands.sync(ready, signal).catch((err) => {
            if (!signal.aborted)
              console.error(
                "Public slash command sync failed:",
                err instanceof Error ? err.message : String(err),
              );
          });
        });
        client.on(Events.InteractionCreate, (input) => {
          if (signal.aborted) return;
          void publicCommands.handle(input, receive, signal).catch((err) => {
            if (!signal.aborted)
              console.error(
                "Public slash command failed:",
                err instanceof Error ? err.message : String(err),
              );
          });
        });
      }
      const botTraffic = new Map<string, number[]>();
      const lookups = new Map<string, Promise<boolean>>();
      async function lookup(sender: string) {
        let check = lookups.get(sender);
        if (!check) {
          if (lookups.size >= 16) return false;
          check = dmRole(sender, signal).finally(() => lookups.delete(sender));
          lookups.set(sender, check);
        }
        return check;
      }
      async function accept(msg: DiscordMessage) {
        const m = inbound(msg, client.user?.id ?? "", options);
        if (!m || !m.text || m.text.length > 24000 || (m.direct && !direct)) return;
        if (!m.direct && !m.addressed) {
          if (observe && options.messageContent && !signal.aborted && !msg.author.bot && !msg.webhookId &&
              (msg.type === MessageType.Default || msg.type === MessageType.Reply)) observe(m);
          return;
        }
        if (msg.author.bot || msg.webhookId) {
          const now = performance.now();
          const times = (botTraffic.get(msg.channelId) ?? []).filter((t) => now - t < 300000);
          if (times.length >= 20) return;
          if (botTraffic.size >= 1024 && !botTraffic.has(msg.channelId)) {
            for (const [key, hits] of botTraffic) if (now - hits.at(-1)! >= 300000) botTraffic.delete(key);
            if (botTraffic.size >= 1024) return;
          }
          botTraffic.set(msg.channelId, [...times, now]);
        } else if (m.direct && options.dmRoleAuthGuild) {
          // Coalesce only in-flight checks. A changed role must affect the next message.
          if (await lookup(m.sender)) m.roleGranted = true;
        }
        if (!signal.aborted) await receive(m);
      }
      client.on(Events.MessageCreate, (msg) => {
        void accept(msg).catch(() => console.error("Discord input failed"));
      });
      client.on(Events.Error, () => console.error("Discord gateway error"));
      const done = Promise.withResolvers<void>();
      const stop = () => done.resolve();
      signal.addEventListener("abort", stop, { once: true });
      client.once(Events.Invalidated, () => done.reject(new Error("Invalidated Discord session")));
      try {
        await Promise.race([client.login(token).then(() => done.promise), done.promise]);
      } finally {
        signal.removeEventListener("abort", stop);
        await client.destroy();
      }
    },
    async prepare(m, signal) {
      const [routed] = await Promise.all([
        prepare(m, signal),
        options.reactions &&
          reaction(m, "👀", AbortSignal.any([signal, AbortSignal.timeout(3000)])).catch(() => {}),
      ]);
      startTyping(routed, signal);
      return routed;
    },
    async finish(m, ok, signal) {
      endTyping.get(m.id)?.();
      if (!options.reactions) return;
      await Promise.all(
        [reaction(m, "👀", signal, true), reaction(m, ok ? "✅" : "❌", signal)].map((p) =>
          p.catch(() => {}),
        ),
      );
    },
    async sendHome(destination, text, signal) {
      await request(
        "channels/" + snowflake(destination.threadId ?? destination.id) + "/messages",
        signal,
        "POST",
        JSON.stringify({ content: text, allowed_mentions }),
      );
    },
    send(m, text, signal) {
      if (m.respond) return m.respond(text, signal);
      endTyping.get(m.id)?.();
      return post(m, { content: text }, signal);
    },
    react: reaction,

    async history(where, before, signal) {
      if (!/^[0-9]{5,25}$/.test(where)) return undefined;
      const optional = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const rows = await request(
        "channels/" + where + "/messages?limit=100" + (before ? "&before=" + before : ""),
        optional,
        "GET",
        undefined,
        0,
      ).catch(() => undefined);
      if (!Array.isArray(rows)) return undefined;
      const out = [];
      for (const row of rows) {
        const item = record(row);
        const who = record(item.author);
        // Bots, webhooks and embed-only shells are not a person asking something of the shelf.
        if (item.webhook_id || who.bot) continue;
        if (item.type !== MessageType.Default && item.type !== MessageType.Reply) continue;
        const at = Date.parse(String(item.timestamp));
        const author = typeof who.username === "string" ? who.username.slice(0, 128) : "";
        if (!author || !Number.isFinite(at) || typeof item.content !== "string" || !item.content.trim()) continue;
        out.push({
          id: String(item.id), at, author, body: historyText(item, item.content).slice(0, 24000),
          ...(typeof who.id === "string" ? { sender: who.id } : {}),
        });
      }
      const cursor = record(rows.at(-1)).id;
      return rows.length === 100 && typeof cursor === "string" && /^\d{1,20}$/.test(cursor)
        ? { rows: out, before: cursor }
        : { rows: out };
    },

    async publish(m, media, signal) {

      for (const components of media.cards) await post(m, { flags: 32768, components }, signal);
      if (!media.images.size) return;
      const data = new FormData();
      const attachments = Array.from(media.images, ([filename, { bytes, type, description }], id) => {
        data.append("files[" + id + "]", new Blob([new Uint8Array(bytes)], { type }), filename);
        return { id, filename, description };
      });
      await post(m, { attachments }, signal, data);
    },
  };
}

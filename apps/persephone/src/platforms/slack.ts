import type { Factory, Message, Receive } from "../platform.ts";
import { controls } from "../commands.ts";
import { mentions, slackFlags } from "./private-settings.ts";
import { credential, identifier, listen, only, post, record, type Requester } from "./private.ts";

type Flags = ReturnType<typeof slackFlags.parse>;
type Routing = { flags: Flags; patterns: RegExp[]; active: Set<string>; sent: Map<string, string> };

/** Render text nodes, never Slack markup: a model cannot manufacture a user or broadcast mention. */
function blocks(text: string) {
  const lines = text.trim().split(/\r?\n/);
  const result: object[] = [];
  let table = false;
  const node = (text: string) => ({ type: "text", text });
  const section = (value: string) => ({ type: "rich_text_section", elements: [node(value)] });
  const rich = (element: object) => ({ type: "rich_text", elements: [element] });
  const cells = (line: string) =>
    line
      .trim()
      .slice(1, -1)
      .split("|")
      .map((s) => s.trim());
  for (let i = 0; i < lines.length; ) {
    const line = lines[i++]!.trim();
    if (!line) continue;
    const header = /^#{1,6}\s+(.{1,150})$/.exec(line);
    const item = /^(?:[-+*]|\d+\.)\s+(.+)$/.exec(line);
    if (line.startsWith("```")) {
      const start = i;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) i++;
      const code = lines.slice(start, i++).join("\n");
      if (code.trim()) result.push(rich({ type: "rich_text_preformatted", elements: [node(code)] }));
    } else if (header) result.push({ type: "header", text: { type: "plain_text", text: header[1] } });
    else if (/^[-*_]{3,}$/.test(line)) result.push({ type: "divider" });
    else if (item) {
      const style = /^\d/.test(line) ? "ordered" : "bullet";
      const pattern = style === "ordered" ? /^\d+\.\s+(.+)$/ : /^[-+*]\s+(.+)$/;
      const elements = [section(item[1]!)];
      while (i < lines.length && pattern.test(lines[i]!.trim()))
        elements.push(section(pattern.exec(lines[i++]!.trim())![1]!));
      result.push(rich({ type: "rich_text_list", style, elements }));
    } else if (!table && /^\|.+\|$/.test(line) && /^\|(?:\s*:?-{3,}:?\s*\|)+$/.test(lines[i]?.trim() ?? "")) {
      const start = i - 1;
      i++;
      const data = [cells(line)];
      while (i < lines.length && /^\|.+\|$/.test(lines[i]!.trim())) data.push(cells(lines[i++]!));
      const width = data[0]!.length;
      if (data.length <= 100 && width <= 20 && data.every((r) => r.length === width)) {
        table = true;
        result.push({
          type: "table",
          rows: data.map((r) => r.map((text) => ({ type: "raw_text", text: text || " " }))),
        });
      } else
        result.push(
          rich({ type: "rich_text_preformatted", elements: [node(lines.slice(start, i).join("\n"))] }),
        );
    } else result.push(rich(section(line)));
    if (result.length > 50) return [rich(section(text))];
  }
  return result.length ? result : [rich(section(text))];
}

function incoming(payload: unknown, user: string, team: string, routing?: Routing): Message | undefined {
  const body = record(payload);
  if (body.team_id !== team) return;
  const event = record(body.event);
  const flags = routing?.flags;
  const authorTeam = [event.user_team, event.team].find((v) => typeof v === "string" && v.startsWith("T"));
  const foreign = !!authorTeam && authorTeam !== team;
  if (
    routing &&
    flags?.reaction_triggers &&
    (event.type === "reaction_added" || event.type === "reaction_removed")
  ) {
    const item = record(event.item);
    const { user: sender, reaction, event_ts: id } = event;
    const { channel: room, ts } = item;
    if (
      item.type !== "message" ||
      !identifier(sender) ||
      sender === user ||
      !identifier(room) ||
      !identifier(id) ||
      !identifier(ts) ||
      !identifier(reaction) ||
      flags.ignored_channels.includes(room)
    )
      return;
    const direct = room.startsWith("D");
    if (direct && (flags.disable_dms || foreign)) return;
    const root = routing.sent.get(JSON.stringify([team, room, ts]));
    const triggers = flags.reaction_triggers;
    const allowed =
      Array.isArray(triggers) && triggers.length
        ? triggers.some((name) => name.replace(/^:|:$/g, "") === reaction)
        : root !== undefined || event.item_user === user;
    if (!allowed) return;
    return {
      id,
      room,
      sender,
      guild: team,
      direct,
      addressed: true,
      thread: root ?? ts,
      text: "reaction:" + (event.type === "reaction_added" ? "add:" : "remove:") + reaction,
    };
  }
  if (event.type !== "message" && event.type !== "app_mention") return;
  const { user: sender, channel: room, ts, thread_ts: thread, text: raw } = event;
  if (
    !identifier(sender) ||
    sender === user ||
    !identifier(room) ||
    !identifier(ts) ||
    typeof raw !== "string" ||
    (event.subtype && event.subtype !== "bot_message") ||
    event.hidden ||
    event.edited ||
    (thread !== undefined && !identifier(thread))
  )
    return;
  const tag = "<@" + user + ">";
  const tagged = raw.includes(tag);
  const bot =
    event.bot_id ||
    event.bot_profile ||
    event.subtype === "bot_message" ||
    (flags && event.app_id && !event.client_msg_id && !flags.api_human_users.includes(sender));
  if (bot && (!flags || flags.allow_bots === "none" || (flags.allow_bots === "mentions" && !tagged))) return;
  const direct = event.channel_type === "im" && room.startsWith("D");
  if ((room.startsWith("D") || event.channel_type === "im") && (!direct || foreign)) return;
  if (flags?.ignored_channels.includes(room) || (direct && flags?.disable_dms)) return;
  if (raw.length > 24000) return;
  const explicit = tagged || !!routing?.patterns.some((pattern) => pattern.test(raw));
  const existing = thread && thread !== ts ? thread : undefined;
  let addressed = explicit;
  if (flags && !direct && !explicit) {
    const free =
      !flags.require_mention_channels.includes(room) &&
      (!flags.require_mention || flags.free_response_channels.includes(room));
    const followup =
      existing && !flags.strict_mention && routing?.active.has(JSON.stringify([team, room, existing]));
    addressed =
      !(flags.ignore_other_user_mentions && /^\s*<@[A-Z0-9]+(?:\|[^>]+)?>/i.test(raw)) &&
      !(existing && flags.thread_require_mention) &&
      (free || !!followup);
  }
  const root =
    existing ??
    (flags && (direct ? flags.dm_top_level_threads_as_sessions : flags.reply_in_thread) ? ts : undefined);
  const text = raw
    .replaceAll(tag, " ")
    .trim()
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
  if (!text) return;
  const bang = flags && text.match(/^!([\w-]+)(?=\s|$)/)?.[1];
  return {
    id: ts,
    room,
    sender,
    text: bang && known.has(bang) ? "/" + text.slice(1) : text,
    guild: team,
    direct,
    addressed,
    ...(root ? { thread: root } : {}),
    ...(flags && (direct || explicit) ? { route: { react: "yes" } } : {}),
    ...(flags?.thread_followup_silence && !direct && !explicit && existing
      ? { route: { allowSilence: "1" } }
      : {}),
  };
}

const known = new Set([...controls.map(([name]) => name), "commands"]);

function commandText(command: string, raw: string, direct: boolean) {
  const value = raw.trim();
  if (command !== "/hermes") return (command + " " + value).trimEnd();
  if (!value) return "/help";
  if (value.startsWith("/")) return value;
  const name = value.split(/\s+/, 1)[0]!;
  if (name === "compact") return "/compress" + value.slice(name.length);
  if (known.has(name)) return "/" + value;
  return direct ? value : "/btw " + value;
}

function slashThread(payload: Record<string, unknown>) {
  const sources = [payload, record(payload.message), record(payload.container)];
  for (const key of ["thread_ts", "message_ts"]) {
    for (const source of sources) {
      const ts = source[key];
      if (typeof ts === "string" && /^\d{1,16}\.\d{1,9}$/.test(ts)) return ts;
    }
  }
}

function session(
  socket: WebSocket,
  receive: Receive,
  signal: AbortSignal,
  user: string,
  team: string,
  routing?: Routing,
): Promise<void> {
  return new Promise((resolve) => {
    let closed = false;
    let alive = false;
    const heartbeat = setInterval(() => {
      if (!alive) return finish();
      alive = false;
      try {
        if ("ping" in socket && typeof socket.ping === "function") socket.ping();
      } catch {
        finish();
      }
    }, 30_000);
    function finish() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      signal.removeEventListener("abort", finish);
      try {
        if ("terminate" in socket && typeof socket.terminate === "function") socket.terminate();
        else socket.close();
      } catch {
        // A failed connection may already have torn down the native socket.
      }
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) return finish();
    socket.addEventListener("pong", () => {
      alive = true;
    });
    socket.onclose = socket.onerror = finish;
    socket.onmessage = ({ data }) => {
      if (closed || signal.aborted || typeof data !== "string" || data.length > 512_000) return;
      try {
        const envelope = record(JSON.parse(data));
        alive = true;
        if (envelope.type === "disconnect") return finish();
        const { envelope_id } = envelope;
        if (!identifier(envelope_id)) return;
        // Acknowledge even unsupported events, before dispatching any model work.
        socket.send(JSON.stringify({ envelope_id }));
        if (routing && envelope.type === "slash_commands") {
          const payload = record(envelope.payload);
          const { channel_id: room, user_id: sender, command, text } = payload;
          // A slash invocation isn't public. Never turn it into a channel post or retain response_url.
          if (
            payload.team_id === team &&
            identifier(room) &&
            /^[DCG][A-Z0-9]+$/.test(room) &&
            !(room.startsWith("D") && routing.flags.disable_dms) &&
            identifier(sender) &&
            sender !== user &&
            !routing.flags.ignored_channels.includes(room) &&
            typeof command === "string" &&
            /^\/[a-z][\w-]*$/.test(command) &&
            typeof text === "string"
          ) {
            const direct = room.startsWith("D");
            const thread = slashThread(payload);
            void receive({
              id: "slash:" + envelope_id,
              room,
              sender,
              guild: team,
              text: commandText(command, text, direct),
              direct,
              ...(thread ? { thread } : {}),
              addressed: true,
            }).catch(finish);
          }
          return;
        }
        if (envelope.type !== "events_api") return;
        const message = incoming(envelope.payload, user, team, routing);
        if (message) void receive(message).catch(finish);
      } catch {
        finish();
      }
    };
  });
}

export function slackClient(request: Requester, connect: (url: string) => WebSocket): Factory {
  return (options, secret) => {
    only(options, ["appTokenEnv", "botTokenEnv", "hermes"]);
    const flags = options.hermes === undefined ? undefined : slackFlags.parse(options.hermes);
    const routing = flags
      ? {
          flags,
          patterns: mentions(flags.mention_patterns),
          active: new Set<string>(),
          sent: new Map<string, string>(),
        }
      : undefined;
    const app = credential(options.appTokenEnv, "SLACK_APP_TOKEN", secret);
    const bot = credential(options.botTokenEnv, "SLACK_BOT_TOKEN", secret);
    async function call(
      method: string,
      token: string,
      body: object,
      signal: AbortSignal,
    ): Promise<Record<string, unknown>> {
      const result = await post(
        new URL("https://slack.com/api/" + method),
        body,
        signal,
        { Authorization: "Bearer " + token },
        request,
      );
      if (result.ok !== true) {
        if (
          method === "chat.postMessage" &&
          Object.hasOwn(body, "blocks") &&
          ["invalid_blocks", "invalid_blocks_format", "too_many_attachments"].includes(String(result.error))
        ) {
          const { blocks: _, ...fallback } = body as Record<string, unknown>;
          return call(method, token, fallback, signal);
        }
        throw new Error("Slack method failed");
      }
      return result;
    }
    function status(m: Message, status: string, signal: AbortSignal) {
      if (!flags?.typing_indicator || !m.thread) return;
      return call(
        "assistant.threads.setStatus",
        bot,
        { channel_id: m.room, thread_ts: m.thread, status },
        signal,
      ).catch(() => {});
    }
    function react(m: Message, name: string, signal: AbortSignal, remove = false) {
      if (!flags?.reactions || !m.route?.react) return;
      return call(
        remove ? "reactions.remove" : "reactions.add",
        bot,
        { channel: m.room, timestamp: m.id, name },
        signal,
      ).catch(() => {});
    }
    async function send(
      room: string,
      thread: string | undefined,
      text: string,
      signal: AbortSignal,
      broadcast = false,
    ) {
      const plain = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      return call(
        "chat.postMessage",
        bot,
        {
          channel: room,
          thread_ts: thread,
          ...(broadcast ? { reply_broadcast: true } : {}),
          text: plain,
          ...(flags?.rich_blocks ? { blocks: blocks(text) } : {}),
          mrkdwn: false,
          parse: "none",
          unfurl_links: flags ? flags.unfurl_links : false,
          unfurl_media: flags ? flags.unfurl_media : false,
        },
        signal,
      );
    }
    return {
      listen: (receive, signal) =>
        listen(signal, async () => {
          const { user_id: user, team_id: team } = await call("auth.test", bot, {}, signal);
          if (!identifier(user) || !identifier(team)) throw new Error("Missing Slack identity");
          const { url } = await call("apps.connections.open", app, {}, signal);
          if (typeof url !== "string" || !/^wss:\/\/[a-z0-9.-]+\.slack\.com\//i.test(url)) {
            throw new Error("Invalid Slack socket");
          }
          signal.throwIfAborted();
          await session(connect(url), receive, signal, user, team, routing);
        }),
      async prepare(m, signal) {
        if (!flags) return m;
        const limited = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
        const jobs = [react(m, "eyes", limited), status(m, flags.typing_status_text, limited)];
        if (m.direct && m.thread === m.id) {
          const target = { channel_id: m.room, thread_ts: m.thread };
          if (flags.assistant_thread_titles)
            jobs.push(
              call(
                "assistant.threads.setTitle",
                bot,
                {
                  ...target,
                  title: Array.from(m.text.split("\n")[0]!).slice(0, 100).join(""),
                },
                limited,
              ).catch(() => {}),
            );
          const rows = flags.suggested_prompts;
          if (rows) {
            const prompts = Array.isArray(rows) ? { prompts: rows } : rows;
            if (prompts.prompts.length)
              jobs.push(
                call("assistant.threads.setSuggestedPrompts", bot, { ...target, ...prompts }, limited).catch(
                  () => {},
                ),
              );
          }
        }
        await Promise.all(jobs);
        return m;
      },
      async finish(m, ok, signal) {
        await Promise.all([
          status(m, "", signal),
          react(m, "eyes", signal, true),
          react(m, ok ? "white_check_mark" : "x", signal),
        ]);
      },
      async sendHome({ id, threadId }, text, signal) {
        await send(id, threadId, text, signal);
      },
      async send(message, text, signal) {
        if (message.id.startsWith("slash:") && !message.direct) {
          await call("chat.postEphemeral", bot, {
            channel: message.room,
            user: message.sender,
            thread_ts: message.thread,
            text: text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
            parse: "none",
          }, signal);
          return;
        }
        const existing = message.thread !== message.id ? message.thread : undefined;
        const thread =
          existing ??
          (flags?.reply_in_thread &&
          !message.id.startsWith("slash:") &&
          flags.reply_to_mode !== "off"
            ? message.id
            : undefined);
        const reply = await send(
          message.room,
          thread,
          text,
          signal,
          !!(thread && flags?.reply_broadcast && !message.direct && !message.chunkIndex),
        );
        if (routing && identifier(reply.ts)) {
          routing.sent.set(JSON.stringify([message.guild, message.room, reply.ts]), thread ?? reply.ts);
          if (routing.sent.size > 2048) routing.sent.delete(routing.sent.keys().next().value!);
        }
        // Only a successful, authorized reply can make a thread active.
        if (routing && thread && !message.direct) {
          const key = JSON.stringify([message.guild, message.room, thread]);
          routing.active.delete(key);
          routing.active.add(key);
          if (routing.active.size > 2048) routing.active.delete(routing.active.keys().next().value!);
        }
      },
    };
  };
}

export const slack: Factory = slackClient(
  (url, init) => fetch(url, init),
  (url) => new WebSocket(url),
);

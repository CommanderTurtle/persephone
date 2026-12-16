import type { Factory, Message } from "../platform.ts";
import { replyChunk, signalFlags } from "./private-settings.ts";
import { content, identifier, listen, only, origin, post, prefix, record } from "./private.ts";

const phone = /^\+[1-9]\d{6,14}$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

type Flags = ReturnType<typeof signalFlags.parse>;
function incoming(raw: string, account: string, mention: string, flags?: Flags): Message | undefined {
  let body;
  try {
    body = record(JSON.parse(raw));
  } catch {
    return;
  }
  if (body.account !== account && (!flags || body.account !== undefined)) return;
  const envelope = record(body.envelope ?? body);
  const sync = !!envelope.syncMessage;
  const data = record(sync ? record(envelope.syncMessage).sentMessage : envelope.dataMessage);
  if (
    envelope.editMessage ||
    data.reaction ||
    data.viewOnce ||
    (flags?.ignore_stories && envelope.storyMessage)
  )
    return;
  const sender = envelope.sourceNumber ?? envelope.sourceUuid ?? envelope.source;
  if (!identifier(sender) || (!phone.test(sender) && !uuid.test(sender))) return;
  if (sync ? !flags || sender !== account : sender === account) return;
  const timestamp = data.timestamp ?? envelope.timestamp;
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0) return;
  const direct = data.groupInfo == null;
  if (sync && direct && (data.destinationNumber ?? data.destination) !== account) return;
  const room = direct ? sender : record(data.groupInfo).groupId;
  if (!identifier(room)) return;
  if (
    flags &&
    !direct &&
    !flags.group_allowed_users.some((id) => id === "*" || id === room || id === "group:" + room)
  )
    return;
  let bodyText = data.message;
  let tagged = false;
  if (flags && !direct && typeof bodyText === "string") {
    const spans = Array.isArray(data.mentions) ? data.mentions.map(record) : [];
    const own = spans.filter((m) => m.number === account ||
      (!!flags.account_uuid && typeof m.uuid === "string" && m.uuid.toLowerCase() === flags.account_uuid.toLowerCase()));
    const starts = new Set(own.map((m) => m.start));
    const unambiguous = spans.length === 1 && own.length === 1 && bodyText.split("\uFFFC").length === 2;
    const cleaned = bodyText.replace(/\uFFFC/g, (s, offset) => starts.has(offset) || unambiguous ? "" : s)
      .replace(new RegExp("@\\" + account + "(?!\\d)", "g"), "");
    const value = flags.account_uuid
      ? cleaned.replace(new RegExp("@" + flags.account_uuid + "(?![\\da-f-])", "gi"), "")
      : cleaned;
    tagged = own.length > 0 || value !== bodyText;
    bodyText = value;
  }
  const message = content(bodyText, mention);
  if (!message) return;
  if (flags && !direct) message.addressed ||= !flags.require_mention || tagged;
  const alt = envelope.sourceUuid;
  const senderAlt = flags && identifier(alt) && alt !== sender && uuid.test(alt) ? alt : undefined;
  return {
    id: sender + ":" + timestamp,
    sender,
    ...(senderAlt ? { senderAlt } : {}),
    room,
    direct,
    ...message,
  };
}

async function events(
  url: URL,
  stop: AbortSignal,
  lastId: string,
  consume: (data: string, id: string) => Promise<void>,
) {
  const idle = new AbortController();
  const signal = AbortSignal.any([stop, idle.signal]);
  const timer = setTimeout(() => idle.abort(), 60_000);
  try {
    const headers = new Headers({ Accept: "text/event-stream" });
    if (lastId) headers.set("Last-Event-ID", lastId);
    const response = await fetch(url, { signal, headers, redirect: "error" });
    if (
      !response.ok ||
      !response.body ||
      !response.headers.get("content-type")?.startsWith("text/event-stream")
    ) {
      throw new Error("Signal events unavailable");
    }
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of response.body) {
      timer.refresh();
      pending += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = /\r?\n\r?\n/.exec(pending))) {
        if (signal.aborted) return;
        if (end.index > 256_000) throw new Error("Signal event too large");
        const frame = pending.slice(0, end.index);
        pending = pending.slice(end.index + end[0].length);
        const data: string[] = [];
        let id = "";
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          if (line.startsWith("id:")) id = line.slice(3).trim();
        }
        if (data.length) await consume(data.join("\n"), id);
      }
      if (pending.length > 256_000) throw new Error("Signal event too large");
    }
  } finally {
    clearTimeout(timer);
    idle.abort();
  }
}

export const signal: Factory = (options) => {
  only(options, ["url", "account", "mention", "hermes"]);
  const flags = options.hermes === undefined ? undefined : signalFlags.parse(options.hermes);
  const base = origin(options.url, 8080);
  const { account } = options;
  if (typeof account !== "string" || !phone.test(account)) throw new Error("Expected Signal E.164 account");
  const mention = flags && options.mention === undefined ? "" : prefix(options.mention);
  const url = new URL("/api/v1/events", base);
  url.searchParams.set("account", account);
  const sent = new Set<number>();
  const sending = new Map<Promise<void>, string>();
  const uncertain = new Map<string, number>();
  const fingerprint = (room: string, text: string) =>
    new Bun.CryptoHasher("sha256").update(room + "\0" + text.trim()).digest("hex");
  type Target = Pick<Message, "direct" | "room">;
  async function rpc(method: string, message: Target, params: object, stop: AbortSignal) {
    const id = crypto.randomUUID();
    const to = message.direct ? { recipient: [message.room] } : { groupId: message.room };
    const reply = await post(
      new URL("/api/v1/rpc", base),
      {
        jsonrpc: "2.0",
        id,
        method,
        params: { account, ...to, ...params },
      },
      stop,
    );
    if (reply.error || reply.id !== id) throw new Error("Signal send failed");
    return record(reply.result);
  }
  function send(message: Target, text: string, stop: AbortSignal, quote = {}) {
    const pending = rpc("send", message, { message: text, ...quote }, stop).then((result) => {
      if (typeof result.timestamp !== "number" || !Number.isSafeInteger(result.timestamp))
        throw new Error("Signal send failed");
      sent.add(result.timestamp);
      if (sent.size > 2048) sent.delete(sent.keys().next().value!);
    });
    sending.set(pending, message.room);
    return pending
      .catch((error) => {
        // The daemon may have sent a message before its acknowledgement was lost.
        if (flags && (message.room === account || !message.direct)) {
          uncertain.set(fingerprint(message.room, text), performance.now() + 60_000);
          if (uncertain.size > 64) uncertain.delete(uncertain.keys().next().value!);
        }
        throw error;
      })
      .finally(() => sending.delete(pending));
  }
  const stamp = (m: Message) => Number(m.id.slice(m.id.lastIndexOf(":") + 1));
  function react(m: Message, emoji: string, stop: AbortSignal) {
    return rpc("sendReaction", m, { emoji, targetAuthor: m.sender, targetTimestamp: stamp(m) }, stop).catch(
      () => {},
    );
  }
  return {
    listen(receive, stop) {
      let lastId = "";
      return listen(stop, () =>
        events(url, stop, lastId, async (data, id) => {
          const message = incoming(data, account, mention, flags);
          let echo = false;
          if (message?.sender === account) {
            // A sync echo can arrive before the matching send response.
            await Promise.allSettled(
              [...sending].filter(([, room]) => room === message.room).map(([job]) => job),
            );
            echo =
              sent.has(stamp(message)) ||
              (uncertain.get(fingerprint(message.room, message.text)) ?? 0) > performance.now();
          }
          if (message && !echo && !stop.aborted) await receive(message);
          if (/^[a-zA-Z0-9._:-]{1,128}$/.test(id)) lastId = id;
        }),
      );
    },
    async prepare(m, stop) {
      if (!flags) return m;
      const limited = AbortSignal.any([stop, AbortSignal.timeout(3000)]);
      await Promise.all([
        flags.typing_indicator && rpc("sendTyping", m, {}, limited).catch(() => {}),
        flags.reactions && react(m, "👀", limited),
      ]);
      return m;
    },
    async finish(m, ok, stop) {
      if (!flags) return;
      await Promise.all([
        flags.typing_indicator && rpc("sendTyping", m, { stop: true }, stop).catch(() => {}),
        flags.reactions && react(m, ok ? "✅" : "❌", stop),
      ]);
    },
    async sendHome({ id, threadId }, text, stop) {
      const direct = !id.startsWith("group:");
      const room = direct ? id : id.slice(6);
      if (threadId || !identifier(room) || (direct && !phone.test(room) && !uuid.test(room)))
        throw new Error("Invalid Signal home destination");
      await send({ room, direct }, text, stop);
    },
    send(m, text, stop) {
      const quote =
        flags && replyChunk(flags.reply_to_mode, m.chunkIndex)
          ? { quoteTimestamp: stamp(m), quoteAuthor: m.sender, quoteMessage: m.text }
          : {};
      return send(m, text, stop, quote);
    },
  };
};

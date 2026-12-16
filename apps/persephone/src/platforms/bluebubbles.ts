import { timingSafeEqual } from "node:crypto";
import type { Factory, Message, Receive } from "../platform.ts";
import { bubblesFlags, mentions, replyChunk } from "./private-settings.ts";
import {
  content,
  credential,
  identifier,
  listen,
  only,
  origin,
  requestJson,
  prefix,
  record,
} from "./private.ts";

const chat = /^(?:iMessage|any);[-+];[^;]+$/;

function plainMessage(text: string) {
  const block = (s: string) => s.trimEnd() + "\n\n";
  const cell = (s: string) => s + "\t";
  const link = (label: string, url: string) =>
    label && label !== url ? label + " " + url : url || label;
  const value = Bun.markdown.render(text, {
    heading: block,
    paragraph: block,
    code: block,
    list: block,
    listItem: (s, m) => (m.ordered ? (m.start ?? 1) + m.index + ". " : "• ") + s.trimEnd() + "\n",
    hr: () => "—\n\n",
    table: block,
    tr: (s) => s.trimEnd() + "\n",
    th: cell,
    td: cell,
    link: (s, m) => link(s, m.href),
    image: (s, m) => link(s, m.src),
  }).trim();
  return value && value.length <= 4000 ? value : text;
}

function incoming(row: Record<string, unknown>, mention: string, patterns?: RegExp[]): Message | undefined {
  if (
    row.isFromMe !== false ||
    row.isSystemMessage ||
    row.isServiceMessage ||
    row.isAutoReply ||
    row.associatedMessageType ||
    row.dateRetracted ||
    row.dateEdited
  )
    return;
  const { guid: id, chats } = row;
  if (!identifier(id) || !Array.isArray(chats) || chats.length !== 1) return;
  const { address: sender, service } = record(row.handle);
  const { guid: room, style } = record(chats[0]);
  if (!identifier(sender) || !identifier(room)) return;
  // Newer Macs can use "any" for a merged conversation. Never accept SMS as iMessage.
  if (service !== "iMessage" || !chat.test(room)) return;
  const direct = room.includes(";-;");
  if (direct && room.split(";")[2] !== sender) return;
  if (style != null && style !== (direct ? 45 : 43)) return;
  if (typeof row.text !== "string" || row.text.length > 24000) return;
  const message = content(row.text, mention);
  if (message && !direct && patterns) {
    message.addressed ||= !patterns.length;
    for (const regex of patterns) {
      if (!regex.test(message.text)) continue;
      message.text = message.text.replace(regex, "").replace(/ {2,}/g, " ").trim();
      message.addressed = true;
      break;
    }
    if (!message.text) return;
  }
  if (message) return { id, room, sender, direct, ...message };
}

function webhookRow(raw: string) {
  if (!raw.trimStart().startsWith("{")) {
    const form = new URLSearchParams(raw);
    raw = form.get("payload") ?? form.get("data") ?? form.get("message") ?? "{}";
  }
  const body = record(JSON.parse(raw));
  const event = body.type ?? body.event;
  if (event && event !== "new-message" && event !== "updated-message" && event !== "message") return {};
  const data = record(body.data ?? body.message ?? body);
  const row = typeof data.message === "object" ? record(data.message) : data;
  const guid = row.chatGuid ?? row.chat_guid ?? body.chatGuid ?? body.chat_guid;
  const handle = record(row.handle);
  const chats = row.chats ?? [{ guid }];
  const room = Array.isArray(chats) ? record(chats[0]).guid : undefined;
  if (guid !== undefined && guid !== room) return {};
  return {
    ...row,
    chats,
    guid: row.guid ?? row.messageGuid ?? row.id,
    isFromMe: row.isFromMe ?? row.fromMe ?? row.is_from_me,
    text: row.text ?? row.message ?? row.body,
    handle: {
      address: handle.address ?? row.sender ?? row.from ?? row.address,
      service:
        handle.service ??
        row.service ??
        (identifier(room) && room.startsWith("iMessage;") ? "iMessage" : undefined),
    },
  };
}

export const bluebubbles: Factory = (options, secret) => {
  only(options, ["url", "passwordEnv", "pollMs", "mention", "hermes"]);
  const flags = options.hermes === undefined ? undefined : bubblesFlags.parse(options.hermes);
  const base = origin(options.url, 1234);
  const local = ["127.0.0.1", "[::1]"].includes(new URL(base).hostname);
  const webhook = flags && (flags.inbound ?? (local ? "webhook" : "poll")) === "webhook";
  if (webhook && !local)
    throw new Error("BlueBubbles automatic webhooks require a local server; use poll for remote delivery");
  const patterns = flags ? mentions(flags.require_mention ? flags.mention_patterns : []) : undefined;
  if (flags?.require_mention && !patterns?.length) throw new Error("Expected BlueBubbles mention_patterns");
  const mention = flags && options.mention === undefined ? "" : prefix(options.mention);
  const pollMs = options.pollMs === undefined ? 3000 : options.pollMs;
  if (typeof pollMs !== "number" || !Number.isInteger(pollMs) || pollMs < 1000 || pollMs > 60_000) {
    throw new Error("Expected pollMs between 1000 and 60000");
  }
  const password = credential(options.passwordEnv, "BLUEBUBBLES_PASSWORD", secret);
  async function api(
    path: string,
    body: object | undefined,
    signal: AbortSignal,
    method: "GET" | "POST" | "DELETE" = "POST",
  ) {
    const url = new URL("/api/v1/" + path, base);
    url.searchParams.set("password", password);
    const result = await requestJson(url, method, body, signal);
    if (typeof result.status !== "number" || result.status < 200 || result.status >= 300 || result.error)
      throw new Error("BlueBubbles request failed");
    return result.data;
  }
  let helper = false;
  let nextProbe = 0;
  async function probe(signal: AbortSignal) {
    if (!flags || performance.now() < nextProbe) return;
    nextProbe = performance.now() + 60_000;
    const info = record(
      await api("server/info", undefined, AbortSignal.any([signal, AbortSignal.timeout(3000)]), "GET").catch(
        () => undefined,
      ),
    );
    helper = info.private_api === true && info.helper_connected === true;
  }
  async function runWebhook(receive: Receive, signal: AbortSignal) {
    if (!flags) throw new Error("Missing webhook settings");
    const hostname = flags.webhook_host === "localhost" ? "127.0.0.1" : flags.webhook_host;
    const path = "/" + flags.webhook_path.replace(/^\//, "");
    signal.throwIfAborted();
    const server = Bun.serve({
      hostname,
      port: flags.webhook_port,
      maxRequestBodySize: 1_048_576,
      development: false,
      async fetch(req) {
        if (signal.aborted) return new Response(null, { status: 503 });
        const url = new URL(req.url);
        if (req.method !== "POST" || url.pathname !== path) return new Response(null, { status: 404 });
        const key =
          url.searchParams.get("password") ??
          url.searchParams.get("guid") ??
          req.headers.get("x-password") ??
          req.headers.get("x-guid") ??
          req.headers.get("x-bluebubbles-guid") ??
          "";
        if (
          Buffer.byteLength(key) !== Buffer.byteLength(password) ||
          !timingSafeEqual(Buffer.from(key), Buffer.from(password))
        )
          return new Response(null, { status: 401 });
        try {
          const m = incoming(webhookRow(await req.text()), mention, patterns);
          if (m && !signal.aborted) await receive(m);
          return Response.json({ ok: true });
        } catch {
          return new Response(null, { status: 400 });
        }
      },
    });
    const url = new URL(path, server.url);
    url.searchParams.set("password", password);
    async function registrations(stop: AbortSignal) {
      const rows = await api("webhook", undefined, stop, "GET");
      if (!Array.isArray(rows)) throw new Error("Invalid BlueBubbles registrations");
      return rows.map(record).filter((row) => row.url === url.href);
    }
    let created = false;
    try {
      // Always re-read registration before a write (including after an ambiguous network failure).
      await listen(
        signal,
        async () => {
          await probe(signal);
          if (!(await registrations(signal)).length) {
            await api("webhook", { url: url.href, events: ["new-message", "updated-message"] }, signal);
            created = true;
          }
        },
        60_000,
      );
    } finally {
      if (created) {
        const stop = AbortSignal.timeout(3000);
        for (const row of await registrations(stop).catch(() => [])) {
          if (/^[0-9]+$/.test(String(row.id)))
            await api("webhook/" + row.id, undefined, stop, "DELETE").catch(() => {});
        }
      }
      await server.stop(true);
    }
  }
  async function send(room: string, text: string, signal: AbortSignal, reply?: string) {
    const parts = flags ? plainMessage(text).trim().split(/\n\s*\n/) : [text];
    for (const part of parts) {
      const result = await api(
        "message/text",
        {
          chatGuid: room,
          tempGuid: crypto.randomUUID(),
          message: part,
          ...(helper && reply
            ? { method: "private-api", selectedMessageGuid: reply, partIndex: 0 }
            : { method: "apple-script" }),
        },
        signal,
      );
      if (!result || record(result).error) throw new Error("BlueBubbles send failed");
    }
  }
  async function action(m: Message, path: string, signal: AbortSignal, method: "POST" | "DELETE" = "POST") {
    await api("chat/" + encodeURIComponent(m.room) + "/" + path, undefined, signal, method).catch(() => {});
  }
  return {
    async listen(receive, signal) {
      if (webhook) return runWebhook(receive, signal);
      // Page a fixed interval oldest first. iCloud can sync a message to the Mac
      // after we've already polled past its creation time. Keep only recent GUIDs.
      const startup = Date.now();
      const seen = new Map<string, number>();
      let after = startup - 1;
      return listen(
        signal,
        async () => {
          await probe(signal);
          const before = Date.now();
          if (before <= after) return;
          const limit = 100;
          let offset = 0;
          let previousLast: unknown;
          while (!signal.aborted) {
            const rows = await api(
              "message/query",
              {
                with: ["chats", "handle"],
                after,
                before,
                offset,
                limit,
                sort: "ASC",
              },
              signal,
            );
            if (!Array.isArray(rows) || rows.length > limit) throw new Error("Invalid BlueBubbles page");
            if (rows.length === limit) {
              const last = record(rows.at(-1)).guid;
              if (!identifier(last) || last === previousLast) throw new Error("Stalled BlueBubbles page");
              previousLast = last;
            }
            for (const raw of rows) {
              if (signal.aborted) return;
              const row = record(raw);
              const time = row.dateCreated;
              if (
                typeof time !== "number" ||
                !Number.isSafeInteger(time) ||
                time < startup ||
                time < after ||
                time > before
              )
                continue;
              const message = incoming(row, mention, patterns);
              if (!message || seen.has(message.id)) continue;
              await receive(message);
              seen.set(message.id, time);
              if (seen.size > 4096) seen.delete(seen.keys().next().value!);
            }
            if (rows.length < limit) break;
            offset += rows.length;
          }
          after = Math.max(startup - 1, before - 60_000);
          for (const [id, time] of seen) if (time < after) seen.delete(id);
        },
        pollMs,
      );
    },
    async prepare(m, signal) {
      if (helper && flags) {
        const stop = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
        await Promise.all([
          flags.send_read_receipts && action(m, "read", stop),
          flags.typing_indicator && action(m, "typing", stop),
        ]);
      }
      return m;
    },
    async finish(m, _ok, signal) {
      if (helper && flags?.typing_indicator) await action(m, "typing", signal, "DELETE");
    },
    async sendHome({ id, threadId }, text, signal) {
      if (threadId || !identifier(id)) throw new Error("Invalid BlueBubbles home channel");
      if (chat.test(id)) return send(id, text, signal);
      const rows = await api("chat/query", { limit: 100, offset: 0 }, signal);
      if (Array.isArray(rows)) {
        for (const raw of rows) {
          const row = record(raw);
          const guid = row.guid ?? row.chatGuid;
          if (
            (row.chatIdentifier ?? row.identifier) === id &&
            identifier(guid) &&
            chat.test(guid) &&
            guid.includes(";-;") &&
            guid.split(";")[2] === id
          )
            return send(guid, text, signal);
        }
      }
      throw new Error("BlueBubbles home chat not found; use its exact chat GUID");
    },
    send(m, text, signal) {
      return send(
        m.room,
        text,
        signal,
        flags && replyChunk(flags.reply_to_mode, m.chunkIndex) ? m.id : undefined,
      );
    },
  };
};

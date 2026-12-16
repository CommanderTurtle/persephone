import type { Factory, Message } from "../platform.ts";
import { credential, record as fields } from "./private.ts";
import { replyChunk } from "./private-settings.ts";
import { isUuid, teamsOptions, teamsService as service } from "./teams-settings.ts";

const issuer = "https://api.botframework.com";
const discovery = "https://login.botframework.com/v1/.well-known/";
const maxBytes = 256 * 1024;

type Http = (url: string, init: RequestInit) => Promise<Response>;
type Fields = Record<string, unknown>;

const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

async function signingKeys(http: Http, stop: AbortSignal) {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(5000)]);
  const metadata = await jsonBody(await microsoft(http, discovery + "openidconfiguration", signal), signal);
  const algorithms = metadata.id_token_signing_alg_values_supported;
  if (
    metadata.issuer !== issuer ||
    metadata.jwks_uri !== discovery + "keys" ||
    !Array.isArray(algorithms) ||
    !algorithms.includes("RS256")
  ) {
    throw new Error("Unexpected Teams OpenID metadata");
  }
  const { keys } = await jsonBody(await microsoft(http, discovery + "keys", signal), signal);
  if (!Array.isArray(keys) || keys.length > 128) throw new Error("Invalid signing keys");
  const trusted = new Map<string, CryptoKey>();
  for (const entry of keys) {
    const { kid, kty, n, e, endorsements, alg, use } = fields(entry);
    if (
      !id(kid) ||
      kty !== "RSA" ||
      typeof n !== "string" ||
      typeof e !== "string" ||
      (alg !== undefined && alg !== "RS256") ||
      (use !== undefined && use !== "sig") ||
      !Array.isArray(endorsements) ||
      !endorsements.includes("msteams")
    )
      continue;
    trusted.set(kid, await crypto.subtle.importKey("jwk", { kty, n, e }, rsa, false, ["verify"]));
  }
  return trusted;
}

function keyCache(http: Http, stop: AbortSignal) {
  let keys = new Map<string, CryptoKey>();
  let expires = 0;
  let retry = 0;
  let pending: Promise<void> | undefined;
  return async (kid: string) => {
    const now = performance.now();
    if (now < expires && keys.has(kid)) return keys.get(kid);
    // Coalesce refreshes and limit misses: kid comes from unverified input.
    if (!pending && now >= retry) {
      retry = now + 30_000;
      pending = signingKeys(http, stop)
        .then((updated) => {
          keys = updated;
          expires = performance.now() + 6 * 60 * 60_000;
        })
        .finally(() => {
          pending = undefined;
        });
    }
    await pending;
    return performance.now() < expires ? keys.get(kid) : undefined;
  };
}

function decode(part: string) {
  const bytes = Buffer.from(part, "base64url");
  if (bytes.toString("base64url") !== part) throw new Error("Invalid JWT encoding");
  return fields(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}

function id(value: unknown): value is string {
  return (
    typeof value === "string" && /^[a-zA-Z0-9:_@.=;-]{1,512}$/.test(value) && value !== "." && value !== ".."
  );
}

async function jsonBody(source: Request | Response, signal: AbortSignal): Promise<Fields> {
  if (!source.body) throw new Error("Empty body");
  const reader = source.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        cancel();
        throw new Error("Oversize body");
      }
      chunks.push(value);
    }
    signal.throwIfAborted();
    return fields(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

class Rejected extends Error {
  constructor(readonly status: number) {
    super("Teams request failed");
  }
}

async function microsoft(http: Http, url: string, signal: AbortSignal, init?: RequestInit) {
  signal.throwIfAborted();
  const response = await http(url, { ...init, signal, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Rejected(response.status);
  }
  return response;
}

async function verify(header: string, appId: string, keyFor: ReturnType<typeof keyCache>) {
  if (header.length > 16_384) return;
  const [, head, body, signature] = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/i.exec(header) ?? [];
  if (!head || !body || !signature) return;
  const { alg, kid, crit } = decode(head);
  if (alg !== "RS256" || !id(kid) || crit !== undefined) return;
  const { iss, aud, nbf, exp, serviceurl, serviceUrl } = decode(body);
  // Microsoft SDKs call the claim serviceurl; the REST specification uses serviceUrl.
  const url = serviceurl ?? serviceUrl;
  if (
    iss !== issuer ||
    aud !== appId ||
    !service(url) ||
    (serviceUrl !== undefined && serviceUrl !== url) ||
    typeof nbf !== "number" ||
    typeof exp !== "number" ||
    !Number.isSafeInteger(nbf) ||
    !Number.isSafeInteger(exp) ||
    nbf > Date.now() / 1000 ||
    exp <= Date.now() / 1000
  )
    return;
  const key = await keyFor(kid);
  const bytes = Buffer.from(signature, "base64url");
  if (!key || signature !== bytes.toString("base64url")) return;
  if (
    (await crypto.subtle.verify(rsa, key, bytes, Buffer.from(head + "." + body))) &&
    Date.now() / 1000 < exp
  )
    return url;
}

function message(activity: Fields, appId: string, tenantId: string, serviceUrl: string): Message | undefined {
  const { id: activityId, text, entities } = activity;
  const { id: conversationId, conversationType: type } = fields(activity.conversation);
  const { id: userId, aadObjectId: sender, role } = fields(activity.from);
  const isBot = (value: unknown) =>
    typeof value === "string" && [appId, "28:" + appId].includes(value.toLowerCase());
  if (
    activity.type !== "message" ||
    typeof text !== "string" ||
    !text.trim() ||
    !id(activityId) ||
    !id(conversationId) ||
    !id(userId) ||
    !isUuid(sender) ||
    !isBot(fields(activity.recipient).id) ||
    isBot(userId) ||
    role === "bot" ||
    (type !== "personal" && type !== "groupChat" && type !== "groupchat" && type !== "channel")
  )
    return;
  const direct = type === "personal";
  const channel = fields(fields(activity.channelData).channel).id;
  if (direct && (fields(activity.conversation).isGroup === true || channel !== undefined)) return;
  const mention =
    Array.isArray(entities) &&
    entities.find(
      (entity) => fields(entity).type === "mention" && isBot(fields(fields(entity).mentioned).id),
    );
  const markup = fields(mention).text;
  const prompt = (
    typeof markup === "string" && /^<at>[^<]+<\/at>$/.test(markup) ? text.replace(markup, "") : text
  ).trim();
  if (!prompt) return;

  const result: Message = {
    room: conversationId,
    sender: sender.toLowerCase(),
    guild: tenantId,
    id: activityId,
    text: prompt,
    direct,
    addressed: direct || Boolean(mention),
    route: { serviceUrl, conversationId, userId },
  };
  if (type === "channel") {
    if (!id(channel) || conversationId.replace(/;messageid=[^;]+$/, "") !== channel) return;
    result.room = channel;
    result.thread =
      /;messageid=([^;]+)$/.exec(conversationId)?.[1] ??
      (id(activity.replyToId) ? activity.replyToId : activityId);
  }
  return result;
}

function status(code: number) {
  return new Response(null, { status: code, headers: { "cache-control": "no-store" } });
}

function inTenant(activity: Fields, tenantId: string) {
  const tenants = [
    fields(activity.conversation).tenantId,
    fields(fields(activity.channelData).tenant).id,
  ].filter((value) => value !== undefined);
  return tenants.length > 0 && tenants.every((value) => isUuid(value) && value.toLowerCase() === tenantId);
}

export function teamsConnector(http: Http): Factory {
  return (options, secret) => {
    const {
      appId,
      tenantId,
      clientSecretEnv,
      port,
      host,
      requireMention,
      serviceUrl: homeService,
      replyToMode,
      typingIndicator,
      textFormat,
    } = teamsOptions(options);
    const password = credential(clientSecretEnv, "PERSEPHONE_TEAMS_CLIENT_SECRET", secret);
    let token: { value: string; expires: number } | undefined;
    const sent = new Set<string>();
    const receipt = (source: Message, messageId: string) =>
      JSON.stringify([source.room, source.thread, messageId]);

    async function deliver(
      serviceUrl: string,
      conversationId: string,
      text: string | undefined,
      stop: AbortSignal,
      replyTo?: string,
      source?: Message,
    ) {
      if (text !== undefined && (!text.trim() || text.length > 16_000)) throw new Error("Invalid Teams message");
      const signal = AbortSignal.any([stop, AbortSignal.timeout(12_000)]);
      try {
        if (!token || token.expires <= performance.now()) {
          const url = "https://login.microsoftonline.com/" + tenantId + "/oauth2/v2.0/token";
          const auth = await microsoft(http, url, signal, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "client_credentials",
              client_id: appId,
              client_secret: password,
              scope: issuer + "/.default",
            }),
          });
          const { access_token, expires_in, token_type } = await jsonBody(auth, signal);
          if (
            token_type !== "Bearer" ||
            typeof access_token !== "string" ||
            !/^[\w.+/=-]{1,16384}$/.test(access_token) ||
            typeof expires_in !== "number" ||
            !Number.isFinite(expires_in) ||
            expires_in <= 0
          )
            throw new Error("Invalid token");
          token = {
            value: access_token,
            expires: performance.now() + (Math.min(expires_in, 3600) - 90) * 1000,
          };
        }
        const url =
          serviceUrl.replace(/\/$/, "") +
          "/v3/conversations/" +
          encodeURIComponent(conversationId) +
          "/activities";
        const access = token.value;
        const post = (target?: string) =>
          microsoft(http, target ? url + "/" + encodeURIComponent(target) : url, signal, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + access },
            body: JSON.stringify({
              ...(text === undefined ? { type: "typing" } : { type: "message", textFormat, text }),
              replyToId: target,
              conversation: { id: conversationId, tenantId },
              from: { id: "28:" + appId },
              recipient: source ? { id: source.route?.userId } : undefined,
            }),
          });
        let response: Response;
        try {
          response = await post(replyTo);
        } catch (error) {
          // Group chats can explicitly reject threaded sends. Never retry an ambiguous delivery.
          if (
            !(
              error instanceof Rejected &&
              error.status === 400 &&
              replyTo &&
              source &&
              !source.direct &&
              !source.thread
            )
          )
            throw error;
          response = await post();
        }
        if (text !== undefined && options.requireMention === true && source && !source.direct) {
          // A successful send with an absent or unreadable receipt is still a successful send.
          const result = await jsonBody(response, signal).catch(() => undefined);
          if (id(result?.id)) {
            if (sent.size >= 500) sent.delete(sent.values().next().value!);
            sent.add(receipt(source, result.id));
          }
        } else await response.body?.cancel();
      } catch {
        token = undefined;
        throw new Error("Teams delivery failed");
      }
    }

    function replyRoute(source: Message) {
      const { serviceUrl, conversationId, userId } = source.route ?? {};
      if (
        source.guild !== tenantId ||
        !service(serviceUrl) ||
        !id(conversationId) ||
        (conversationId !== source.room && conversationId !== source.room + ";messageid=" + source.thread) ||
        !id(userId) ||
        !id(source.id)
      ) throw new Error("Invalid Teams reply");
      return { serviceUrl, conversationId };
    }

    return {
      async listen(receive, stop) {
        if (stop.aborted) return;
        const keyFor = keyCache(http, stop);
        let pending = 0;
        const server = Bun.serve({
          hostname: host,
          port,
          maxRequestBodySize: maxBytes,
          idleTimeout: 10,
          development: false,
          error() {
            return status(500);
          },
          async fetch(request) {
            const url = new URL(request.url);
            if (request.method === "GET" && url.pathname === "/health" && !url.search)
              return new Response("ok", { headers: { "cache-control": "no-store" } });
            if (url.pathname !== "/api/messages" || url.search) return status(404);
            if (request.method !== "POST") return status(405);
            if (request.headers.has("origin") || request.headers.has("sec-fetch-site")) return status(403);
            if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? ""))
              return status(415);
            if (stop.aborted || pending >= 8) return status(503);
            pending++;
            try {
              const signal = AbortSignal.any([stop, request.signal, AbortSignal.timeout(10_000)]);
              const serviceUrl = await verify(
                request.headers.get("authorization") ?? "",
                appId,
                keyFor,
              ).catch(() => undefined);
              if (!serviceUrl) return status(401);
              const activity = await jsonBody(request, signal).catch(() => undefined);
              if (!activity) return status(400);
              if (
                activity.serviceUrl !== serviceUrl ||
                activity.channelId !== "msteams" ||
                !inTenant(activity, tenantId)
              )
                return status(403);
              const incoming = message(activity, appId, tenantId, serviceUrl);
              if (signal.aborted) return status(503);
              if (incoming) {
                const reply = activity.replyToId;
                incoming.addressed ||= !requireMention || (id(reply) && sent.has(receipt(incoming, reply)));
                await receive(incoming);
              }
              return status(200);
            } catch {
              return status(503);
            } finally {
              pending--;
            }
          },
        });
        await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
        await server.stop(true);
      },

      async prepare(source, stop) {
        if (typingIndicator) {
          const { serviceUrl, conversationId } = replyRoute(source);
          const signal = AbortSignal.any([stop, AbortSignal.timeout(2500)]);
          await deliver(serviceUrl, conversationId, undefined, signal, undefined, source).catch(() => {});
        }
        return source;
      },
      async send(source, text, stop) {
        const { serviceUrl, conversationId } = replyRoute(source);
        if (!text.trim() || text.length > 16_000) throw new Error("Invalid Teams reply");
        const threaded = replyChunk(replyToMode, source.chunkIndex);
        await deliver(serviceUrl, conversationId, text, stop, threaded ? source.id : undefined, source);
      },

      async sendHome({ id: destination, threadId }, text, stop) {
        if (!id(destination) || (threadId !== undefined && !id(threadId)))
          throw new Error("Invalid Teams destination");
        await deliver(homeService, destination, text, stop, threadId);
      },
    };
  };
}

export const teams: Factory = teamsConnector(fetch);

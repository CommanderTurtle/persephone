import { setTimeout as sleep } from "node:timers/promises";
import type { Options, Secret } from "../platform.ts";

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\s\0]/u.test(value);
}

export function only(options: Options, allowed: string[]): void {
  if (Object.keys(options).some((key) => !allowed.includes(key))) {
    throw new Error("Unknown messaging option");
  }
}

export function credential(value: unknown, fallback: string, secret: Secret): string {
  const name = value === undefined ? fallback : value;
  if (typeof name !== "string" || !/^[A-Z_][A-Z_0-9]{0,127}$/.test(name)) {
    throw new Error("Expected an environment variable name");
  }
  const result = secret(name);
  if (!result?.trim() || /[\r\n\0]/.test(result)) throw new Error("Missing or invalid messaging secret");
  return result;
}

export function origin(value: unknown, port: number): string {
  if (value === undefined) return "http://127.0.0.1:" + port;
  if (typeof value === "string" && URL.canParse(value)) {
    const url = new URL(value);
    if (url.hostname === "localhost" && value.replace(/\/$/, "") === url.origin && url.protocol === "http:") {
      url.hostname = "127.0.0.1";
      return url.origin;
    }
    const local = ["127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol === "https:" || (local && url.protocol === "http:")) &&
      (value === url.origin || value === url.origin + "/")
    )
      return url.origin;
  }
  throw new Error("Expected an HTTPS or loopback HTTP origin without credentials, path or query");
}

export function prefix(value: unknown): string {
  if (value === undefined) return "@persephone";
  if (!identifier(value) || value.length > 64) throw new Error("Invalid mention");
  return value;
}

export function content(input: unknown, mention: string) {
  if (typeof input !== "string") return;
  const trimmed = input.trim();
  const addressed = trimmed.startsWith(mention) && /^\s|^$/.test(trimmed.slice(mention.length));
  const text = addressed ? trimmed.slice(mention.length).trimStart() : trimmed;
  if (text) return { addressed, text };
}

const maxBytes = 2 * 1024 * 1024;
export type Requester = (url: URL, init: RequestInit) => Promise<Response>;

class RateLimit extends Error {
  constructor(readonly ms: number) {
    super("Messaging rate limit");
  }
}

/** Never propagate a URL, response body, request or upstream exception to the caller. */
export async function post(
  url: URL,
  payload: object,
  signal: AbortSignal,
  headers: Record<string, string> = {},
  request: Requester = fetch,
): Promise<Record<string, unknown>> {
  return requestJson(url, "POST", payload, signal, headers, request);
}

export async function requestJson(
  url: URL,
  method: "GET" | "POST" | "DELETE",
  payload: object | undefined,
  signal: AbortSignal,
  headers: Record<string, string> = {},
  request: Requester = fetch,
): Promise<Record<string, unknown>> {
  try {
    signal.throwIfAborted();
    const response = await request(url, {
      method,
      headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    if (response.status === 204 && method === "DELETE") return { status: 204 };
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      const seconds = Number(response.headers.get("Retry-After"));
      if (response.status === 429 && seconds > 0) throw new RateLimit(Math.min(seconds, 300) * 1000);
      throw new Error();
    }
    const decoder = new TextDecoder();
    let bytes = 0;
    let raw = "";
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error();
      raw += decoder.decode(chunk, { stream: true });
    }
    return record(JSON.parse(raw + decoder.decode()));
  } catch (error) {
    if (error instanceof RateLimit) throw error;
    // The bare sentence says something in the local chain refused; the reason says which half — a
    // refused port, an expired deadline, a body that is not the JSON promised. It rides in the message
    // because every caller prints the message, and in `cause` because a caller that wants the original
    // error should not have to parse prose to get it.
    const why = error instanceof Error ? error.message : String(error);
    throw new Error("Messaging request failed" + (why ? ": " + why : ""), { cause: error });
  }
}

/** Retry only idempotent reads / connection setup. A failed send might already be delivered. */
export async function listen(
  signal: AbortSignal,
  attempt: () => Promise<void>,
  pollMs?: number,
): Promise<void> {
  let backoff = 1000;
  while (!signal.aborted) {
    const start = performance.now();
    let delay = 0;
    try {
      await attempt();
      delay = pollMs ?? 0;
    } catch (error) {
      if (error instanceof RateLimit) delay = error.ms;
    }
    if (signal.aborted) return;
    if (delay || performance.now() - start > 30_000) backoff = 1000;
    if (!delay) {
      delay = Math.floor(backoff * (0.5 + Math.random() / 2));
      backoff = Math.min(backoff * 2, 30_000);
    }
    await sleep(delay, undefined, { signal }).catch(() => {});
  }
}

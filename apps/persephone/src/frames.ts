import type { Readable } from "node:stream";

type Frame = Record<string, unknown>;
export const physical = 1024 * 1024;
const logical = 64 * physical;

function decode(bytes: Buffer): Frame {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!value || typeof value !== "object" || Array.isArray(value) || !("type" in value))
    throw new Error("Invalid RPC frame");
  return value as Frame;
}

export async function* frames(stream: Readable) {
  let pending = Buffer.alloc(0);
  let parts: { id: string; size: number; count: number; chunks: Buffer[]; received: number } | undefined;
  for await (const bytes of stream) {
    let rest = Buffer.concat([pending, bytes]);
    for (;;) {
      const end = rest.indexOf(10);
      if ((end < 0 ? rest.length : end) >= physical) throw new Error("Oversized RPC frame");
      if (end < 0) break;
      const event = decode(rest.subarray(0, end));
      rest = rest.subarray(end + 1);
      if (event.type !== "rpc_chunk") {
        if (parts) throw new Error("Interrupted RPC frame");
        yield event;
        continue;
      }
      const { chunkId: id, index, count, byteLength: size, data } = event;
      if (
        typeof id !== "string" ||
        !id ||
        typeof count !== "number" ||
        !Number.isInteger(count) ||
        count < 1 ||
        count > 4096 ||
        typeof size !== "number" ||
        !Number.isInteger(size) ||
        size < 1 ||
        size > logical ||
        typeof data !== "string" ||
        !data
      )
        throw new Error("Bad RPC chunk header");
      parts ??= { id, count, size, chunks: [], received: 0 };
      const chunk = Buffer.from(data, "base64");
      if (
        parts.id !== id ||
        parts.count !== count ||
        parts.size !== size ||
        index !== parts.chunks.length ||
        chunk.toString("base64") !== data ||
        parts.received + chunk.length > size
      )
        throw new Error("Invalid RPC chunk");
      parts.chunks.push(chunk);
      parts.received += chunk.length;
      if (parts.chunks.length !== count) continue;
      if (parts.received !== size) throw new Error("Incomplete RPC chunk");
      const complete = decode(Buffer.concat(parts.chunks));
      parts = undefined;
      if (complete.type === "rpc_chunk") throw new Error("Nested RPC chunk");
      yield complete;
    }
    pending = rest;
  }
  if (pending.length || parts) throw new Error("Truncated RPC output");
}

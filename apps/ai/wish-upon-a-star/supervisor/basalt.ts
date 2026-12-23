// SPDX-License-Identifier: AGPL-3.0-only
import { request } from "node:http";
import { z } from "zod";
import type { SupervisorConfig } from "./config.ts";

// /status describes only the newest request. /v1/status includes admission,
// preemption and model swaps; /metrics folds in all replicas and router turns.
const zero = z.literal(0);
const router = z.object({
  swap: z.null(),
  paused: z.literal(false).optional(),
  queue_limits: z.object({ waiting: zero }).optional(),
  models: z
    .array(
      z.object({
        status: z.object({ value: z.enum(["loaded", "unloaded"]) }),
        running: zero.optional(),
        queued: zero.optional(),
      }),
    )
    .min(1),
});
const status = router.extend({
  service: z.literal("basalt"),
  loading: z.literal(false),
  external_sleep: z.literal(false),
  vram: z.object({ pending: z.null() }),
  activity: z.object({ in_flight: zero }),
  concurrency: z.object({ running: zero, queued: zero, preempted: zero }),
});
const inactive = z.enum(["idle", "unloaded", "asleep"]);
// The single-engine pin predates router fields. Identify its positive schema
// separately so a busy or incomplete current router can never fall back to it.
const absent = z.never().optional();
const single = {
  models: absent,
  swap: absent,
  paused: absent,
  queue_limits: absent,
  replicas: absent,
};
const singleStatus = z.object({
  ...single,
  service: z.literal("basalt"),
  model: z.string().min(1),
  loaded: z.boolean(),
  loading: z.literal(false),
  external_sleep: absent,
  activity: z.object({ in_flight: zero }),
  concurrency: z.strictObject({ serving: z.int().positive(), requested: z.int().positive() }),
  vram: z.object({ elastic: z.boolean(), pending: absent }),
});
const singleMetrics = z.object({
  ...single,
  engine: z.object({ model: z.string() }),
  live: z.object({
    state: inactive,
    queued: zero,
    queue: z.array(z.unknown()).max(0),
    slots: z.object({ active: zero, queue_depth: zero }),
    models: absent,
    preempted: absent,
  }),
});
const metrics = router.extend({
  live: z.object({
    state: inactive,
    queued: zero,
    queue: z.array(z.unknown()).max(0),
    slots: z.object({ active: zero, queue_depth: zero }),
    preempted: zero.nullable(),
    models: z.array(z.object({ state: inactive })).optional(),
  }),
  replicas: z.array(z.object({ state: inactive, queued: zero })).optional(),
});

type Read = (
  config: SupervisorConfig,
  path: "/v1/status" | "/metrics",
  signal: AbortSignal,
) => Promise<unknown>;

// Direct IPv4 only: no proxy, redirects, URL credentials or unbounded replies.
const read: Read = async (config, path, signal) => {
  const key = config.basalt_api_key_env ? process.env[config.basalt_api_key_env] : undefined;
  if (config.basalt_api_key_env && !key) return null;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        method: "GET",
        agent: false,
        hostname: "127.0.0.1",
        port: config.basalt_port,
        path,
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        headers: { accept: "application/json", ...(key && { authorization: "Bearer " + key }) },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("error", reject);
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 4 * 1024 * 1024) response.destroy(new Error("Oversize Basalt response"));
          else chunks.push(chunk);
        });
        response.on("end", () => {
          if (response.statusCode !== 200 || !response.complete) return resolve(null);
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
};

export async function idle(config: SupervisorConfig, signal: AbortSignal, get = read) {
  try {
    const state = await get(config, "/v1/status", signal);
    if (status.safeParse(state).success)
      return metrics.safeParse(await get(config, "/metrics", signal)).success;
    const v1 = singleStatus.safeParse(state);
    if (!v1.success) return false;
    const live = singleMetrics.safeParse(await get(config, "/metrics", signal));
    return live.success && live.data.engine.model === v1.data.model;
  } catch {
    return false;
  }
}

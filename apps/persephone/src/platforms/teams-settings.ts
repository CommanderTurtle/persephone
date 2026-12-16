import { z } from "zod";
import type { Options } from "../platform.ts";
import { only } from "./private.ts";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}

// Other Azure customers can register their own trafficmanager.net hostnames.
export function teamsService(value: unknown): value is string {
  return (
    typeof value === "string" && /^https:\/\/smba\.trafficmanager\.net\/[a-zA-Z0-9-]{1,40}\/?$/.test(value)
  );
}

const options = z.strictObject({
  appId: z.string().regex(uuid).toLowerCase(),
  tenantId: z.string().regex(uuid).toLowerCase(),
  clientSecretEnv: z
    .string()
    .regex(/^[A-Z_][A-Z_0-9]{0,127}$/)
    .default("PERSEPHONE_TEAMS_CLIENT_SECRET"),
  port: z.int().min(1).max(65535).default(3978),
  host: z.enum(["127.0.0.1", "::1"]).default("127.0.0.1"),
  serviceUrl: z.string().refine(teamsService).default("https://smba.trafficmanager.net/teams/"),
  // Preserve explicit-mention gating and threaded, plain replies for legacy profiles.
  requireMention: z.boolean().default(true),
  replyToMode: z.enum(["off", "first", "all"]).default("all"),
  textFormat: z.enum(["plain", "markdown"]).default("plain"),
  typingIndicator: z.boolean().optional(),
});

export function teamsOptions(input: Options) {
  const result = options.safeParse(input);
  if (!result.success) throw new Error("Invalid Teams options");
  return result.data;
}

function mentionFlag(input: unknown): boolean {
  if (typeof input === "boolean") return input;
  if (typeof input === "number" || typeof input === "string") {
    if (/^(true|yes|1|on)$/i.test(String(input).trim())) return true;
    if (/^(false|no|0|off)$/i.test(String(input).trim())) return false;
  }
  throw new Error("Invalid Teams boolean");
}

const reference = /^\$\{([A-Z_][A-Z_0-9]{0,127})\}$/;
export function teamsSettings(fields: Options, env: Record<string, string | undefined>): Options {
  only(fields, [
    "client_id",
    "clientSecretEnv",
    "client_secret_env",
    "tenant_id",
    "port",
    "host",
    "service_url",
    "require_mention",
    "typing_indicator",
    "reply_to_mode",
  ]);
  const resolve = (value: unknown) => {
    const name = typeof value === "string" && reference.exec(value)?.[1];
    if (!name) return value;
    if (!env[name]?.trim()) throw new Error("Missing Teams environment variable");
    return env[name];
  };
  if (fields.clientSecretEnv !== undefined && fields.client_secret_env !== undefined)
    throw new Error("Choose one Teams secret reference");
  const port = resolve(fields.port ?? env.TEAMS_PORT);
  const host = resolve(fields.host ?? env.TEAMS_HOST);
  const reply = fields.reply_to_mode;
  const typing = env.TEAMS_TYPING_INDICATOR?.trim() || resolve(fields.typing_indicator);
  return teamsOptions({
    ...(typing !== undefined ? { typingIndicator: mentionFlag(typing) } : {}),
    appId: resolve(fields.client_id ?? env.TEAMS_CLIENT_ID),
    tenantId: resolve(fields.tenant_id ?? env.TEAMS_TENANT_ID),
    clientSecretEnv: fields.clientSecretEnv ?? fields.client_secret_env ?? "TEAMS_CLIENT_SECRET",
    port: typeof port === "string" && /^\d+$/.test(port) ? Number(port) : port,
    host: host === "localhost" ? "127.0.0.1" : host,
    serviceUrl: resolve(fields.service_url ?? env.TEAMS_SERVICE_URL),
    requireMention: mentionFlag(
      env.TEAMS_REQUIRE_MENTION?.trim() || (resolve(fields.require_mention) ?? false),
    ),
    replyToMode: reply === false ? "off" : (reply ?? "first"),
    textFormat: "markdown",
  });
}

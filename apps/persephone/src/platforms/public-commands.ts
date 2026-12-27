import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputApplicationCommandData,
  type ChatInputCommandInteraction,
  type Client,
  type Interaction,
  type ModalSubmitInteraction,
} from "discord.js";
import { parse as parseYaml } from "yaml";
import type { Public, PublicCommandKey, PublicSlashCommands } from "../config.ts";
import type { Message, Receive } from "../platform.ts";
import { beginRequest } from "../telemetry.ts";
import {
  PromptReviewStore,
  applyApiWorkflowPrompt,
  encodeReviewCustomId,
  encodeReviewModalCustomId,
  enhancePrompt,
  extractApiWorkflowPrompt,
  parseReviewCustomId,
  validateDiscordCdnUrl,
  type EnhanceMode,
  type EnhanceResult,
  type LlmEndpoint,
  type PendingGenerationTarget,
  type PendingPromptReview,
} from "./prompt-enhancer.ts";

export const DISCORD_MAX_CHARS = 1950;
const LORA_CACHE_TTL_MS = 30_000;
const LORA_AUTOCOMPLETE_TIMEOUT_MS = 1_500;
const PROBE_TIMEOUT_MS = 3_000;
const SEARCH_TIMEOUT_MS = 20_000;
const WEATHER_TIMEOUT_MS = 15_000;
const WORKFLOW_FETCH_TIMEOUT_MS = 15_000;
const MAX_WORKFLOW_BYTES = 524_288;
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const COMFY_TIMEOUT_MS = 900_000;
const DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; PersephonePublicCommands/1.0)";

const DEFAULT_SERVICES = {
  searxngUrl: "http://searxng:8080",
  shellRunnerUrl: "http://shell-runner:8090",
  comfyBridgeUrl: "http://host.docker.internal:8189",
  drawRendererUrl: "http://draw-renderer:8091",
} as const;

export const WMO_CODES: Readonly<Record<number, string>> = {
  0: "Clear sky",
  1: "Mainly clear",
  2: "Partly cloudy",
  3: "Overcast",
  45: "Fog",
  48: "Depositing rime fog",
  51: "Light drizzle",
  53: "Moderate drizzle",
  55: "Dense drizzle",
  56: "Light freezing drizzle",
  57: "Dense freezing drizzle",
  61: "Slight rain",
  63: "Moderate rain",
  65: "Heavy rain",
  66: "Light freezing rain",
  67: "Heavy freezing rain",
  71: "Slight snow",
  73: "Moderate snow",
  75: "Heavy snow",
  77: "Snow grains",
  80: "Slight rain showers",
  81: "Moderate rain showers",
  82: "Violent rain showers",
  85: "Slight snow showers",
  86: "Heavy snow showers",
  95: "Thunderstorm",
  96: "Thunderstorm with slight hail",
  99: "Thunderstorm with heavy hail",
};

export interface PublicServicesConfig {
  searxngUrl: string;
  shellRunnerUrl: string;
  comfyBridgeUrl: string;
  drawRendererUrl: string;
}

export interface ModelInfo {
  fullId: string;
  provider: string;
  modelId: string;
  displayName: string;
  baseUrl: string;
  apiKeyEnvName?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning: boolean;
  inputs: string[];
}

export interface ServiceProbeResult {
  name: string;
  ok: boolean;
  detail: string;
  latencyMs: number;
}

export interface PublicCommandContext {
  interaction: ChatInputCommandInteraction;
  profile: Public;
  displayName: string;
  services: PublicServicesConfig;
  aliases: Readonly<Partial<Record<PublicCommandKey, string>>>;
  activeCommands: readonly ChatInputApplicationCommandData[];
  roomId: string;
  channelId: string;
  isThread: boolean;
  receive: Receive;
  signal: AbortSignal;
  reply: (content: string) => Promise<void>;
  deps: PublicCommandDeps;
}

interface CommandSpec {
  key: PublicCommandKey;
  description: string;
  options?: ChatInputApplicationCommandData["options"];
  deferMode: "public" | "ephemeral" | ((input: ChatInputCommandInteraction) => "public" | "ephemeral");
  execute: (ctx: PublicCommandContext) => Promise<void>;
}

export interface LoraCacheEntry {
  fetchedAt: number;
  names: string[];
}

export interface PublicCommandDeps {
  loadModels: () => ModelInfo[];
  fetch: typeof globalThis.fetch;
  now: () => number;
  loraCache: Map<string, LoraCacheEntry>;
  reviewStore: PromptReviewStore;
}

export interface PublicCommandsRuntime {
  commands: readonly ChatInputApplicationCommandData[];
  sync: (client: Client<true>, signal: AbortSignal) => Promise<void>;
  handle: (input: Interaction, receive: Receive, signal: AbortSignal) => Promise<void>;
}

export interface WeatherReport {
  location: string;
  timezone?: string | undefined;
  current: {
    temperatureF?: number | undefined;
    feelsLikeF?: number | undefined;
    humidityPct?: number | undefined;
    windMph?: number | undefined;
    weatherCode?: number | undefined;
  };
  forecast: WeatherForecastDay[];
}

export interface WeatherForecastDay {
  date: string;
  highF: number | null;
  lowF: number | null;
  weatherCode?: number | undefined;
}

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface LorasPayload {
  loras?: string[];
  diffusion_models?: string[];
  text_encoders?: string[];
  vaes?: string[];
  count?: number;
}

export interface ImagineGenerateResponse {
  seed?: number;
  loras_used?: unknown[];
  posted_to_discord?: boolean;
  filename?: string;
  saved_filename?: string;
  output_width?: number;
  output_height?: number;
  base_width?: number;
  base_height?: number;
  upscaled?: boolean;
  upscale_model?: string | null;
  discord_compressed?: boolean;
  discord_bytes?: number;
  upload_width?: number | null;
  upload_height?: number | null;
}

export interface WishResponse {
  request_id?: string;
  filename?: string;
  pair_filename?: string | null;
  posted_to_discord?: boolean;
  discord_bytes?: number | null;
  upload_width?: number | null;
  upload_height?: number | null;
}

function trimUrl(raw: unknown, fallback: string): string {
  const value = typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
  return value.replace(/\/+$/, "");
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

export function resolvedCommandEntries(
  cfg: PublicSlashCommands,
): Array<{ key: PublicCommandKey; name: string }> {
  const out: Array<{ key: PublicCommandKey; name: string }> = [];
  for (const [key, value] of Object.entries(cfg.commands) as Array<[PublicCommandKey, boolean | string | undefined]>) {
    if (!value) continue;
    out.push({ key, name: typeof value === "string" ? value : key });
  }
  return out;
}

export function resolvedCommandNames(cfg: PublicSlashCommands): string[] {
  return resolvedCommandEntries(cfg).map((entry) => entry.name);
}

export function resolveServices(profile: Public): PublicServicesConfig {
  const svc = profile.slashCommands?.services;
  const mcpEnv = profile.mcp?.env ?? {};
  return {
    searxngUrl: trimUrl(svc?.searxngUrl ?? mcpEnv.SEARXNG_URL, DEFAULT_SERVICES.searxngUrl),
    shellRunnerUrl: trimUrl(svc?.shellRunnerUrl ?? mcpEnv.SHELL_RUNNER_URL, DEFAULT_SERVICES.shellRunnerUrl),
    comfyBridgeUrl: trimUrl(svc?.comfyBridgeUrl ?? mcpEnv.COMFY_BRIDGE_URL, DEFAULT_SERVICES.comfyBridgeUrl),
    drawRendererUrl: trimUrl(svc?.drawRendererUrl ?? mcpEnv.DRAW_RENDERER_URL, DEFAULT_SERVICES.drawRendererUrl),
  };
}

export function parseModelsYaml(rawText: string): ModelInfo[] {
  const parsed = parseYaml(rawText) as { providers?: Record<string, Record<string, unknown>> } | null;
  const providers = parsed?.providers;
  if (!providers || typeof providers !== "object") return [];

  const result: ModelInfo[] = [];
  for (const [provider, providerDef] of Object.entries(providers)) {
    if (!providerDef || typeof providerDef !== "object") continue;
    const baseUrl = typeof providerDef.baseUrl === "string" ? providerDef.baseUrl.replace(/\/+$/, "") : "";
    const apiKeyEnvName =
      typeof providerDef.apiKey === "string" && providerDef.apiKey.trim() ? providerDef.apiKey.trim() : undefined;
    const models = Array.isArray(providerDef.models) ? providerDef.models : [];
    for (const entry of models) {
      if (!entry || typeof entry !== "object") continue;
      const modelObj = entry as Record<string, unknown>;
      const modelId = typeof modelObj.id === "string" ? modelObj.id.trim() : "";
      if (!modelId) continue;
      const contextWindow =
        typeof modelObj.contextWindow === "number" && Number.isFinite(modelObj.contextWindow)
          ? modelObj.contextWindow
          : undefined;
      const maxTokens =
        typeof modelObj.maxTokens === "number" && Number.isFinite(modelObj.maxTokens)
          ? modelObj.maxTokens
          : undefined;
      const inputs = asStringArray(modelObj.input);
      result.push({
        fullId: `${provider}/${modelId}`,
        provider,
        modelId,
        displayName: typeof modelObj.name === "string" && modelObj.name.trim() ? modelObj.name.trim() : modelId,
        baseUrl,
        ...(apiKeyEnvName ? { apiKeyEnvName } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        reasoning: Boolean(modelObj.reasoning),
        inputs: inputs.length > 0 ? inputs : ["text"],
      });
    }
  }
  return result;
}

export function resolveModelInfo(fullModelId: string, models: readonly ModelInfo[]): ModelInfo | undefined {
  const target = fullModelId.trim();
  if (!target) return undefined;
  return models.find((m) => m.fullId === target || m.modelId === target);
}

export function truncateDiscord(text: string, maxChars = DISCORD_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

export function isAllowedChannel(
  profile: Pick<Public, "discord" | "rooms">,
  guildId: string | null | undefined,
  roomId: string | null | undefined,
): boolean {
  if (!guildId || !roomId) return false;
  return profile.discord.guilds.includes(guildId) && profile.rooms.includes(roomId);
}

export function validateWorkflowAttachmentName(name: string | null | undefined): boolean {
  if (!name) return false;
  return name.trim().toLowerCase().endsWith(".json");
}

function formatContextWindow(tokens: number | undefined): string {
  if (tokens === undefined) return "unknown";
  if (tokens >= 1_000_000) return `${(tokens / 1_048_576).toFixed(tokens % 1_048_576 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_024) return `${Math.round(tokens / 1_024)}K`;
  return String(tokens);
}

export function formatModelReply(configuredModel: string, info: ModelInfo | undefined, probe: ServiceProbeResult): string {
  const status = probe.ok ? `online (${probe.latencyMs}ms)` : `offline (${probe.detail})`;
  if (!info) {
    return [
      "**Active Model**",
      `ID: \`${configuredModel || "unconfigured"}\``,
      "Details: not found in `models.yml`",
      `Endpoint: ${status}`,
    ].join("\n");
  }
  return [
    `**${info.displayName}**`,
    `ID: \`${info.fullId}\``,
    `Provider: \`${info.provider}\``,
    `Context: ${formatContextWindow(info.contextWindow)}${info.maxTokens ? ` (max output ${formatContextWindow(info.maxTokens)})` : ""}`,
    `Modalities: ${info.inputs.join(", ")}`,
    `Reasoning: ${info.reasoning ? "yes" : "no"}`,
    `Endpoint: ${status}`,
  ].join("\n");
}

export function formatStatusReply(
  displayName: string,
  configuredModel: string,
  roomCount: number,
  probes: readonly ServiceProbeResult[],
): string {
  const lines = [
    `**${displayName} Status**`,
    `Model: \`${configuredModel || "unconfigured"}\` | Allowed rooms: ${roomCount}`,
    "",
  ];
  for (const probe of probes) {
    const icon = probe.ok ? "🟢" : "🔴";
    lines.push(`${icon} **${probe.name}**: ${probe.detail} (${probe.latencyMs}ms)`);
  }
  return truncateDiscord(lines.join("\n"));
}

export function formatLorasReply(payload: LorasPayload): string {
  const loras = asStringArray(payload.loras);
  const models = asStringArray(payload.diffusion_models);
  const sections: string[] = [];

  if (loras.length === 0) {
    sections.push(`**Installed LoRAs (0)**\nNone installed.`);
  } else {
    sections.push(`**Installed LoRAs (${loras.length})**\n${loras.map((name) => `- \`${name}\``).join("\n")}`);
  }

  if (models.length > 0) {
    sections.push(`**Diffusion Models (${models.length})**\n${models.map((name) => `- \`${name}\``).join("\n")}`);
  }

  return truncateDiscord(sections.join("\n\n"));
}

export function formatWeatherReply(report: WeatherReport): string {
  const curCond =
    report.current.weatherCode !== undefined
      ? (WMO_CODES[report.current.weatherCode] ?? `Code ${report.current.weatherCode}`)
      : "Unknown";
  const currentParts: string[] = [];
  if (report.current.temperatureF !== undefined) currentParts.push(`${report.current.temperatureF}°F`);
  if (report.current.feelsLikeF !== undefined) currentParts.push(`feels ${report.current.feelsLikeF}°F`);
  if (report.current.humidityPct !== undefined) currentParts.push(`${report.current.humidityPct}% humidity`);
  if (report.current.windMph !== undefined) currentParts.push(`${report.current.windMph} mph wind`);

  const lines = [
    `**Weather for ${report.location}**`,
    `Now: ${curCond}${currentParts.length ? ` — ${currentParts.join(", ")}` : ""}`,
  ];

  if (report.forecast.length > 0) {
    lines.push("", "**3-Day Forecast**");
    for (const day of report.forecast) {
      const cond = day.weatherCode !== undefined ? (WMO_CODES[day.weatherCode] ?? `Code ${day.weatherCode}`) : "Unknown";
      const high = day.highF !== null ? `${day.highF}°F` : "?";
      const low = day.lowF !== null ? `${day.lowF}°F` : "?";
      lines.push(`- ${day.date}: ${cond} (H ${high} / L ${low})`);
    }
  }

  return truncateDiscord(lines.join("\n"));
}

export function formatSearchReply(query: string, results: readonly SearchResultItem[]): string {
  if (results.length === 0) {
    return `No search results found for **${query}**.`;
  }
  const lines = [`**Search results for "${query}"**`, ""];
  results.forEach((item, idx) => {
    const title = item.title || item.url || "Untitled";
    const urlPart = item.url ? ` — <${item.url}>` : "";
    const snippet = item.snippet ? `\n  ${item.snippet}` : "";
    lines.push(`${idx + 1}. **${title}**${urlPart}${snippet}`);
  });
  return truncateDiscord(lines.join("\n"));
}

export function formatPromptReviewMessage(
  review: PendingPromptReview,
  note?: string,
  aliases?: Readonly<Partial<Record<PublicCommandKey, string>>>,
): string {
  const imagineName = aliases?.imagine ?? "imagine";
  const workflowName = aliases?.workflow ?? "workflow";
  const targetLabel =
    review.target.kind === "wish"
      ? `\`/${imagineName}\` (wish pipeline)`
      : review.target.kind === "imagine"
        ? `\`/${imagineName}\``
        : `\`/${workflowName}\` (\`${review.target.fileName}\`)`;
  const lines = [
    `**Prompt Review — ${targetLabel}** *(private preview — only you can see this)*`,
    "",
    `**Original:** ${review.originalPrompt.slice(0, 500)}`,
    review.enhancedPrompt !== null
      ? `**Enhanced:** ${review.enhancedPrompt.slice(0, 1100)}`
      : "**Enhanced:** *(unavailable — use Re-enhance, Edit Prompt, or Use Original)*",
  ];
  if (note) {
    lines.push("", `**Note:** ${note}`);
  }
  lines.push("", "Approve to post the finished image to the channel. Expires in 10 minutes.");
  return truncateDiscord(lines.join("\n"));
}

export function formatImagineSummary(
  data: ImagineGenerateResponse,
  target: {
    width?: number | undefined;
    height?: number | undefined;
    steps?: number | undefined;
    seed?: number | undefined;
    lora?: string | undefined;
    loraStrength?: number | undefined;
  },
): { headline: string; details: string } {
  const outW = typeof data.output_width === "number" ? data.output_width : (target.width ?? 7680);
  const outH = typeof data.output_height === "number" ? data.output_height : (target.height ?? 4320);
  const outputDims = `${outW}x${outH}`;
  const sizeText =
    data.upscaled && typeof data.base_width === "number" && typeof data.base_height === "number"
      ? `${outputDims} (base ${data.base_width}x${data.base_height}${data.upscale_model ? ` -> ${data.upscale_model}` : ""})`
      : outputDims;

  const loraText =
    Array.isArray(data.loras_used) && data.loras_used.length > 0
      ? data.loras_used
          .map((item) => {
            if (typeof item === "string") return item;
            if (item && typeof item === "object" && "name" in item) {
              const obj = item as { name?: unknown; strength?: unknown };
              return obj.strength !== undefined ? `${String(obj.name)}@${String(obj.strength)}` : String(obj.name);
            }
            return String(item);
          })
          .join(", ")
      : target.lora
        ? `${target.lora}@${target.loraStrength ?? 1.0}`
        : "none";

  const savedFilename = data.saved_filename ?? data.filename;
  let details = `Seed: \`${data.seed ?? target.seed ?? "random"}\` | Size: ${sizeText} | Steps: ${target.steps ?? "default"} | LoRA: ${loraText}`;
  if (data.discord_compressed && savedFilename) {
    const resizedNote =
      typeof data.upload_width === "number" &&
      typeof data.upload_height === "number" &&
      (data.upload_width !== outW || data.upload_height !== outH)
        ? `, ${data.upload_width}x${data.upload_height}`
        : "";
    details += `\nFull PNG saved in \`comfyui/output/${savedFilename}\` (Discord upload compressed to JPEG${resizedNote}).`;
  }

  return {
    headline:
      data.posted_to_discord === false
        ? `Generated \`${savedFilename ?? "image"}\` (not posted to Discord).`
        : "Image generated and posted.",
    details,
  };
}

export function formatWishSummary(
  data: WishResponse,
  target: { values: Record<string, unknown> },
): { headline: string; details: string } {
  const seed = typeof target.values.seed === "number" ? target.values.seed : "random";
  const details = [
    `Request: \`${data.request_id ?? "unknown"}\``,
    `Seed: \`${seed}\``,
    ...(data.filename ? [`File: \`${data.filename}\``] : []),
  ].join(" | ");
  return {
    headline:
      data.posted_to_discord === false
        ? `Wish generated \`${data.filename ?? "image"}\` (not posted to Discord).`
        : "Wish generated and posted.",
    details,
  };
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return AbortSignal.any([signal, timeout]);
}

function formatErrorBrief(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const singleLine = raw.replace(/\s+/g, " ").trim();
  const scrubbed = singleLine.replace(/https?:\/\/[^@\s]+@/gi, "https://[redacted]@");
  if (/timeout|aborted/i.test(scrubbed)) return "timed out";
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|unable to connect/i.test(scrubbed)) return "unreachable";
  return scrubbed.slice(0, 160) || "request failed";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readCappedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf-8") > maxBytes) {
      throw new Error(`file exceeds ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`file exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

async function readCappedResponseBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) {
    const bytes = new TextEncoder().encode(await res.text());
    if (bytes.byteLength > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes`);
    return bytes;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function parseEnhanceMode(raw: string | null, fallback: EnhanceMode): EnhanceMode {
  if (raw === "auto" || raw === "review" || raw === "off") return raw;
  return fallback;
}

function buildPromptReviewComponents(review: PendingPromptReview): ActionRowBuilder<ButtonBuilder>[] {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(encodeReviewCustomId("approve", review.id))
      .setLabel("Approve & Generate")
      .setStyle(ButtonStyle.Success)
      .setDisabled(review.enhancedPrompt === null),
    new ButtonBuilder()
      .setCustomId(encodeReviewCustomId("edit", review.id))
      .setLabel("Edit Prompt")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(encodeReviewCustomId("regen", review.id))
      .setLabel("Re-enhance")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(encodeReviewCustomId("original", review.id))
      .setLabel("Use Original")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(encodeReviewCustomId("cancel", review.id))
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Danger),
  );
  return [row];
}

function buildEditPromptModal(review: PendingPromptReview): ModalBuilder {
  const input = new TextInputBuilder()
    .setCustomId("prompt")
    .setLabel("Prompt")
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(2000)
    .setValue((review.enhancedPrompt ?? review.originalPrompt).slice(0, 2000));

  return new ModalBuilder()
    .setCustomId(encodeReviewModalCustomId(review.id))
    .setTitle("Edit Image Prompt")
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
}

async function probeService(
  name: string,
  url: string,
  signal: AbortSignal,
  deps: PublicCommandDeps,
  describe?: (res: Response) => Promise<string>,
): Promise<ServiceProbeResult> {
  const start = deps.now();
  try {
    const res = await deps.fetch(url, { signal: combineSignal(signal, PROBE_TIMEOUT_MS) });
    const latencyMs = Math.max(0, deps.now() - start);
    if (!res.ok) {
      return { name, ok: false, detail: `HTTP ${res.status}`, latencyMs };
    }
    const detail = describe ? await describe(res) : "online";
    return { name, ok: true, detail, latencyMs };
  } catch (err) {
    return { name, ok: false, detail: formatErrorBrief(err), latencyMs: Math.max(0, deps.now() - start) };
  }
}

async function fetchLoraNamesCached(
  comfyBridgeUrl: string,
  signal: AbortSignal,
  deps: PublicCommandDeps,
): Promise<string[]> {
  const now = deps.now();
  const cached = deps.loraCache.get(comfyBridgeUrl);
  if (cached && now - cached.fetchedAt < LORA_CACHE_TTL_MS) {
    return cached.names;
  }
  try {
    const res = await deps.fetch(`${comfyBridgeUrl}/loras`, {
      signal: combineSignal(signal, LORA_AUTOCOMPLETE_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as LorasPayload;
    const names = asStringArray(data.loras);
    deps.loraCache.set(comfyBridgeUrl, { fetchedAt: now, names });
    return names;
  } catch {
    return [];
  }
}

function resolveLlmEndpoint(profile: Public, deps: PublicCommandDeps): LlmEndpoint | null {
  const info = resolveModelInfo(profile.model ?? "", deps.loadModels());
  if (!info?.baseUrl) return null;
  const apiKey =
    (info.apiKeyEnvName ? process.env[info.apiKeyEnvName]?.trim() : undefined) ||
    process.env.LOCAL_LLM_API_KEY?.trim();
  return {
    baseUrl: info.baseUrl,
    modelId: info.modelId,
    ...(apiKey ? { apiKey } : {}),
  };
}

async function runEnhance(
  rawPrompt: string,
  profile: Public,
  signal: AbortSignal,
  deps: PublicCommandDeps,
): Promise<EnhanceResult> {
  const endpoint = resolveLlmEndpoint(profile, deps);
  if (!endpoint) {
    return {
      ok: false,
      originalPrompt: rawPrompt,
      error: "LLM endpoint is not configured",
      latencyMs: 0,
    };
  }
  return enhancePrompt(rawPrompt, endpoint, { fetch: deps.fetch, signal, now: deps.now });
}

async function fetchWishSuggestText(
  services: PublicServicesConfig,
  signal: AbortSignal,
  deps: PublicCommandDeps,
): Promise<string | undefined> {
  try {
    const res = await deps.fetch(`${services.comfyBridgeUrl}/wish/config`, {
      signal: combineSignal(signal, WORKFLOW_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { suggest_text?: unknown };
    return typeof data.suggest_text === "string" && data.suggest_text.trim() ? data.suggest_text : undefined;
  } catch {
    return undefined;
  }
}

async function runEnhanceWish(
  rawPrompt: string,
  profile: Public,
  services: PublicServicesConfig,
  signal: AbortSignal,
  deps: PublicCommandDeps,
): Promise<EnhanceResult> {
  const endpoint = resolveLlmEndpoint(profile, deps);
  if (!endpoint) {
    return {
      ok: false,
      originalPrompt: rawPrompt,
      error: "LLM endpoint is not configured",
      latencyMs: 0,
    };
  }
  const systemPrompt = await fetchWishSuggestText(services, signal, deps);
  return enhancePrompt(rawPrompt, endpoint, {
    fetch: deps.fetch,
    signal,
    now: deps.now,
    ...(systemPrompt ? { systemPrompt } : {}),
  });
}

type GenerationRunResult =
  | { ok: true; headline: string; details: string; elapsedSec: string }
  | { ok: false; error: string };

async function runTargetGeneration(
  target: PendingGenerationTarget,
  chosenPrompt: string,
  services: PublicServicesConfig,
  signal: AbortSignal,
  deps: PublicCommandDeps,
): Promise<GenerationRunResult> {
  const start = deps.now();
  if (target.kind === "wish") {
    const payload: Record<string, unknown> = {
      prompt: chosenPrompt,
      values: target.values,
      channel_id: target.channelId,
      post_to_discord: true,
    };
    if (target.upscale !== undefined) payload.upscale = target.upscale;
    let res: Response;
    try {
      res = await deps.fetch(`${services.comfyBridgeUrl}/wish/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: combineSignal(signal, COMFY_TIMEOUT_MS),
      });
    } catch (err) {
      return { ok: false, error: `comfy-bridge is ${formatErrorBrief(err)}.` };
    }
    if (!res.ok) {
      const errText = (await res.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
      return { ok: false, error: `comfy-bridge HTTP ${res.status}${errText ? `: ${errText}` : ""}` };
    }
    const data = (await res.json()) as WishResponse;
    const elapsedSec = ((deps.now() - start) / 1000).toFixed(1);
    const summary = formatWishSummary(data, target);
    return { ok: true, headline: summary.headline, details: summary.details, elapsedSec };
  }

  if (target.kind === "imagine") {
    const payload: Record<string, unknown> = {
      prompt: chosenPrompt,
      channel_id: target.channelId,
    };
    if (target.negativePrompt) payload.negative_prompt = target.negativePrompt;
    if (target.lora) payload.loras = [{ name: target.lora, strength: target.loraStrength ?? 1.0 }];
    if (target.width !== undefined) payload.width = target.width;
    if (target.height !== undefined) payload.height = target.height;
    if (target.steps !== undefined) payload.steps = target.steps;
    if (target.seed !== undefined) payload.seed = target.seed;

    let res: Response;
    try {
      res = await deps.fetch(`${services.comfyBridgeUrl}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: combineSignal(signal, COMFY_TIMEOUT_MS),
      });
    } catch (err) {
      return { ok: false, error: `comfy-bridge is ${formatErrorBrief(err)}.` };
    }
    if (!res.ok) {
      const errText = (await res.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
      return { ok: false, error: `comfy-bridge HTTP ${res.status}${errText ? `: ${errText}` : ""}` };
    }
    const data = (await res.json()) as ImagineGenerateResponse;
    const elapsedSec = ((deps.now() - start) / 1000).toFixed(1);
    const summary = formatImagineSummary(data, target);
    return { ok: true, headline: summary.headline, details: summary.details, elapsedSec };
  }

  const payload: Record<string, unknown> = {
    channel_id: target.channelId,
    post_to_discord: true,
  };
  if (target.apiPrompt) {
    const applied = applyApiWorkflowPrompt(target.apiPrompt, chosenPrompt);
    if (!applied) {
      return { ok: false, error: "Could not find an editable positive CLIPTextEncode node in workflow." };
    }
    payload.workflow = applied.graph;
  } else {
    payload.workflow_url = target.workflowUrl;
    payload.prompt_override = chosenPrompt;
  }
  if (target.seed !== undefined) payload.seed = target.seed;

  let res: Response;
  try {
    res = await deps.fetch(`${services.comfyBridgeUrl}/workflow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: combineSignal(signal, COMFY_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, error: `comfy-bridge is ${formatErrorBrief(err)}.` };
  }
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
    return { ok: false, error: `comfy-bridge HTTP ${res.status}${errText ? `: ${errText}` : ""}` };
  }
  const data = (await res.json()) as { source_format?: string; node_count?: number; files?: string[] };
  const elapsedSec = ((deps.now() - start) / 1000).toFixed(1);
  const fileCount = Array.isArray(data.files) ? data.files.length : 0;
  return {
    ok: true,
    headline: `Workflow \`${target.fileName}\` completed.`,
    details: `Format: ${data.source_format ?? "unknown"} | Nodes: ${data.node_count ?? "?"} | Outputs: ${fileCount}`,
    elapsedSec,
  };
}

function buildSyntheticMessage(ctx: PublicCommandContext, text: string, onRespond: () => void): Message {
  return {
    id: ctx.interaction.id,
    room: ctx.roomId,
    sender: ctx.interaction.user.id,
    author: ctx.interaction.user.displayName || ctx.interaction.user.username,
    direct: false,
    addressed: true,
    ...(ctx.interaction.guildId ? { guild: ctx.interaction.guildId } : {}),
    ...(ctx.isThread ? { thread: ctx.channelId } : {}),
    text,
    respond: async (replyText: string, _replySignal: AbortSignal) => {
      onRespond();
      await ctx.reply(replyText);
    },
  };
}

async function executeModel(ctx: PublicCommandContext): Promise<void> {
  const models = ctx.deps.loadModels();
  const modelId = ctx.profile.model ?? "";
  const info = resolveModelInfo(modelId, models);
  const probe = info?.baseUrl
    ? await probeService("LLM", `${info.baseUrl}/models`, ctx.signal, ctx.deps)
    : { name: "LLM", ok: false, detail: "endpoint unknown", latencyMs: 0 };
  await ctx.reply(formatModelReply(modelId, info, probe));
}

async function executeStatus(ctx: PublicCommandContext): Promise<void> {
  const models = ctx.deps.loadModels();
  const modelId = ctx.profile.model ?? "";
  const info = resolveModelInfo(modelId, models);

  const llmProbe = info?.baseUrl
    ? probeService("LLM", `${info.baseUrl}/models`, ctx.signal, ctx.deps)
    : Promise.resolve<ServiceProbeResult>({ name: "LLM", ok: false, detail: "endpoint unknown", latencyMs: 0 });

  const comfyProbe = (async (): Promise<ServiceProbeResult> => {
    const health = await probeService("comfy-bridge", `${ctx.services.comfyBridgeUrl}/health`, ctx.signal, ctx.deps);
    if (!health.ok) return health;
    try {
      const res = await ctx.deps.fetch(`${ctx.services.comfyBridgeUrl}/loras`, {
        signal: combineSignal(ctx.signal, PROBE_TIMEOUT_MS),
      });
      if (res.ok) {
        const data = (await res.json()) as LorasPayload;
        const count = typeof data.count === "number" ? data.count : asStringArray(data.loras).length;
        return { ...health, detail: `online (${count} LoRAs)` };
      }
    } catch {
      // Keep health result if /loras fails
    }
    return health;
  })();

  const probes = await Promise.all([
    llmProbe,
    comfyProbe,
    probeService("searxng", `${ctx.services.searxngUrl}/`, ctx.signal, ctx.deps),
    probeService("draw-renderer", `${ctx.services.drawRendererUrl}/health`, ctx.signal, ctx.deps),
    probeService("shell-runner", `${ctx.services.shellRunnerUrl}/health`, ctx.signal, ctx.deps),
  ]);

  await ctx.reply(formatStatusReply(ctx.displayName, modelId, ctx.profile.rooms.length, probes));
}

async function executeHelp(ctx: PublicCommandContext): Promise<void> {
  const commandLines = ctx.activeCommands.map((cmd) => `- \`/${cmd.name}\` — ${cmd.description}`);
  const enhanceHints: string[] = [];
  if (ctx.aliases.imagine) {
    enhanceHints.push(
      `- \`/${ctx.aliases.imagine}\` enhances prompts by default (\`enhance: auto\`, private status reply). Pick \`enhance: review\` for a private preview with Approve, Edit, Re-enhance, Use Original, and Cancel buttons, or \`enhance: off\` to skip enhancement.`,
    );
  }
  if (ctx.aliases.workflow) {
    enhanceHints.push(
      `- \`/${ctx.aliases.workflow}\` supports optional \`enhance: auto\` and private \`enhance: review\` for ComfyUI \`.json\` workflows (default: \`off\`).`,
    );
  }
  const lines = [`**${ctx.displayName} Slash Commands**`, ...commandLines];
  if (enhanceHints.length > 0) {
    lines.push("", "**Prompt Enhancement**", ...enhanceHints);
  }
  lines.push(
    "",
    `**Also via \`@${ctx.displayName}\`**`,
    `Mention \`@${ctx.displayName}\` for multi-step chat with configured tools.`,
  );
  await ctx.reply(truncateDiscord(lines.join("\n")));
}

async function executeImagine(ctx: PublicCommandContext): Promise<void> {
  const prompt = ctx.interaction.options.getString("prompt", true).trim();
  const aspect = ctx.interaction.options.getString("aspect")?.trim();
  const boobs = ctx.interaction.options.getBoolean("boobs");
  const size = ctx.interaction.options.getString("size")?.trim();
  const stepsMore = ctx.interaction.options.getBoolean("steps");
  const megapixels = ctx.interaction.options.getInteger("megapixels");
  const nsfwLora = ctx.interaction.options.getString("nsfw_lora")?.trim();
  const upscale = ctx.interaction.options.getBoolean("upscale");
  const seed = ctx.interaction.options.getInteger("seed");
  const mode = parseEnhanceMode(ctx.interaction.options.getString("enhance"), "auto");

  const values: Record<string, unknown> = {};
  if (aspect) values.aspect = aspect;
  if (boobs !== null) values.boobs = boobs;
  if (size) values.size = size;
  if (stepsMore !== null) values.steps = stepsMore;
  if (megapixels !== null) values.megapixels = megapixels;
  if (nsfwLora) values.nsfw_lora = nsfwLora;
  if (seed !== null) values.seed = seed;

  const target: PendingGenerationTarget = {
    kind: "wish",
    channelId: ctx.channelId,
    values,
    ...(upscale !== null ? { upscale } : {}),
  };

  if (mode === "off") {
    const result = await runTargetGeneration(target, prompt, ctx.services, ctx.signal, ctx.deps);
    if (!result.ok) {
      await ctx.reply(`Image generation failed: ${result.error}`);
      return;
    }
    await ctx.reply([result.headline, `${result.details} | Time: ${result.elapsedSec}s`].join("\n"));
    return;
  }

  const enhanced = await runEnhanceWish(prompt, ctx.profile, ctx.services, ctx.signal, ctx.deps);

  if (mode === "review") {
    const review = ctx.deps.reviewStore.create(
      {
        userId: ctx.interaction.user.id,
        guildId: ctx.interaction.guildId ?? "",
        roomId: ctx.roomId,
        originalPrompt: prompt,
        enhancedPrompt: enhanced.ok ? enhanced.enhancedPrompt : null,
        target,
      },
      ctx.deps.now(),
    );
    const note = enhanced.ok
      ? `Enhanced in ${(enhanced.latencyMs / 1000).toFixed(1)}s.`
      : `Enhancement failed (${enhanced.error}).`;
    await ctx.interaction.editReply({
      content: formatPromptReviewMessage(review, note, ctx.aliases),
      components: buildPromptReviewComponents(review),
      allowedMentions: { parse: [] },
    });
    return;
  }

  const promptUsed = enhanced.ok ? enhanced.enhancedPrompt : prompt;
  const result = await runTargetGeneration(target, promptUsed, ctx.services, ctx.signal, ctx.deps);
  if (!result.ok) {
    await ctx.reply(`Image generation failed: ${result.error}`);
    return;
  }

  const enhanceLine = enhanced.ok
    ? `**Enhanced prompt:** ${enhanced.enhancedPrompt.slice(0, 1200)}`
    : `**Prompt used (enhancement fallback — ${enhanced.error}):** ${prompt.slice(0, 1200)}`;
  const enhanceTime = (enhanced.latencyMs / 1000).toFixed(1);
  await ctx.reply(
    [result.headline, enhanceLine, `${result.details} | Enhance: ${enhanceTime}s | Gen: ${result.elapsedSec}s`].join("\n"),
  );
}

async function executeUpscale(ctx: PublicCommandContext): Promise<void> {
  const file = ctx.interaction.options.getAttachment("image");
  const wishId = ctx.interaction.options.getString("wish_id")?.trim();
  const mode = ctx.interaction.options.getString("mode")?.trim();
  const describe = ctx.interaction.options.getString("describe")?.trim();

  if (Boolean(file) === Boolean(wishId)) {
    await ctx.reply("Provide exactly one of an attached `image` or a published `wish_id`.");
    return;
  }

  const form = new FormData();
  form.append("channel_id", ctx.channelId);
  form.append("post_to_discord", "true");
  if (mode) form.append("mode", mode);
  if (describe) form.append("describe", describe);
  if (wishId) {
    form.append("wish_id", wishId);
    } else if (file) {
    if (!file.url) {
      await ctx.reply("The attached image is missing a download URL.");
      return;
    }
    if (!validateDiscordCdnUrl(file.url)) {
      await ctx.reply("Upscale only supports HTTPS Discord attachment URLs.");
      return;
    }
    try {
      const downloadRes = await ctx.deps.fetch(file.url, {
        signal: combineSignal(ctx.signal, WORKFLOW_FETCH_TIMEOUT_MS),
      });
      if (!downloadRes.ok) {
        await ctx.reply(`Could not download attached image (HTTP ${downloadRes.status}).`);
        return;
      }
      const bytes = await readCappedResponseBytes(downloadRes, MAX_IMAGE_BYTES);
      form.append("file", new Blob([bytes.buffer as ArrayBuffer]), file.name ?? "upload.png");
    } catch (err) {
      await ctx.reply(`Could not download attached image: ${formatErrorBrief(err)}.`);
      return;
    }
  }

  const start = ctx.deps.now();
  let res: Response;
  try {
    res = await ctx.deps.fetch(`${ctx.services.comfyBridgeUrl}/wish/upscale/upload`, {
      method: "POST",
      body: form,
      signal: combineSignal(ctx.signal, COMFY_TIMEOUT_MS),
    });
  } catch (err) {
    await ctx.reply(`Upscale failed: comfy-bridge is ${formatErrorBrief(err)}.`);
    return;
  }
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
    await ctx.reply(`Upscale failed (comfy-bridge HTTP ${res.status}${errText ? `: ${errText}` : ""}).`);
    return;
  }
  const data = (await res.json()) as WishResponse;
  const elapsedSec = ((ctx.deps.now() - start) / 1000).toFixed(1);
  const summary = formatWishSummary(data, { values: {} });
  await ctx.reply(truncateDiscord(`${summary.headline}\n${summary.details} | Time: ${elapsedSec}s`));
}

async function executeLoras(ctx: PublicCommandContext): Promise<void> {
  let res: Response;
  try {
    res = await ctx.deps.fetch(`${ctx.services.comfyBridgeUrl}/loras`, {
      signal: combineSignal(ctx.signal, WEATHER_TIMEOUT_MS),
    });
  } catch (err) {
    await ctx.reply(`Could not list LoRAs: comfy-bridge is ${formatErrorBrief(err)}.`);
    return;
  }
  if (!res.ok) {
    await ctx.reply(`Could not list LoRAs (comfy-bridge HTTP ${res.status}).`);
    return;
  }
  const data = (await res.json()) as LorasPayload;
  await ctx.reply(formatLorasReply(data));
}

async function executeWorkflow(ctx: PublicCommandContext): Promise<void> {
  const file = ctx.interaction.options.getAttachment("file", true);
  const seed = ctx.interaction.options.getInteger("seed");
  const mode = parseEnhanceMode(ctx.interaction.options.getString("enhance"), "off");

  if (!validateWorkflowAttachmentName(file.name)) {
    await ctx.reply("Please attach a ComfyUI workflow file ending in `.json`.");
    return;
  }
  if (!file.url) {
    await ctx.reply("The attached workflow file is missing a download URL.");
    return;
  }

  const fileName = file.name ?? "workflow.json";

  if (mode === "off") {
    const payload: Record<string, unknown> = {
      workflow_url: file.url,
      channel_id: ctx.channelId,
      post_to_discord: true,
    };
    if (seed !== null) payload.seed = seed;

    const start = ctx.deps.now();
    let res: Response;
    try {
      res = await ctx.deps.fetch(`${ctx.services.comfyBridgeUrl}/workflow`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: combineSignal(ctx.signal, COMFY_TIMEOUT_MS),
      });
    } catch (err) {
      await ctx.reply(`Workflow execution failed: comfy-bridge is ${formatErrorBrief(err)}.`);
      return;
    }
    if (!res.ok) {
      const errText = (await res.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
      await ctx.reply(`Workflow execution failed (comfy-bridge HTTP ${res.status}${errText ? `: ${errText}` : ""}).`);
      return;
    }
    const data = (await res.json()) as { source_format?: string; node_count?: number; files?: string[] };
    const elapsedSec = ((ctx.deps.now() - start) / 1000).toFixed(1);
    const fileCount = Array.isArray(data.files) ? data.files.length : 0;
    await ctx.reply(
      [
        `Workflow \`${fileName}\` completed.`,
        `Format: ${data.source_format ?? "unknown"} | Nodes: ${data.node_count ?? "?"} | Outputs: ${fileCount} | Time: ${elapsedSec}s`,
      ].join("\n"),
    );
    return;
  }

  if (!validateDiscordCdnUrl(file.url)) {
    await ctx.reply("Workflow enhancement only supports HTTPS Discord attachment URLs.");
    return;
  }

  let rawText: string;
  try {
    const downloadRes = await ctx.deps.fetch(file.url, {
      signal: combineSignal(ctx.signal, WORKFLOW_FETCH_TIMEOUT_MS),
    });
    if (!downloadRes.ok) {
      await ctx.reply(`Could not download workflow attachment (HTTP ${downloadRes.status}).`);
      return;
    }
    rawText = await readCappedResponseText(downloadRes, MAX_WORKFLOW_BYTES);
  } catch (err) {
    await ctx.reply(`Could not download workflow attachment: ${formatErrorBrief(err)}.`);
    return;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    await ctx.reply(`The attached file \`${fileName}\` is not valid JSON.`);
    return;
  }
  if (!isPlainObject(parsedJson)) {
    await ctx.reply(`The attached workflow \`${fileName}\` must be a JSON object.`);
    return;
  }

  let originalPrompt: string;
  let apiPrompt: Record<string, unknown> | undefined;
  if (Array.isArray(parsedJson.nodes) && Array.isArray(parsedJson.links)) {
    let inspectRes: Response;
    try {
      inspectRes = await ctx.deps.fetch(`${ctx.services.comfyBridgeUrl}/workflow/inspect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflow_url: file.url }),
        signal: combineSignal(ctx.signal, WORKFLOW_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      await ctx.reply(`Could not inspect UI workflow: comfy-bridge is ${formatErrorBrief(err)}.`);
      return;
    }
    if (!inspectRes.ok) {
      const errText = (await inspectRes.text().catch(() => "")).slice(0, 200).replace(/\s+/g, " ").trim();
      await ctx.reply(
        `Could not inspect UI workflow (comfy-bridge HTTP ${inspectRes.status}${errText ? `: ${errText}` : ""}).`,
      );
      return;
    }
    const inspectData = (await inspectRes.json()) as { prompt_text?: unknown };
    if (typeof inspectData.prompt_text !== "string" || !inspectData.prompt_text.trim()) {
      await ctx.reply(
        `No editable positive \`CLIPTextEncode\` prompt was found in \`${fileName}\`. Run with \`enhance: off\` instead.`,
      );
      return;
    }
    originalPrompt = inspectData.prompt_text;
  } else {
    const graph =
      "prompt" in parsedJson && isPlainObject(parsedJson.prompt) && !("nodes" in parsedJson)
        ? parsedJson.prompt
        : parsedJson;
    const found = extractApiWorkflowPrompt(graph);
    if (!found) {
      await ctx.reply(
        `No editable positive \`CLIPTextEncode\` node was found in \`${fileName}\`. Run with \`enhance: off\` instead.`,
      );
      return;
    }
    originalPrompt = found.prompt;
    apiPrompt = graph;
  }

  const target: PendingGenerationTarget = {
    kind: "workflow",
    channelId: ctx.channelId,
    workflowUrl: file.url,
    fileName,
    ...(apiPrompt ? { apiPrompt } : {}),
    ...(seed !== null ? { seed } : {}),
  };

  const enhanced = await runEnhance(originalPrompt, ctx.profile, ctx.signal, ctx.deps);

  if (mode === "review") {
    const review = ctx.deps.reviewStore.create(
      {
        userId: ctx.interaction.user.id,
        guildId: ctx.interaction.guildId ?? "",
        roomId: ctx.roomId,
        originalPrompt,
        enhancedPrompt: enhanced.ok ? enhanced.enhancedPrompt : null,
        target,
      },
      ctx.deps.now(),
    );
    const note = enhanced.ok
      ? `Enhanced in ${(enhanced.latencyMs / 1000).toFixed(1)}s.`
      : `Enhancement failed (${enhanced.error}).`;
    await ctx.interaction.editReply({
      content: formatPromptReviewMessage(review, note, ctx.aliases),
      components: buildPromptReviewComponents(review),
      allowedMentions: { parse: [] },
    });
    return;
  }

  const promptUsed = enhanced.ok ? enhanced.enhancedPrompt : originalPrompt;
  const result = await runTargetGeneration(target, promptUsed, ctx.services, ctx.signal, ctx.deps);
  if (!result.ok) {
    await ctx.reply(`Workflow execution failed: ${result.error}`);
    return;
  }

  const enhanceLine = enhanced.ok
    ? `**Enhanced prompt:** ${enhanced.enhancedPrompt.slice(0, 1200)}`
    : `**Prompt used (enhancement fallback — ${enhanced.error}):** ${originalPrompt.slice(0, 1200)}`;
  const enhanceTime = (enhanced.latencyMs / 1000).toFixed(1);
  await ctx.reply(
    [result.headline, enhanceLine, `${result.details} | Enhance: ${enhanceTime}s | Gen: ${result.elapsedSec}s`].join("\n"),
  );
}

async function executeWeather(ctx: PublicCommandContext): Promise<void> {
  const location = ctx.interaction.options.getString("location", true).trim();
  const geocode = async (query: string) => {
    const res = await ctx.deps.fetch(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=1&language=en&format=json`,
      { headers: { "User-Agent": DEFAULT_USER_AGENT }, signal: combineSignal(ctx.signal, WEATHER_TIMEOUT_MS) },
    );
    if (!res.ok) throw new Error(`geocoding HTTP ${res.status}`);
    const body = (await res.json()) as { results?: Array<Record<string, unknown>> };
    return body.results ?? [];
  };

  let places = await geocode(location);
  if (places.length === 0 && location.includes(",")) {
    places = await geocode(location.split(",")[0]!.trim());
  }
  if (places.length === 0) {
    await ctx.reply(`Could not find location **${location}**.`);
    return;
  }

  const place = places[0]!;
  const lat = Number(place.latitude);
  const lon = Number(place.longitude);
  const forecastUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code` +
    `&daily=temperature_2m_max,temperature_2m_min,weather_code&temperature_unit=fahrenheit` +
    `&wind_speed_unit=mph&timezone=auto&forecast_days=3`;

  const fcRes = await ctx.deps.fetch(forecastUrl, {
    headers: { "User-Agent": DEFAULT_USER_AGENT },
    signal: combineSignal(ctx.signal, WEATHER_TIMEOUT_MS),
  });
  if (!fcRes.ok) {
    await ctx.reply(`Weather forecast failed (HTTP ${fcRes.status}).`);
    return;
  }

  const data = (await fcRes.json()) as Record<string, unknown>;
  const current = (data.current ?? {}) as Record<string, unknown>;
  const daily = (data.daily ?? {}) as Record<string, unknown[]>;
  const dates = (daily.time ?? []) as string[];
  const highs = (daily.temperature_2m_max ?? []) as Array<number | null>;
  const lows = (daily.temperature_2m_min ?? []) as Array<number | null>;
  const codes = (daily.weather_code ?? []) as Array<number | undefined>;

  const report: WeatherReport = {
    location: [place.name, place.admin1, place.country].filter(Boolean).join(", ") || location,
    timezone: typeof data.timezone === "string" ? data.timezone : undefined,
    current: {
      temperatureF: typeof current.temperature_2m === "number" ? current.temperature_2m : undefined,
      feelsLikeF: typeof current.apparent_temperature === "number" ? current.apparent_temperature : undefined,
      humidityPct: typeof current.relative_humidity_2m === "number" ? current.relative_humidity_2m : undefined,
      windMph: typeof current.wind_speed_10m === "number" ? current.wind_speed_10m : undefined,
      weatherCode: typeof current.weather_code === "number" ? current.weather_code : undefined,
    },
    forecast: dates.map((date, idx) => ({
      date,
      highF: typeof highs[idx] === "number" ? highs[idx]! : null,
      lowF: typeof lows[idx] === "number" ? lows[idx]! : null,
      weatherCode: typeof codes[idx] === "number" ? codes[idx] : undefined,
    })),
  };

  await ctx.reply(formatWeatherReply(report));
}

async function executeSearch(ctx: PublicCommandContext): Promise<void> {
  const query = ctx.interaction.options.getString("query", true).trim();
  const maxResults = Math.max(1, Math.min(ctx.interaction.options.getInteger("max_results") ?? 5, 10));
  const url = `${ctx.services.searxngUrl}/search?format=json&q=${encodeURIComponent(query)}`;

  let res: Response;
  try {
    res = await ctx.deps.fetch(url, {
      headers: { "User-Agent": DEFAULT_USER_AGENT, Accept: "application/json" },
      signal: combineSignal(ctx.signal, SEARCH_TIMEOUT_MS),
    });
  } catch (err) {
    await ctx.reply(`Search failed: SearXNG is ${formatErrorBrief(err)}.`);
    return;
  }
  if (!res.ok) {
    await ctx.reply(`Search failed (SearXNG HTTP ${res.status}).`);
    return;
  }
  const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
  const items: SearchResultItem[] = (data.results ?? []).slice(0, maxResults).map((entry) => ({
    title: String(entry.title ?? "").trim(),
    url: String(entry.url ?? "").trim(),
    snippet: String(entry.content ?? "").trim(),
  }));
  await ctx.reply(formatSearchReply(query, items));
}

async function executeDraw(ctx: PublicCommandContext): Promise<void> {
  const prompt = ctx.interaction.options.getString("prompt", true).trim();
  const format = ctx.interaction.options.getString("format") ?? "svg";
  const text = `Use the draw_media tool with format='${format}' to render the following request and post it directly to this channel:\n\n${prompt}`;

  let responded = false;
  const message = buildSyntheticMessage(ctx, text, () => {
    responded = true;
  });
  const result = await ctx.receive(message);
  if (result === false && !responded) {
    await ctx.reply(`${ctx.displayName} could not process that draw request right now.`);
  }
}

async function executeAsk(ctx: PublicCommandContext): Promise<void> {
  const prompt = ctx.interaction.options.getString("prompt", true).trim();
  let responded = false;
  const message = buildSyntheticMessage(ctx, prompt, () => {
    responded = true;
  });
  const result = await ctx.receive(message);
  if (result === false && !responded) {
    await ctx.reply(`${ctx.displayName} could not process that request right now.`);
  }
}

const COMMAND_SPECS: Readonly<Record<PublicCommandKey, CommandSpec>> = {
  model: {
    key: "model",
    description: "Show the active LLM model details and endpoint reachability",
    deferMode: "public",
    execute: executeModel,
  },
  status: {
    key: "status",
    description: "Check health of LLM, ComfyUI, SearXNG, draw, and shell services",
    deferMode: "public",
    execute: executeStatus,
  },
  help: {
    key: "help",
    description: "List available slash commands and capabilities",
    deferMode: "ephemeral",
    execute: executeHelp,
  },
  imagine: {
    key: "imagine",
    description: "Generate an image with the wish pipeline",
    options: [
      {
        name: "prompt",
        description: "Image generation prompt",
        type: ApplicationCommandOptionType.String,
        required: true,
      },
      {
        name: "aspect",
        description: "Aspect ratio",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "16:9 (Wallpaper)", value: "16:9 (Wallpaper)" },
          { name: "9:16 (Portrait-Wide)", value: "9:16 (Portrait-Wide)" },
          { name: "1:1 (Standard)", value: "1:1 (Standard)" },
          { name: "2:3 (Portrait Photo)", value: "2:3 (Portrait Photo)" },
          { name: "3:2 (Photo)", value: "3:2 (Photo)" },
          { name: "3:4 (Portrait Standard)", value: "3:4 (Portrait Standard)" },
          { name: "4:3 (Standard)", value: "4:3 (Standard)" },
        ],
      },
      {
        name: "boobs",
        description: "Optional anatomy toggle from wish.yaml",
        type: ApplicationCommandOptionType.Boolean,
        required: false,
      },
      {
        name: "size",
        description: "Output size option from wish.yaml",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "(Default)", value: "(Default)" },
          { name: "Smaller", value: "Smaller" },
          { name: "Bigger", value: "Bigger" },
        ],
      },
      {
        name: "steps",
        description: "Add extra sampling steps",
        type: ApplicationCommandOptionType.Boolean,
        required: false,
      },
      {
        name: "megapixels",
        description: "Base render size in MP (default 1 = 4K after upscale)",
        type: ApplicationCommandOptionType.Integer,
        required: false,
        minValue: 1,
        maxValue: 4,
      },
      {
        name: "nsfw_lora",
        description: "NSFW LoRA preset",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "Pussy Poses v4.2.1 (best)", value: "krea2_better_pussy_poses_v4.2.1.safetensors" },
          { name: "MysticXXX v3", value: "MysticXXX_KREA2_v3.safetensors" },
          { name: "RawGirl V3", value: "RawGirlV3.safetensors" },
          { name: "KNP v4.3 EXP", value: "KNP_v4.3_EXP.safetensors" },
          { name: "KNP v4.1 pre", value: "KNPV4.1_pre.safetensors" },
        ],
      },
      {
        name: "upscale",
        description: "Upscale 4x after generation (default: on)",
        type: ApplicationCommandOptionType.Boolean,
        required: false,
      },
      {
        name: "seed",
        description: "Optional RNG seed",
        type: ApplicationCommandOptionType.Integer,
        required: false,
      },
      {
        name: "enhance",
        description: "Prompt enhancement mode (default: auto)",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "Auto (enhance & generate)", value: "auto" },
          { name: "Review (private preview & approve)", value: "review" },
          { name: "Off (use raw prompt)", value: "off" },
        ],
      },
    ],
    deferMode: (input) => (parseEnhanceMode(input.options.getString("enhance"), "auto") === "off" ? "public" : "ephemeral"),
    execute: executeImagine,
  },
  upscale: {
    key: "upscale",
    description: "Upscale an image with the wish pipeline",
    options: [
      {
        name: "image",
        description: "Image attachment to upscale",
        type: ApplicationCommandOptionType.Attachment,
        required: false,
      },
      {
        name: "wish_id",
        description: "Request id of a published wish to upscale its untouched png",
        type: ApplicationCommandOptionType.String,
        required: false,
      },
      {
        name: "mode",
        description: "Upscale mode",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "HDR Upscale", value: "HDR" },
          { name: "Standard Upscale", value: "Standard" },
        ],
      },
      {
        name: "describe",
        description: "Optional description for the upscale",
        type: ApplicationCommandOptionType.String,
        required: false,
      },
    ],
    deferMode: "public",
    execute: executeUpscale,
  },
  loras: {
    key: "loras",
    description: "List installed ComfyUI LoRAs and diffusion models",
    deferMode: "public",
    execute: executeLoras,
  },
  workflow: {
    key: "workflow",
    description: "Run an attached ComfyUI workflow JSON file",
    options: [
      {
        name: "file",
        description: "ComfyUI workflow .json attachment",
        type: ApplicationCommandOptionType.Attachment,
        required: true,
      },
      {
        name: "seed",
        description: "Optional RNG seed override",
        type: ApplicationCommandOptionType.Integer,
        required: false,
      },
      {
        name: "enhance",
        description: "Prompt enhancement mode (default: off)",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "Off (use workflow as-is)", value: "off" },
          { name: "Auto (enhance prompt & run)", value: "auto" },
          { name: "Review (private preview & approve)", value: "review" },
        ],
      },
    ],
    deferMode: (input) => (parseEnhanceMode(input.options.getString("enhance"), "off") === "off" ? "public" : "ephemeral"),
    execute: executeWorkflow,
  },
  weather: {
    key: "weather",
    description: "Get live weather and 3-day forecast for a location",
    options: [
      {
        name: "location",
        description: "City name or City, State/Country",
        type: ApplicationCommandOptionType.String,
        required: true,
      },
    ],
    deferMode: "public",
    execute: executeWeather,
  },
  search: {
    key: "search",
    description: "Search the web via SearXNG",
    options: [
      {
        name: "query",
        description: "Search query",
        type: ApplicationCommandOptionType.String,
        required: true,
      },
      {
        name: "max_results",
        description: "Number of results (1-10, default 5)",
        type: ApplicationCommandOptionType.Integer,
        required: false,
        minValue: 1,
        maxValue: 10,
      },
    ],
    deferMode: "public",
    execute: executeSearch,
  },
  draw: {
    key: "draw",
    description: "Render vector SVG, animated SVG, or GIF",
    options: [
      {
        name: "prompt",
        description: "What to draw or animate",
        type: ApplicationCommandOptionType.String,
        required: true,
      },
      {
        name: "format",
        description: "Output format (default: svg)",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: "SVG (static PNG + source)", value: "svg" },
          { name: "Animated SVG (GIF)", value: "animated_svg" },
          { name: "Multi-frame GIF", value: "gif" },
        ],
      },
    ],
    deferMode: "public",
    execute: executeDraw,
  },
  ask: {
    key: "ask",
    description: "Ask a question with full LLM and MCP tools",
    options: [
      {
        name: "prompt",
        description: "Question or instruction",
        type: ApplicationCommandOptionType.String,
        required: true,
      },
    ],
    deferMode: "public",
    execute: executeAsk,
  },
};

function resolveRoomContext(input: AutocompleteInteraction | ChatInputCommandInteraction): {
  channelId: string;
  roomId: string;
  isThread: boolean;
} {
  const channel = input.channel;
  const isThread = Boolean(channel?.isThread());
  const roomId = channel?.isThread() && channel.parentId ? channel.parentId : input.channelId;
  return { channelId: input.channelId, roomId, isThread };
}

function defaultLoadModels(modelsPath: string): ModelInfo[] {
  try {
    return parseModelsYaml(readFileSync(modelsPath, "utf-8"));
  } catch {
    return [];
  }
}

export function createPublicCommandsRuntime(
  profile: Public,
  overrides?: Partial<PublicCommandDeps>,
): PublicCommandsRuntime {
  const cfg = profile.slashCommands;
  if (!cfg) {
    return {
      commands: [],
      sync: async () => {},
      handle: async () => {},
    };
  }

  const displayName = cfg.displayName ?? profile.id;
  const modelsPath = cfg.modelsPath ?? join(homedir(), ".omp", "agent", "models.yml");
  const services = resolveServices(profile);
  const deps: PublicCommandDeps = {
    loadModels: overrides?.loadModels ?? (() => defaultLoadModels(modelsPath)),
    fetch: overrides?.fetch ?? globalThis.fetch,
    now: overrides?.now ?? Date.now,
    loraCache: overrides?.loraCache ?? new Map<string, LoraCacheEntry>(),
    reviewStore: overrides?.reviewStore ?? new PromptReviewStore(),
  };

  const aliases: Partial<Record<PublicCommandKey, string>> = {};
  const activeCommands: ChatInputApplicationCommandData[] = [];
  const commandMap = new Map<string, { name: string; spec: CommandSpec }>();

  for (const { key, name } of resolvedCommandEntries(cfg)) {
    const spec = COMMAND_SPECS[key];
    aliases[key] = name;
    const data: ChatInputApplicationCommandData = {
      name,
      description: spec.description,
      ...(spec.options ? { options: spec.options } : {}),
    };
    activeCommands.push(data);
    commandMap.set(name, { name, spec });
  }

  const expiredHint = (): string => {
    const parts: string[] = [];
    if (aliases.imagine) parts.push(`/${aliases.imagine}`);
    if (aliases.workflow) parts.push(`/${aliases.workflow}`);
    return parts.length > 0
      ? `This prompt review expired. Run ${parts.join(" or ")} again.`
      : "This prompt review expired. Run the command again.";
  };

  async function runReviewedGeneration(
    interaction: ButtonInteraction | ModalSubmitInteraction,
    review: PendingPromptReview,
    chosenPrompt: string,
    signal: AbortSignal,
  ): Promise<void> {
    review.status = "busy";
    await interaction.editReply({
      content: "Generating with ComfyUI...",
      components: [],
      allowedMentions: { parse: [] },
    });

    let result: GenerationRunResult;
    try {
      result = await runTargetGeneration(review.target, chosenPrompt, services, signal, deps);
    } catch (err) {
      result = { ok: false, error: formatErrorBrief(err) };
    }
    if (result.ok) {
      review.status = "done";
      deps.reviewStore.delete(review.id);
      const summary = truncateDiscord(
        [
          result.headline,
          `**Prompt used:** ${chosenPrompt.slice(0, 1200)}`,
          `${result.details} | Time: ${result.elapsedSec}s`,
        ].join("\n"),
      );
      await interaction.editReply({ content: summary, components: [], allowedMentions: { parse: [] } });
      return;
    }

    review.status = "pending";
    await interaction.editReply({
      content: formatPromptReviewMessage(review, `Generation failed: ${result.error}`, aliases),
      components: buildPromptReviewComponents(review),
      allowedMentions: { parse: [] },
    });
  }

  async function handleAutocomplete(input: AutocompleteInteraction, signal: AbortSignal): Promise<void> {
    const { roomId } = resolveRoomContext(input);
    const focused = input.options.getFocused(true);
    if (
      !aliases.imagine ||
      input.commandName !== aliases.imagine ||
      focused.name !== "lora" ||
      !isAllowedChannel(profile, input.guildId, roomId)
    ) {
      await input.respond([]).catch(() => {});
      return;
    }
    const query = String(focused.value ?? "").toLowerCase();
    const names = await fetchLoraNamesCached(services.comfyBridgeUrl, signal, deps);
    const choices = names
      .filter((name) => name.toLowerCase().includes(query))
      .slice(0, 25)
      .map((name) => {
        const safe = name.slice(0, 100);
        return { name: safe, value: safe };
      });
    await input.respond(choices).catch(() => {});
  }

  async function handleReviewButton(
    input: ButtonInteraction,
    reviewId: string,
    action: "approve" | "edit" | "regen" | "original" | "cancel",
    signal: AbortSignal,
  ): Promise<void> {
    const review = deps.reviewStore.get(reviewId, deps.now());
    if (!review) {
      await input.reply({
        content: expiredHint(),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (review.userId !== input.user.id) {
      await input.reply({
        content: "Only the user who started this prompt can manage it.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (review.status !== "pending") {
      await input.reply({
        content: "Already processing this prompt.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    if (action === "edit") {
      await input.showModal(buildEditPromptModal(review));
      return;
    }
    if (action === "cancel") {
      await input.deferUpdate();
      review.status = "cancelled";
      deps.reviewStore.delete(review.id);
      await input.editReply({
        content: "Cancelled. No image was generated.",
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (action === "regen") {
      await input.deferUpdate();
      review.status = "busy";
      await input.editReply({
        content: "Re-enhancing prompt...",
        components: [],
        allowedMentions: { parse: [] },
      });
      const enhanced = await runEnhanceWish(review.originalPrompt, profile, services, signal, deps);
      const note = enhanced.ok
        ? `Re-enhanced in ${(enhanced.latencyMs / 1000).toFixed(1)}s.`
        : `Re-enhance failed (${enhanced.error}). Keeping previous prompt.`;
      if (enhanced.ok) review.enhancedPrompt = enhanced.enhancedPrompt;
      review.status = "pending";
      await input.editReply({
        content: formatPromptReviewMessage(review, note, aliases),
        components: buildPromptReviewComponents(review),
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (action === "approve") {
      if (review.enhancedPrompt === null) {
        await input.reply({
          content: "No enhanced prompt available. Use Re-enhance, Edit Prompt, or Use Original.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      await input.deferUpdate();
      await runReviewedGeneration(input, review, review.enhancedPrompt, signal);
      return;
    }

    await input.deferUpdate();
    await runReviewedGeneration(input, review, review.originalPrompt, signal);
  }

  async function handleReviewModalSubmit(
    input: ModalSubmitInteraction,
    reviewId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const review = deps.reviewStore.get(reviewId, deps.now());
    if (!review) {
      await input.reply({
        content: expiredHint(),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (review.userId !== input.user.id) {
      await input.reply({
        content: "Only the user who started this prompt can manage it.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (review.status !== "pending") {
      await input.reply({
        content: "Already processing this prompt.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const fromMessage = input.isFromMessage();
    if (fromMessage) await input.deferUpdate();
    else await input.deferReply({ flags: MessageFlags.Ephemeral });

    const edited = input.fields.getTextInputValue("prompt").trim();
    if (!edited) {
      await input.editReply({
        content: "Prompt cannot be empty. Your review is still active.",
        ...(fromMessage ? { components: buildPromptReviewComponents(review) } : {}),
        allowedMentions: { parse: [] },
      });
      return;
    }

    await runReviewedGeneration(input, review, edited, signal);
  }

  return {
    commands: activeCommands,
    async sync(client, signal) {
      if (signal.aborted) return;
      const manager = client.application.commands;
      const currentGlobal = await manager.fetch();
      const clearedGlobal = currentGlobal.size > 0;
      if (clearedGlobal) await manager.set([]);

      for (const guildId of profile.discord.guilds) {
        if (signal.aborted) return;
        await manager.set(activeCommands, guildId);
      }

      console.log(
        `Synced ${activeCommands.length} slash command(s) for ${displayName} to ${profile.discord.guilds.length} guild(s)` +
          (clearedGlobal ? ` (cleared ${currentGlobal.size} stale global command(s)).` : "."),
      );
    },
    async handle(input, receive, signal) {
      if (signal.aborted || input.user.bot) return;

      if (input.isAutocomplete()) {
        await handleAutocomplete(input, signal);
        return;
      }

      if (input.isButton()) {
        const parsed = parseReviewCustomId(input.customId);
        if (!parsed || parsed.kind !== "button") return;
        const request = beginRequest({
          source: "button",
          label: `button:${parsed.action}`,
          sender: input.user.displayName || input.user.username,
          room: input.channelId ?? undefined,
        });
        try {
          await handleReviewButton(input, parsed.id, parsed.action, signal);
          request.finish("completed");
        } catch (err) {
          request.finish("failed", formatErrorBrief(err));
          throw err;
        }
        return;
      }

      if (input.isModalSubmit()) {
        const parsed = parseReviewCustomId(input.customId);
        if (!parsed || parsed.kind !== "modal") return;
        const request = beginRequest({
          source: "modal",
          label: "modal:prompt",
          sender: input.user.displayName || input.user.username,
          room: input.channelId ?? undefined,
        });
        try {
          await handleReviewModalSubmit(input, parsed.id, signal);
          request.finish("completed");
        } catch (err) {
          request.finish("failed", formatErrorBrief(err));
          throw err;
        }
        return;
      }

      if (!input.isChatInputCommand()) return;
      const entry = commandMap.get(input.commandName);
      if (!entry) return;

      const { channelId, roomId, isThread } = resolveRoomContext(input);
      const telemetryRequest = {
        source: "slash" as const,
        label: `/${entry.name}`,
        sender: input.user.displayName || input.user.username,
        room: roomId,
      };

      if (!isAllowedChannel(profile, input.guildId, roomId)) {
        beginRequest(telemetryRequest).finish("declined", "Channel not enabled");
        await input.reply({
          content: `${displayName} is not enabled in this channel.`,
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      const resolvedDeferMode =
        typeof entry.spec.deferMode === "function" ? entry.spec.deferMode(input) : entry.spec.deferMode;
      const isEphemeral = resolvedDeferMode === "ephemeral";
      await input.deferReply(isEphemeral ? { flags: MessageFlags.Ephemeral } : undefined);
      const request = beginRequest(telemetryRequest);

      let edited = false;
      const reply = async (content: string): Promise<void> => {
        const safeContent = truncateDiscord(content);
        if (!edited) {
          edited = true;
          await input.editReply({ content: safeContent, allowedMentions: { parse: [] } });
          return;
        }
        await input.followUp({
          content: safeContent,
          ...(isEphemeral ? { flags: MessageFlags.Ephemeral } : {}),
          allowedMentions: { parse: [] },
        });
      };

      const ctx: PublicCommandContext = {
        interaction: input,
        profile,
        displayName,
        services,
        aliases,
        activeCommands,
        roomId,
        channelId,
        isThread,
        receive,
        signal,
        reply,
        deps,
      };

      try {
        await entry.spec.execute(ctx);
        request.finish("completed");
      } catch (err) {
        request.finish("failed", formatErrorBrief(err));
        await reply(`Command \`/${entry.name}\` failed: ${formatErrorBrief(err)}.`);
      }
    },
  };
}

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ApplicationCommandOptionType,
  MessageFlags,
  type ChatInputApplicationCommandData,
  type ChatInputCommandInteraction,
  type Client,
  type Interaction,
} from "discord.js";
import { parse as parseYaml } from "yaml";
import type { Public, PublicCommandKey, PublicSlashCommands } from "../config.ts";
import type { Message, Receive } from "../platform.ts";
import { beginRequest } from "../telemetry.ts";

export const DISCORD_MAX_CHARS = 1950;
const PROBE_TIMEOUT_MS = 3_000;
const SEARCH_TIMEOUT_MS = 20_000;
const WEATHER_TIMEOUT_MS = 15_000;
const DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; PersephonePublicCommands/1.0)";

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

export interface ModelInfo {
  fullId: string;
  provider: string;
  modelId: string;
  displayName: string;
  baseUrl: string;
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
  searxngUrl: string | undefined;
  services: Readonly<Record<string, string>>;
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
  deferMode: "public" | "ephemeral";
  execute: (ctx: PublicCommandContext) => Promise<void>;
}

export interface PublicCommandDeps {
  loadModels: () => ModelInfo[];
  fetch: typeof globalThis.fetch;
  now: () => number;
}

export interface PublicCommandsRuntime {
  commands: readonly ChatInputApplicationCommandData[];
  sync: (client: Client<true>, signal: AbortSignal) => Promise<void>;
  handle: (input: Interaction, receive: Receive, signal: AbortSignal) => Promise<void>;
}

export interface WeatherForecastDay {
  date: string;
  highF: number | null;
  lowF: number | null;
  weatherCode?: number | undefined;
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

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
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

export function parseModelsYaml(rawText: string): ModelInfo[] {
  const parsed = parseYaml(rawText) as { providers?: Record<string, Record<string, unknown>> } | null;
  const providers = parsed?.providers;
  if (!providers || typeof providers !== "object") return [];

  const result: ModelInfo[] = [];
  for (const [provider, providerDef] of Object.entries(providers)) {
    if (!providerDef || typeof providerDef !== "object") continue;
    const baseUrl = typeof providerDef.baseUrl === "string" ? providerDef.baseUrl.replace(/\/+$/, "") : "";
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

function formatContextWindow(tokens: number | undefined): string {
  if (tokens === undefined) return "unknown";
  if (tokens >= 1_000_000) return `${(tokens / 1_048_576).toFixed(tokens % 1_048_576 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_024) return `${Math.round(tokens / 1_024)}K`;
  return String(tokens);
}

export function formatModelReply(
  configuredModel: string,
  info: ModelInfo | undefined,
  probe: ServiceProbeResult,
): string {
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
      const cond =
        day.weatherCode !== undefined ? (WMO_CODES[day.weatherCode] ?? `Code ${day.weatherCode}`) : "Unknown";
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

async function probeService(
  name: string,
  url: string,
  signal: AbortSignal,
  deps: PublicCommandDeps,
): Promise<ServiceProbeResult> {
  const start = deps.now();
  try {
    const res = await deps.fetch(url, { signal: combineSignal(signal, PROBE_TIMEOUT_MS) });
    const latencyMs = Math.max(0, deps.now() - start);
    if (!res.ok) return { name, ok: false, detail: `HTTP ${res.status}`, latencyMs };
    return { name, ok: true, detail: "online", latencyMs };
  } catch (err) {
    return { name, ok: false, detail: formatErrorBrief(err), latencyMs: Math.max(0, deps.now() - start) };
  }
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

  const tasks: Promise<ServiceProbeResult>[] = [
    info?.baseUrl
      ? probeService("LLM", `${info.baseUrl}/models`, ctx.signal, ctx.deps)
      : Promise.resolve<ServiceProbeResult>({ name: "LLM", ok: false, detail: "endpoint unknown", latencyMs: 0 }),
  ];
  if (ctx.searxngUrl) {
    tasks.push(probeService("searxng", `${ctx.searxngUrl}/`, ctx.signal, ctx.deps));
  }
  for (const [name, url] of Object.entries(ctx.services)) {
    tasks.push(probeService(name, url, ctx.signal, ctx.deps));
  }

  const probes = await Promise.all(tasks);
  await ctx.reply(formatStatusReply(ctx.displayName, modelId, ctx.profile.rooms.length, probes));
}

async function executeHelp(ctx: PublicCommandContext): Promise<void> {
  const commandLines = ctx.activeCommands.map((cmd) => `- \`/${cmd.name}\` — ${cmd.description}`);
  const lines = [
    `**${ctx.displayName} Slash Commands**`,
    ...commandLines,
    "",
    `**Also via \`@${ctx.displayName}\`**`,
    `Mention \`@${ctx.displayName}\` to chat with configured tools.`,
  ];
  await ctx.reply(truncateDiscord(lines.join("\n")));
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
  if (!ctx.searxngUrl) {
    await ctx.reply("Search is not configured (set `slashCommands.searxngUrl`).");
    return;
  }
  const query = ctx.interaction.options.getString("query", true).trim();
  const maxResults = Math.max(1, Math.min(ctx.interaction.options.getInteger("max_results") ?? 5, 10));
  const url = `${ctx.searxngUrl}/search?format=json&q=${encodeURIComponent(query)}`;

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
    description: "Check health of the active LLM and configured services",
    deferMode: "public",
    execute: executeStatus,
  },
  help: {
    key: "help",
    description: "List available slash commands",
    deferMode: "ephemeral",
    execute: executeHelp,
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
  ask: {
    key: "ask",
    description: "Send a prompt to the bot",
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

function resolveRoomContext(input: ChatInputCommandInteraction): {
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
  const rawSearxng = cfg.searxngUrl ?? profile.mcp?.env?.SEARXNG_URL;
  const searxngUrl = typeof rawSearxng === "string" && rawSearxng.trim() ? rawSearxng.trim().replace(/\/+$/, "") : undefined;
  const services = cfg.services ?? {};
  const deps: PublicCommandDeps = {
    loadModels: overrides?.loadModels ?? (() => defaultLoadModels(modelsPath)),
    fetch: overrides?.fetch ?? globalThis.fetch,
    now: overrides?.now ?? Date.now,
  };

  const activeCommands: ChatInputApplicationCommandData[] = [];
  const commandMap = new Map<string, { name: string; spec: CommandSpec }>();
  for (const { key, name } of resolvedCommandEntries(cfg)) {
    const spec = COMMAND_SPECS[key];
    const data: ChatInputApplicationCommandData = {
      name,
      description: spec.description,
      ...(spec.options ? { options: spec.options } : {}),
    };
    activeCommands.push(data);
    commandMap.set(name, { name, spec });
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
      if (signal.aborted || input.user.bot || !input.isChatInputCommand()) return;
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

      const isEphemeral = entry.spec.deferMode === "ephemeral";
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
        searxngUrl,
        services,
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

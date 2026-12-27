import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type EnhanceMode = "auto" | "review" | "off";

export interface LlmEndpoint {
  baseUrl: string;
  modelId: string;
  apiKey?: string | undefined;
}

export type EnhanceResult =
  | {
      ok: true;
      originalPrompt: string;
      enhancedPrompt: string;
      latencyMs: number;
    }
  | {
      ok: false;
      originalPrompt: string;
      error: string;
      latencyMs: number;
    };

export type ReviewStatus = "pending" | "busy" | "done" | "cancelled";

export type PendingGenerationTarget =
  | {
      kind: "wish";
      channelId: string;
      values: Record<string, unknown>;
      upscale?: boolean;
    }
  | {
      kind: "imagine";
      channelId: string;
      negativePrompt?: string | undefined;
      lora?: string | undefined;
      loraStrength?: number | undefined;
      width?: number | undefined;
      height?: number | undefined;
      steps?: number | undefined;
      seed?: number | undefined;
    }
  | {
      kind: "workflow";
      channelId: string;
      workflowUrl: string;
      fileName: string;
      apiPrompt?: Record<string, unknown> | undefined;
      seed?: number | undefined;
    };

export interface PendingPromptReview {
  id: string;
  userId: string;
  guildId: string;
  roomId: string;
  originalPrompt: string;
  enhancedPrompt: string | null;
  target: PendingGenerationTarget;
  createdAt: number;
  expiresAt: number;
  status: ReviewStatus;
}

export type ReviewAction = "approve" | "edit" | "regen" | "original" | "cancel";

export type ParsedReviewCustomId =
  | { kind: "button"; action: ReviewAction; id: string }
  | { kind: "modal"; id: string };

export const ENHANCER_SYSTEM_PROMPT = [
  "You are an expert image-generation prompt enhancer for Krea-2 Turbo and modern diffusion models.",
  "Rewrite the user's request into a single cohesive, vivid, visually grounded plain-text paragraph ready for image generation.",
  "Rules:",
  "- Preserve every subject, count, medium, style, color, action, spatial relationship, camera note, and quoted text the user specified. Never drop, contradict, or invent unrelated elements.",
  "- If the prompt is sparse, expand it with natural framing, camera perspective, lighting, atmosphere, material textures, and background composition that fit the subject.",
  "- If the prompt is already detailed, lightly polish clarity and flow without burying the user's exact intent or overloading buzzwords.",
  "- Render any requested visible text faithfully inside quotation marks.",
  "- Output ONLY the enhanced prompt as one plain-text paragraph. No markdown, bullet lists, headings, labels (like 'Enhanced prompt:'), planning tags, commentary, or wrapping quotes.",
].join("\n");

const DEFAULT_ENHANCE_TIMEOUT_MS = 45_000;
const DEFAULT_ENHANCE_MAX_TOKENS = 2048;
const DEFAULT_REVIEW_TTL_MS = 600_000;
const DEFAULT_REVIEW_MAX_ENTRIES = 128;
const MAX_ENHANCED_PROMPT_CHARS = 1500;
const ALLOWED_WORKFLOW_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const REVIEW_ACTIONS = new Set<ReviewAction>(["approve", "edit", "regen", "original", "cancel"]);
const REVIEW_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function cleanEnhancedPrompt(raw: string): string {
  let text = raw.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, " ").trim();
  text = text.replace(/^(?:\*\*|__)?(?:enhanced\s+prompt|final\s+prompt|prompt)(?:\*\*|__)?\s*:\s*/i, "").trim();

  for (let i = 0; i < 2; i++) {
    if (text.length >= 2) {
      const first = text[0];
      const last = text[text.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === "`" && last === "`")) {
        text = text.slice(1, -1).trim();
        continue;
      }
    }
    break;
  }

  text = text.replace(/\s+/g, " ").trim();
  if (text.length > MAX_ENHANCED_PROMPT_CHARS) {
    text = text.slice(0, MAX_ENHANCED_PROMPT_CHARS).trimEnd();
  }
  return text;
}

function scrubErrorText(err: unknown, secret?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  let cleaned = raw.replace(/\s+/g, " ").trim();
  cleaned = cleaned.replace(/https?:\/\/[^@\s]+@/gi, "https://[redacted]@");
  if (secret && secret.trim()) {
    cleaned = cleaned.split(secret.trim()).join("[redacted]");
  }
  if (/timeout|aborted/i.test(cleaned)) return "timed out";
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|unable to connect/i.test(cleaned)) return "unreachable";
  return cleaned.slice(0, 160) || "request failed";
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return AbortSignal.any([signal, timeout]);
}

export async function enhancePrompt(
  rawPrompt: string,
  endpoint: LlmEndpoint,
  opts?: {
    fetch?: typeof globalThis.fetch;
    signal?: AbortSignal;
    now?: () => number;
    timeoutMs?: number;
    maxTokens?: number;
    systemPrompt?: string | undefined;
  },
): Promise<EnhanceResult> {
  const fetchFn = opts?.fetch ?? globalThis.fetch;
  const nowFn = opts?.now ?? Date.now;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_ENHANCE_TIMEOUT_MS;
  const maxTokens = opts?.maxTokens ?? DEFAULT_ENHANCE_MAX_TOKENS;
  const start = nowFn();

  const baseUrl = endpoint.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (endpoint.apiKey && endpoint.apiKey.trim()) {
    headers.Authorization = `Bearer ${endpoint.apiKey.trim()}`;
  }

  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: endpoint.modelId,
        messages: [
          { role: "system", content: opts?.systemPrompt ?? ENHANCER_SYSTEM_PROMPT },
          { role: "user", content: rawPrompt },
        ],
        max_tokens: maxTokens,
        temperature: 0.7,
      }),
      signal: combineSignal(opts?.signal, timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      originalPrompt: rawPrompt,
      error: scrubErrorText(err, endpoint.apiKey),
      latencyMs: Math.max(0, nowFn() - start),
    };
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const detail = body ? scrubErrorText(body, endpoint.apiKey) : "";
    return {
      ok: false,
      originalPrompt: rawPrompt,
      error: detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`,
      latencyMs: Math.max(0, nowFn() - start),
    };
  }

  let data: { choices?: Array<{ message?: { content?: unknown } }> };
  try {
    data = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
  } catch (err) {
    return {
      ok: false,
      originalPrompt: rawPrompt,
      error: `invalid JSON response: ${scrubErrorText(err, endpoint.apiKey)}`,
      latencyMs: Math.max(0, nowFn() - start),
    };
  }

  const rawContent = data.choices?.[0]?.message?.content;
  const enhancedPrompt = typeof rawContent === "string" ? cleanEnhancedPrompt(rawContent) : "";
  const latencyMs = Math.max(0, nowFn() - start);
  if (!enhancedPrompt) {
    return {
      ok: false,
      originalPrompt: rawPrompt,
      error: "model returned an empty prompt",
      latencyMs,
    };
  }

  return {
    ok: true,
    originalPrompt: rawPrompt,
    enhancedPrompt,
    latencyMs,
  };
}

export class PromptReviewStore {
  private readonly entries = new Map<string, PendingPromptReview>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(opts?: { ttlMs?: number; maxEntries?: number }) {
    this.ttlMs = opts?.ttlMs ?? DEFAULT_REVIEW_TTL_MS;
    this.maxEntries = opts?.maxEntries ?? DEFAULT_REVIEW_MAX_ENTRIES;
  }

  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(id);
      }
    }
  }

  create(
    params: {
      userId: string;
      guildId: string;
      roomId: string;
      originalPrompt: string;
      enhancedPrompt: string | null;
      target: PendingGenerationTarget;
    },
    now = Date.now(),
  ): PendingPromptReview {
    this.prune(now);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    let id = randomBytes(6).toString("hex");
    while (this.entries.has(id)) {
      id = randomBytes(6).toString("hex");
    }

    const entry: PendingPromptReview = {
      id,
      userId: params.userId,
      guildId: params.guildId,
      roomId: params.roomId,
      originalPrompt: params.originalPrompt,
      enhancedPrompt: params.enhancedPrompt,
      target: params.target,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      status: "pending",
    };
    this.entries.set(id, entry);
    return entry;
  }

  get(id: string, now = Date.now()): PendingPromptReview | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(id);
      return undefined;
    }
    return entry;
  }

  delete(id: string): void {
    this.entries.delete(id);
  }
}

export function encodeReviewCustomId(action: ReviewAction, id: string): string {
  return `ozpe:${action}:${id}`;
}

export function encodeReviewModalCustomId(id: string): string {
  return `ozpe:modal:${id}`;
}

export function parseReviewCustomId(customId: string): ParsedReviewCustomId | null {
  const parts = customId.split(":");
  if (parts.length !== 3 || parts[0] !== "ozpe") return null;
  const kind = parts[1] ?? "";
  const id = parts[2] ?? "";
  if (!REVIEW_ID_RE.test(id)) return null;
  if (kind === "modal") {
    return { kind: "modal", id };
  }
  if (REVIEW_ACTIONS.has(kind as ReviewAction)) {
    return { kind: "button", action: kind as ReviewAction, id };
  }
  return null;
}

function isNodeLink(value: unknown): value is [string | number, number] {
  return Array.isArray(value) && value.length >= 2 && (typeof value[0] === "string" || typeof value[0] === "number");
}

function getClipTextPrompt(
  graph: Record<string, unknown>,
  nodeId: string,
): { nodeId: string; prompt: string } | null {
  const rawNode = graph[nodeId];
  if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) return null;
  const node = rawNode as Record<string, unknown>;
  if (node.class_type !== "CLIPTextEncode") return null;
  const inputs = node.inputs;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return null;
  const text = (inputs as Record<string, unknown>).text;
  if (typeof text !== "string") return null;
  return { nodeId, prompt: text };
}

function nodeInputs(graph: Record<string, unknown>, nodeId: string): Record<string, unknown> | null {
  const rawNode = graph[nodeId];
  if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) return null;
  const inputs = (rawNode as Record<string, unknown>).inputs;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return null;
  return inputs as Record<string, unknown>;
}

function resolveChainTarget(
  graph: Record<string, unknown>,
  startId: string,
): { nodeId: string; prompt: string } | null {
  const visited = new Set<string>();
  let current = startId;
  while (!visited.has(current)) {
    visited.add(current);
    const target = getClipTextPrompt(graph, current);
    if (target) return target;
    const inputs = nodeInputs(graph, current);
    if (!inputs) return null;
    const next = Object.values(inputs).find(isNodeLink);
    if (!next) return null;
    current = String(next[0]);
  }
  return null;
}

export function extractApiWorkflowPrompt(graph: Record<string, unknown>): { nodeId: string; prompt: string } | null {
  const negativeNodeIds = new Set<string>();
  for (const rawNode of Object.values(graph)) {
    if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) continue;
    const inputs = (rawNode as Record<string, unknown>).inputs;
    if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) continue;
    const negative = (inputs as Record<string, unknown>).negative;
    if (isNodeLink(negative)) {
      negativeNodeIds.add(String(negative[0]));
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const [nodeId, rawNode] of Object.entries(graph)) {
      if (negativeNodeIds.has(nodeId) || !rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) continue;
      const inputs = (rawNode as Record<string, unknown>).inputs;
      if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) continue;
      if (Object.values(inputs as Record<string, unknown>).some((v) => isNodeLink(v) && negativeNodeIds.has(String(v[0])))) {
        negativeNodeIds.add(nodeId);
        grew = true;
      }
    }
  }

  for (const rawNode of Object.values(graph)) {
    if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) continue;
    const inputs = (rawNode as Record<string, unknown>).inputs;
    if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) continue;
    const positive = (inputs as Record<string, unknown>).positive;
    if (isNodeLink(positive)) {
      const target = resolveChainTarget(graph, String(positive[0]));
      if (target && !negativeNodeIds.has(target.nodeId)) return target;
    }
  }

  for (const nodeId of Object.keys(graph)) {
    if (negativeNodeIds.has(nodeId)) continue;
    const target = getClipTextPrompt(graph, nodeId);
    if (target) return target;
  }

  return null;
}

export function applyApiWorkflowPrompt(
  graph: Record<string, unknown>,
  newPrompt: string,
): { graph: Record<string, unknown>; nodeId: string } | null {
  const target = extractApiWorkflowPrompt(graph);
  if (!target) return null;
  const existingNode = graph[target.nodeId] as Record<string, unknown>;
  const existingInputs = existingNode.inputs as Record<string, unknown>;
  const nextGraph: Record<string, unknown> = {
    ...graph,
    [target.nodeId]: {
      ...existingNode,
      inputs: {
        ...existingInputs,
        text: newPrompt,
      },
    },
  };
  return { graph: nextGraph, nodeId: target.nodeId };
}

interface ParsedProviderModel {
  provider: string;
  baseUrl: string;
  apiKeyEnvName?: string | undefined;
  modelId: string;
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseProviderModelsSimple(rawYaml: string): ParsedProviderModel[] {
  const results: ParsedProviderModel[] = [];
  let inProviders = false;
  let currentProvider = "";
  let currentBaseUrl = "";
  let currentApiKeyEnv = "";
  let inModels = false;

  for (const rawLine of rawYaml.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inProviders = trimmed === "providers:";
      currentProvider = "";
      currentBaseUrl = "";
      currentApiKeyEnv = "";
      inModels = false;
      continue;
    }

    if (!inProviders) continue;

    if (indent === 2 && trimmed.endsWith(":")) {
      currentProvider = trimmed.slice(0, -1).trim();
      currentBaseUrl = "";
      currentApiKeyEnv = "";
      inModels = false;
      continue;
    }

    if (!currentProvider) continue;

    if (indent === 4) {
      if (trimmed.startsWith("baseUrl:")) {
        currentBaseUrl = unquoteYamlValue(trimmed.slice("baseUrl:".length)).replace(/\/+$/, "");
        inModels = false;
      } else if (trimmed.startsWith("apiKey:")) {
        currentApiKeyEnv = unquoteYamlValue(trimmed.slice("apiKey:".length));
        inModels = false;
      } else if (trimmed === "models:") {
        inModels = true;
      } else {
        inModels = false;
      }
      continue;
    }

    if (inModels && indent >= 6) {
      const match = trimmed.match(/^-\s*id:\s*(.+)$/);
      if (match?.[1]) {
        const modelId = unquoteYamlValue(match[1]);
        if (modelId) {
          results.push({
            provider: currentProvider,
            baseUrl: currentBaseUrl,
            ...(currentApiKeyEnv ? { apiKeyEnvName: currentApiKeyEnv } : {}),
            modelId,
          });
        }
      }
    }
  }

  return results;
}

export function resolveActiveLlmEndpointFromFiles(
  configPath: string,
  modelsPath = join(homedir(), ".omp", "agent", "models.yml"),
): LlmEndpoint | null {
  let targetModel = "";
  try {
    const rawConfig = JSON.parse(readFileSync(configPath, "utf-8")) as {
      profiles?: Array<{ model?: unknown }>;
    };
    const model = rawConfig.profiles?.[0]?.model;
    if (typeof model === "string") {
      targetModel = model.trim();
    }
  } catch {
    return null;
  }
  if (!targetModel) return null;

  let entries: ParsedProviderModel[];
  try {
    entries = parseProviderModelsSimple(readFileSync(modelsPath, "utf-8"));
  } catch {
    return null;
  }

  const matched = entries.find((e) => `${e.provider}/${e.modelId}` === targetModel || e.modelId === targetModel);
  if (!matched || !matched.baseUrl) return null;

  const envKeyName = matched.apiKeyEnvName;
  const apiKey = (envKeyName ? process.env[envKeyName] : undefined) || process.env.LOCAL_LLM_API_KEY;
  const cleanKey = apiKey?.trim();

  return {
    baseUrl: matched.baseUrl,
    modelId: matched.modelId,
    ...(cleanKey ? { apiKey: cleanKey } : {}),
  };
}

export function validateDiscordCdnUrl(rawUrl: string): boolean {
  const cleaned = rawUrl.trim();
  if (!cleaned) return false;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!ALLOWED_WORKFLOW_HOSTS.has(host)) return false;
  if (parsed.username || parsed.password) return false;
  return true;
}

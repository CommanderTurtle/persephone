import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PromptReviewStore,
  applyApiWorkflowPrompt,
  cleanEnhancedPrompt,
  encodeReviewCustomId,
  encodeReviewModalCustomId,
  enhancePrompt,
  extractApiWorkflowPrompt,
  parseReviewCustomId,
  resolveActiveLlmEndpointFromFiles,
  validateDiscordCdnUrl,
} from "../src/platforms/prompt-enhancer.ts";

describe("cleanEnhancedPrompt", () => {
  test("strips think tags, leading labels, wrapping quotes, collapses whitespace, and caps at 1500 chars", () => {
    const raw = `<think>Let me analyze framing and lighting.\nPlan: golden hour.</think>\nEnhanced prompt: "  A red fox\n\nleaping over   a mossy log at dusk.  "`;
    expect(cleanEnhancedPrompt(raw)).toBe("A red fox leaping over a mossy log at dusk.");

    expect(cleanEnhancedPrompt("Prompt: 'Quiet cabin in snow'")).toBe("Quiet cabin in snow");
    expect(cleanEnhancedPrompt("`Neon rain over Tokyo alley`")).toBe("Neon rain over Tokyo alley");

    const long = `A ${"word ".repeat(500)}`;
    expect(cleanEnhancedPrompt(long).length).toBeLessThanOrEqual(1500);
  });
});

describe("enhancePrompt", () => {
  test("sends max_tokens 2048, temperature 0.7, Authorization header, and cleans returned content", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};

    const res = await enhancePrompt(
      "a cat on a roof",
      { baseUrl: "http://host.docker.internal:8081/v1/", modelId: "Muse-30B", apiKey: "secret-key" },
      {
        now: (() => {
          let t = 1000;
          return () => {
            const v = t;
            t += 250;
            return v;
          };
        })(),
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          seenUrl = String(input);
          seenHeaders = (init?.headers ?? {}) as Record<string, string>;
          seenBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    reasoning_content: "thinking...",
                    content: 'Enhanced prompt: "A ginger tabby cat perched on sunlit terracotta roof tiles."',
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }) as typeof globalThis.fetch,
      },
    );

    expect(seenUrl).toBe("http://host.docker.internal:8081/v1/chat/completions");
    expect(seenHeaders.Authorization).toBe("Bearer secret-key");
    expect(seenBody.model).toBe("Muse-30B");
    expect(seenBody.max_tokens).toBe(2048);
    expect(seenBody.temperature).toBe(0.7);
    expect(res).toEqual({
      ok: true,
      originalPrompt: "a cat on a roof",
      enhancedPrompt: "A ginger tabby cat perched on sunlit terracotta roof tiles.",
      latencyMs: 250,
    });
  });

  test("omits Authorization header when apiKey is missing and scrubs errors", async () => {
    let seenHeaders: Record<string, string> = {};
    const emptyRes = await enhancePrompt(
      "a tree",
      { baseUrl: "http://llm:8081/v1", modelId: "m1" },
      {
        fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          seenHeaders = (init?.headers ?? {}) as Record<string, string>;
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "" } }] }),
            { status: 200 },
          );
        }) as typeof globalThis.fetch,
      },
    );
    expect("Authorization" in seenHeaders).toBe(false);
    expect(emptyRes.ok).toBe(false);

    const httpRes = await enhancePrompt(
      "a tree",
      { baseUrl: "http://llm:8081/v1", modelId: "m1", apiKey: "top-secret" },
      {
        fetch: (async () => new Response("server boom top-secret", { status: 500 })) as unknown as typeof globalThis.fetch,
      },
    );
    expect(httpRes.ok).toBe(false);
    if (!httpRes.ok) {
      expect(httpRes.error).toContain("HTTP 500");
      expect(httpRes.error).not.toContain("top-secret");
    }
  });
});

describe("PromptReviewStore and custom IDs", () => {
  test("supports create, get, delete, TTL expiry, and maxEntries eviction", () => {
    const store = new PromptReviewStore({ ttlMs: 1000, maxEntries: 2 });
    const first = store.create(
      {
        userId: "u1",
        guildId: "g1",
        roomId: "r1",
        originalPrompt: "first",
        enhancedPrompt: "first enhanced",
        target: { kind: "imagine", channelId: "c1" },
      },
      100,
    );
    const second = store.create(
      {
        userId: "u1",
        guildId: "g1",
        roomId: "r1",
        originalPrompt: "second",
        enhancedPrompt: "second enhanced",
        target: { kind: "imagine", channelId: "c1" },
      },
      200,
    );
    const third = store.create(
      {
        userId: "u1",
        guildId: "g1",
        roomId: "r1",
        originalPrompt: "third",
        enhancedPrompt: "third enhanced",
        target: { kind: "imagine", channelId: "c1" },
      },
      300,
    );
    expect(store.get(first.id, 300)).toBeUndefined();
    expect(store.get(second.id, 300)?.originalPrompt).toBe("second");
    expect(store.get(third.id, 300)?.originalPrompt).toBe("third");
    expect(store.get(second.id, 1200)).toBeUndefined();
    store.delete(third.id);
    expect(store.get(third.id, 300)).toBeUndefined();
  });

  test("round-trips button and modal custom IDs", () => {
    const approveId = encodeReviewCustomId("approve", "abc123def456");
    expect(parseReviewCustomId(approveId)).toEqual({ kind: "button", action: "approve", id: "abc123def456" });
    const modalId = encodeReviewModalCustomId("abc123def456");
    expect(parseReviewCustomId(modalId)).toEqual({ kind: "modal", id: "abc123def456" });
    expect(parseReviewCustomId("other:approve:abc")).toBeNull();
  });
});

describe("API workflow prompt helpers and URL guard", () => {
  test("extracts positive prompt, skips negative, and applies immutably", () => {
    const graph = {
      "1": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["10", 0] } },
      "2": { class_type: "CLIPTextEncode", inputs: { text: "a blue whale", clip: ["10", 0] } },
      "3": { class_type: "KSampler", inputs: { positive: ["2", 0], negative: ["1", 0] } },
    };
    expect(extractApiWorkflowPrompt(graph)).toEqual({ nodeId: "2", prompt: "a blue whale" });
    const applied = applyApiWorkflowPrompt(graph, "a luminous whale");
    expect(applied?.nodeId).toBe("2");
    expect(graph["2"].inputs.text).toBe("a blue whale");
    expect((applied?.graph["2"] as { inputs: { text: string } }).inputs.text).toBe("a luminous whale");
  });

  test("skips negative prompts wrapped through ConditioningZeroOut chains", () => {
    const graph = {
      "1": { class_type: "CLIPTextEncode", inputs: { text: "ugly", clip: ["10", 0] } },
      "2": { class_type: "CLIPTextEncode", inputs: { text: "mountain sunrise", clip: ["10", 0] } },
      "3": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["1", 0] } },
      "4": { class_type: "KSampler", inputs: { positive: ["3", 0], negative: ["1", 0] } },
    };
    expect(extractApiWorkflowPrompt(graph)).toEqual({ nodeId: "2", prompt: "mountain sunrise" });
  });

  test("accepts only HTTPS Discord CDN hosts without credentials", () => {
    expect(validateDiscordCdnUrl("https://cdn.discordapp.com/attachments/1/2/w.json")).toBe(true);
    expect(validateDiscordCdnUrl("https://media.discordapp.net/attachments/1/2/w.json")).toBe(true);
    expect(validateDiscordCdnUrl("http://cdn.discordapp.com/attachments/1/2/w.json")).toBe(false);
    expect(validateDiscordCdnUrl("https://evil.example/w.json")).toBe(false);
    expect(validateDiscordCdnUrl("https://user:pass@cdn.discordapp.com/attachments/1/2/w.json")).toBe(false);
  });

  test("resolves active LLM endpoint from config and models.yml", () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-test-"));
    const prev = process.env.TEST_ENHANCER_KEY;
    try {
      const configPath = join(dir, "config.json");
      const modelsPath = join(dir, "models.yml");
      writeFileSync(configPath, JSON.stringify({ profiles: [{ model: "muse/Muse-Test" }] }), "utf-8");
      writeFileSync(
        modelsPath,
        [
          "providers:",
          "  muse:",
          "    baseUrl: http://127.0.0.1:8081/v1/",
          "    apiKey: TEST_ENHANCER_KEY",
          "    models:",
          "      - id: Muse-Test",
          "        name: Muse Test",
        ].join("\n"),
        "utf-8",
      );
      process.env.TEST_ENHANCER_KEY = "unit-test-token";
      expect(resolveActiveLlmEndpointFromFiles(configPath, modelsPath)).toEqual({
        baseUrl: "http://127.0.0.1:8081/v1",
        modelId: "Muse-Test",
        apiKey: "unit-test-token",
      });
    } finally {
      if (prev === undefined) delete process.env.TEST_ENHANCER_KEY;
      else process.env.TEST_ENHANCER_KEY = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

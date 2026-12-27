import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { admitted, secret, type Public } from "../../persephone/src/config.ts";
import { parseSettings } from "../../persephone/src/settings.ts";
import { classify } from "../../persephone/src/gate.ts";
import { launch } from "../../persephone/src/launch.ts";
import type { Session } from "../../persephone/src/sessions.ts";
import { prompt } from "../../persephone/src/rpc.ts";
import { post, record, type Requester } from "../../persephone/src/platforms/private.ts";
import { State } from "../../persephone/src/state.ts";
import type { Message } from "../../persephone/src/platform.ts";
import { Notice } from "./queue.ts";

export const adapter = z.strictObject({ config: z.string().min(1), profile: z.string().min(1) });
export function readAdapter(spec: z.output<typeof adapter>, directory: string, tokenEnv: string) {
  const settings = parseSettings(readFileSync(resolve(directory, spec.config), "utf8"));
  const p = settings.profiles.find((p) => p.id === spec.profile);
  if (p?.kind !== "discord-public") throw new Error("Select a discord-public profile");
  if (
    p.discord.tokenEnv === tokenEnv ||
    p.modelEnv.includes(tokenEnv) ||
    p.gate?.keyEnv === tokenEnv ||
    (process.env[tokenEnv] && process.env[tokenEnv] === process.env[p.discord.tokenEnv])
  )
    throw new Error("Use separate bot credentials");
  // Reuse the public persona and RPC path without a second Discord login, channel
  // archive, or any tool grant. A private suggestion never enters public recall.
  const profile: Public = {
    ...p,
    memoryDays: 0,
    shelves: {},
    mcp: undefined,
    computer: undefined,
    reactions: false,
    drawings: false,
    cards: false,
  };
  return { omp: settings.omp, profile };
}

// A category from the operator's taxonomy, offered as one choice. Which workflow the winner belongs
// to is the caller's business: the router only answers which ask it sounds like.
export type Route = { criteria: string };
export type Router = { options: Record<string, Route> };

export async function choose(gate: NonNullable<Public["gate"]>, router: Router, text: string, signal: AbortSignal, http?: Requester) {
  const keys = Object.keys(router.options);
  // One category, one workflow: there is nothing to ask, and the answer would be the same.
  if (keys.length === 1) return keys[0]!;
  const result = await post(
    new URL(gate.url),
    {
      model: gate.model,
      state: text,
        questions: {
          workflow: {
            // One category question, worded as gate.ts words its own: the operator supplies the
            // categories and the success lists, never this line.
            type: "choice",
            instructions: "Choose the category that fits the request.",
            criteria: Object.fromEntries(keys.map((k) => [k, router.options[k]!.criteria])),
          },
        },
    },
    AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    gate.keyEnv ? { Authorization: "Bearer " + secret(gate.keyEnv) } : {},
    http,
  );
  const id = record(record(result.answers).workflow).choice;
  if (typeof id !== "string" || !Object.hasOwn(router.options, id))
    throw new Notice("No matching category. Clarify your prompt and try again.");
  return id;
}

export class Advisor {
  private readonly state: State;
  private readonly active = new Set<string>();
  constructor(
    private source: ReturnType<typeof readAdapter>,
    root: string,
    private rpc = prompt,
    private http: Requester = fetch,
  ) {
    this.state = new State(root, source.profile);
  }
  close() {
    this.state.close();
  }

  // Admission, the one-turn-per-sender lock and the deadline, shared by both entry points. The
  // caller unlocks, because the turn it starts outlives the gate look that opened it.
  private lock(m: Message, stop: AbortSignal): { signal: AbortSignal; deadline: AbortSignal; unlock: () => void } {
    const p = this.source.profile;
    if (!admitted(p, m)) throw new Notice("This public profile does not admit that request here.");
    if (this.active.size >= p.concurrency || this.active.has(m.sender))
      throw new Notice("An assistant turn is already active. Try again shortly.");
    this.state.prune();
    if (this.state.blocked(m)) throw new Notice("🐢 Please wait before trying again.");
    this.active.add(m.sender);
    const deadline = AbortSignal.timeout(p.timeout * 1000);
    const signal = AbortSignal.any([stop, deadline]);
    let done = false;
    return {
      signal,
      deadline,
      unlock: () => {
        if (done) return;
        done = true;
        this.active.delete(m.sender);
      },
    };
  }

  // The conversation this turn belongs to, keyed exactly as a personal profile keys one: guild, room,
  // thread and sender. The instruction of the moment rides in the session's instructions, never in the
  // key, so rewording the enhancer's text does not start a new conversation and the history OMP keeps
  // under this profile's state directory survives it.
  private talk(m: Message, instruction: string): Session {
    return {
      generation: 1,
      model: undefined,
      instructions: this.source.profile.persona + "\n" + instruction,
      silence: false,
      speaker: m.author,
      command: undefined,
    };
  }

  // The gate look by itself, for wording that changed after it was first gated: same admission,
  // same verdict, and neither an OMP turn nor a rate-budget turn, since nobody asked anything new.
  async gate(m: Message, stop: AbortSignal): Promise<void> {
    const { signal, deadline, unlock } = this.lock(m, stop);
    try {
      if (!this.source.profile.gate) return;
      const decision = await classify(this.source.profile.gate, m.text, secret, signal, this.http);
      if (decision === null) throw new Notice("This request was declined.");
      if (typeof decision !== "string") throw new Notice("Request declined. " + decision.nudge.slice(0, 1650));
    } finally {
      unlock();
      if (deadline.aborted) this.state.block(m, Date.now() + this.source.profile.cooldown * 1000);
    }
  }

  // The prompt enhancer, for wording the caller has already gated. The gate is not looked at twice:
  // the caller did that, and a second look costs an adapter round trip and can decline something the
  // caller is already acting on. The operator's instruction arrives word for word as the system
  // prompt, the wisher's wording arrives as the turn, and the turn runs with no tools at all. An
  // empty answer means the model had nothing to add, which is the caller's to show as such; nothing
  // here stands in with wording of its own.
  async enhance(m: Message, instruction: string, stop: AbortSignal): Promise<string> {
    const { profile: p, omp } = this.source;
    const { signal, deadline, unlock } = this.lock(m, stop);
    try {
      if (p.limit) {
        if (this.state.hold(m, p.limit.minutes * 60000, p.limit.maxPerWindow))
          throw new Notice("🐢 Please wait before asking again.");
        this.state.turn(m);
      }
      const plan = launch(p, m, this.state.dir, "", this.talk(m, instruction));
      const answer = (await this.rpc(omp, plan, m.text, [], signal, undefined, m.author)).trim();
      signal.throwIfAborted();
      return answer;
    } finally {
      unlock();
      if (deadline.aborted) this.state.block(m, Date.now() + p.cooldown * 1000);
    }
  }

  // `instruction` is the whole instruction set for a refine, word for word, from the application's
  // own YAML: there is no built-in wording, and the wisher's text always follows it as the turn.
  // Only the refine branch reads it; a nudge is the gate's own sentence.
  async review(
    m: Message,
    // The whole instruction set for a refine, from the application's YAML. Absent means the caller
    // is only asking for a category, never that a built-in sentence should stand in.
    instruction: string | undefined,
    stop: AbortSignal,
    routes?: Router,
  ): Promise<{ suggestion?: string; category?: string }> {
      const { profile: p, omp } = this.source;
      const { signal, deadline, unlock } = this.lock(m, stop);
    try {
      const decision = p.gate ? await classify(p.gate, m.text, secret, signal, this.http) : "";
      if (decision === null) throw new Notice("This request was declined.");
      const nudge = typeof decision !== "string";
      if (routes && !nudge) {
        return p.gate ? { category: await choose(p.gate, routes, m.text, signal, this.http) } : {};
      }
      // A refine with no instruction set is a gap in the operator's YAML, and nothing stands in
      // for it: say so rather than inventing a sentence they never wrote.
      if (!nudge && !instruction)
        throw new Notice("This workflow has no suggest_text, so the prompt enhancer has nothing to say.");
      if (p.limit) {
        if (this.state.hold(m, p.limit.minutes * 60000, p.limit.maxPerWindow))
          throw new Notice("🐢 Please wait before asking again.");
        this.state.turn(m);
      }
      // The throw above is what proves a refine has an instruction set; the fallback keeps the type
      // honest without inventing wording the operator never wrote.
      const task = nudge
        ? "Give a brief correction only. Do not refine or fulfil the request.\n" + decision.nudge
        : instruction ?? "";
      const plan = launch(p, m, this.state.dir, nudge ? "" : decision, this.talk(m, task));
      const answer = (await this.rpc(omp, plan, m.text, [], signal, undefined, m.author)).trim();
      signal.throwIfAborted();
      if (nudge) throw new Notice("Request declined. " + answer.slice(0, 1650));
      if (!answer || answer.length > 24000)
        throw new Notice("No usable suggestion returned. Your prompt has not changed.");
      return { suggestion: answer };
    } finally {
      unlock();
      if (deadline.aborted) this.state.block(m, Date.now() + p.cooldown * 1000);
    }
  }
}

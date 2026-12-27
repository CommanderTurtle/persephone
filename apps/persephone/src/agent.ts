import { z } from "zod";
import { answerWithinTurn, ompSessionText } from "./dura.ts";
import { card, emoji } from "./card.ts";
import { Desktop } from "./desktop.ts";
import { computer } from "./computer.ts";
import { type Agent, type Personal } from "./config.ts";
import { draw } from "./draw.ts";
import { launch } from "./launch.ts";
import type { Media, Message, Transport } from "./platform.ts";
import { prompt, type Steering, type Tool } from "./rpc.ts";
import { shelf } from "./shelf.ts";
import type { Session } from "./sessions.ts";
import type { State } from "./state.ts";
import { tool, words } from "./tool.ts";

/** Ledger context: the durable task's idempotency tag; recovery reads OMP's own transcript. */
export type RunContext = { marker?: string };

export type Run = (
  m: Message,
  tone: string,
  signal: AbortSignal,
  session?: Session,
  personal?: Personal,
  steering?: Steering,
  context?: RunContext,
) => Promise<{ text: string; media?: Media; recovered?: boolean; session?: string }>;

export function agent(omp: string, p: Agent, state: State, transport: Transport): Run {
  return async (m, tone, signal, session, personal, steering, context) => {
    const vm = p.kind === "discord-public" && p.computer ? new Desktop(p.computer, signal) : undefined;
    const media: Media = { cards: [], images: new Map() };
    const tools: Tool[] = [];
    if (p.kind === "discussions") tools.push(...shelf({ repo: p.tree }));
    if (p.kind === "discord-public") {
      // discord is granted, not configured: the profile's own log, and last in search order.
      const log = p.memoryDays ? state.log : undefined;
      tools.push(...shelf(p.shelves, log ? { log, room: m.thread ?? m.room } : undefined));

      if (vm) tools.push(computer(vm, media));
      if (p.cards) tools.push(card(media));
      if (p.drawings) tools.push(draw(media));
      if (p.reactions && transport.react) {
        let n = 0;
        tools.push(
          tool(
            "_react",
            "React to question 1 with one Unicode emoji. Three reactions at most.",
            z.strictObject({ emoji, question: z.literal(1).optional() }),
            async (input, signal) => {
              if (++n > 3) throw new Error("Reaction limit");
              await transport.react!(m, input.emoji, signal);
              return words("Reacted.");
            },
          ),
        );
      }
    }
    try {
      const plan = launch(personal ?? p, m, state.dir, tone, session);
      const question = session?.prompt ?? m.text;
      // A resumed durable task asks before it spends: if this channel's OMP transcript already
      // carries the tagged turn inside its one-turn window, that answer is the answer.
      if (context?.marker && plan.transcript) {
        const stored = ompSessionText(plan.transcript.dir, plan.transcript.id);
        const prior = stored === undefined ? undefined : answerWithinTurn(stored, context.marker);
        if (prior !== undefined) return { text: prior, recovered: true, session: plan.transcript.id };
      }
      const text = await prompt(
        omp,
        plan,
        context?.marker ? question + "\n" + context.marker : question,
        tools,
        signal,
        session?.command,
        p.kind === "discord-public" ? m.author : session?.speaker,
        steering,
      );
      return { text, media, ...(plan.transcript ? { session: plan.transcript.id } : {}) };
    } finally {
      await vm?.close();
    }
  };
}

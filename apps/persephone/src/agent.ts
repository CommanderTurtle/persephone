import { z } from "zod";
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

export type Run = (
  m: Message,
  tone: string,
  signal: AbortSignal,
  session?: Session,
  personal?: Personal,
  steering?: Steering,
) => Promise<{ text: string; media?: Media }>;

export function agent(omp: string, p: Agent, state: State, transport: Transport): Run {
  return async (m, tone, signal, session, personal, steering) => {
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
      const text = await prompt(
        omp,
        launch(personal ?? p, m, state.dir, tone, session),
        session?.prompt ?? m.text,
        tools,
        signal,
        session?.command,
        p.kind === "discord-public" ? m.author : session?.speaker,
        steering,
      );
      return { text, media };
    } finally {
      await vm?.close();
    }
  };
}

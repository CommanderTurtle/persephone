import type { Agent } from "./config.ts";
import type { Secret } from "./platform.ts";
import { post, record, type Requester } from "./platforms/private.ts";

export async function classify(
  gate: Agent["gate"],
  text: string,
  secret: Secret,
  signal: AbortSignal,
  http: Requester = fetch,
): Promise<string | { nudge: string } | null> {
  if (!gate) return "";
  const categories = gate.categories;
  const questions = {
    admit: { type: "noul", instructions: gate.instructions },
    ...(categories
      ? {
          category: {
            type: "choice",
            instructions: "Choose the one category that fits the message.",
            criteria: Object.fromEntries(categories.entries.map((c) => [c.id, c.criteria])),
          },
        }
      : {}),
    ...(gate.tones.length
      ? {
          tone: {
            type: "choice",
            instructions: "Choose the best response style.",
            criteria: Object.fromEntries(gate.tones.map((t) => [t.id, t.criteria])),
          },
        }
      : {}),
  };
  // A choice question answers slower than a bare score; keep the old budget when neither is asked.
  const budget = categories || gate.tones.length ? 15000 : 10000;
  const result = await post(
    new URL(gate.url),
    { model: gate.model, state: text, questions },
    AbortSignal.any([signal, AbortSignal.timeout(budget)]),
    gate.keyEnv ? { Authorization: "Bearer " + secret(gate.keyEnv) } : {},
    http,
  );
  const answers = record(result.answers);
  if (categories) {
    // The chosen id is the verdict. The score member still rides in the same request (the adapter
    // answers members in parallel lanes) but cannot decline: a plain question and a private ask score
    // within a hundredth of each other, so a floor there rejects the turn you wanted most.
    const chosen = categories.entries.find((c) => c.id === record(answers.category).choice);
    // An unlisted category fails closed. A rejected one still answers when it carries a nudge.
    if (!chosen) return null;
    if (!categories.success.includes(chosen.id)) return chosen.instruction ? { nudge: chosen.instruction } : null;
  } else {
    const score = record(answers.admit).noul;
    if (typeof score !== "number" || !Number.isFinite(score) || score < gate.minNoul || score > 1) return null;
  }

  if (!gate.tones.length) return "";
  return gate.tones.find((t) => t.id === record(answers.tone).choice)?.instruction ?? null;
}

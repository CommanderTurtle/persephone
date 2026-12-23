// SPDX-License-Identifier: AGPL-3.0-only
import { CountkuConverter, HaikuValidator } from "./engine.js";

// Discord markup is one token. Its IDs, and digits inside names, aren't standalone numbers.
const words = /<@!?\d+>|<@&\d+>|<#\d+>|<a?:[^:\s>]+:\d+>|[\p{L}\p{M}\p{N}_]+(?:['’][\p{L}\p{M}\p{N}_]+)*/gu;

export function casualChat(text: string): boolean {
  if (text.split(" ", 13).length === 13) return false;
  const math = new CountkuConverter();
  const tokens = text.match(words) ?? [];
  return !tokens.some((word, i) => {
    if (word.startsWith("<")) return false;
    if (/^\p{Decimal_Number}+$/u.test(word) || "value" in math.analyze(word)) return true;
    // Some values, including “Euler's number” and “point oh”, span two tokens.
    const next = tokens[i + 1];
    return next !== undefined && "value" in math.analyze(word + " " + next);
  });
}

function snapshot(math: CountkuConverter) {
  return JSON.stringify({ version: 1, locks: math.locks });
}

export const emptySession = snapshot(new CountkuConverter());

export function attempt(text: string, expected: number, session: string) {
  if (/\p{Decimal_Number}/u.test(text)) {
    return { error: "Use a complete 5-7-5 Countku in English words—digits are fatal." };
  }
  const math = new CountkuConverter();
  // Early sessions may only specify some locks. Fill any missing defaults.
  const saved = JSON.parse(session);
  math.locks = { ...math.locks, ...(saved?.locks ?? saved) };
  const verse = new HaikuValidator(math).validate(text);
  if (!verse.isHaiku) return { error: "The 5-7-5 failed: " + verse.error };
  const result = math.analyze(text);
  if ("error" in result) return { error: "The Countku grammar failed: " + result.error };
  if (Math.abs(result.value - expected) >= 0.0001) {
    return { error: `Expected ${expected}, received ${result.value}` };
  }
  math.commit(result);
  return { session: snapshot(math) };
}

// SPDX-License-Identifier: AGPL-3.0-only
/** Countku v8 surface used by the Discord game. */
export interface Locks {
  zero: "zero" | "zed" | "oh" | null;
  multiply: "times" | "multiplied by" | null;
  euler: "e" | "euler's number" | null;
  and: Record<string, boolean>;
}

interface Analysis {
  value: number;
  variants: Locks;
}

export class CountkuConverter {
  locks: Locks;
  analyze(source: string): Analysis | { error: string };
  commit(result: Analysis): void;
}

export class HaikuValidator {
  constructor(converter: CountkuConverter);
  validate(source: string): { isHaiku: true } | { isHaiku: false; error: string };
}

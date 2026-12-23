// SPDX-License-Identifier: AGPL-3.0-only

// A small set of pronunciations that spelling alone doesn't predict well.
// Pick one pronunciation per word; never change counts to make a line fit.
const exceptions = new Map<string, number>();
for (const [count, words] of [
  [1, "aren't does eye eyes fire hour our tired"],
  [2, "awesome business chocolate every evening flower flowers going higher maybe ocean people"],
  [2, "poem poems quiet really rhythm science someone something somewhere sometimes wednesday"],
  [
    3,
    "beautiful comfortable different everything everyone everywhere family favorite fireflies poetry quietly",
  ],
] as const) {
  for (const word of words.split(" ")) exceptions.set(word, count);
}

function syllables(part: string): number {
  const known = exceptions.get(part);
  if (known) return known;

  // Syllabic contractions (did-n't, would-n't); can't, won't, don't and
  // shan't instead contract a vowel + n. Treat possessives like plurals.
  if (/[^aeiou]n't$/.test(part)) return syllables(part.slice(0, -3)) + 1;
  if (part.endsWith("'s")) {
    const owner = part.slice(0, -2);
    return syllables(owner) + (/(?:[sxz]|[sc]h|[cg]e)$/.test(owner) ? 1 : 0);
  }
  const word = part.replaceAll("'", "");
  if (!/[aeiouy]/.test(word)) return 0;

  // Drop a silent inflection before considering final e: loved, makes,
  // but not waited, kisses or tables (which has a syllabic -le).
  let stem = word;
  if (/[^td]ed$/.test(word) || (/[^sxzgc]es$/.test(word) && !/[sc]hes$/.test(word))) {
    stem = word.slice(0, -1);
  }
  if (/[^aeiouy]e$/.test(stem) && !/[^aeiouy]le$/.test(stem)) stem = stem.slice(0, -1);

  // Count common vowel pairs as one sound, leaving hiatus in words such
  // as radio. The i in nation and the u in quick are not vowel nuclei.
  stem = stem
    .replace(/^y(?=[aeiou])/, "")
    .replaceAll("qu", "q")
    .replace(/([stc])i(?=o[nu]|al)/g, "$1");
  const sounds = stem.match(/eau|ai|au|ay|ea|ee|ei|eu|ey|ie|oa|oe|oi|oo|ou|oy|ue|ui|[aeiouy]/g);
  return Math.max(1, sounds?.length ?? 0);
}

/** Reflow the entire message or stay quiet. Never split a word or quote a fragment. */
export function haiku(text: string): string[] | undefined {
  if (text.length > 512) return;
  const lines: string[] = [];
  let line: string[] = [];
  let remaining = 5;
  for (const token of text.trim().split(/\s+/)) {
    // Only plain English prose. Don't turn code, URLs, markup, numbers,
    // emoji, Discord mentions or quick reactions into a poem.
    const word = /^["'“‘(]*([A-Za-z]+(?:['’\-][A-Za-z]+)*)[.,;:?!…)"'”’—–]*$/.exec(token)?.[1];
    if (!word || word.length > 40 || lines.length === 3) return;
    for (const part of word.toLowerCase().replaceAll("’", "'").split("-")) {
      const count = syllables(part);
      if (!count || count > remaining) return;
      remaining -= count;
    }
    line.push(token);
    if (remaining === 0) {
      lines.push(line.join(" "));
      line = [];
      remaining = lines.length === 1 ? 7 : 5;
    }
  }
  return lines.length === 3 ? lines : undefined;
}

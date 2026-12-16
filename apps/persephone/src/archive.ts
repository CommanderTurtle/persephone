import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Entry } from "./shelf.ts";

const day = 86_400_000;
const date = /^\d{4}-\d{2}-\d{2}\.md$/u;
const name = /^[A-Za-z0-9_-]{1,64}$/u;
export const Archive = /^[0-9a-z]{1,32}$/u;
const header = /^### (\d{4}-\d{2}-\d{2}T[0-9:.]+Z) · ([^·\n]{0,128}) · ([0-9a-z]{1,32})$/u;
/** One loud day stops filing. The archive is allowed to be partial, like the one this mirrors. */
const cap = 2 * 1024 * 1024;
const limit = 250;

type Page = () => Iterable<{ raw: string; at: number; author: string; start: number }>;

export function markdown(page: Page) {
  let text = "";
  for (const block of page()) text += block.raw;
  return text;
}

// A backfill appends older posts after newer ones. Sort one day, never the entire archive.
export function* messages(files: Map<string, Page>, count: number, query = "", author = "") {
  const needle = query.toLowerCase();
  const who = author.replace(/^@/, "").toLowerCase();
  for (const load of files.values()) {
    const rows: Entry[] = [];
    for (const entry of load()) {
      if (who && !entry.author.toLowerCase().includes(who)) continue;
      const body = entry.raw.slice(entry.start).replace(/\n\n$/u, "").replaceAll(/^\\### /gmu, "### ");
      if (!needle || body.toLowerCase().includes(needle))
        rows.push({ at: entry.at, author: entry.author, body });
    }
    yield rows.sort((a, b) => b.at - a.at).slice(0, count);
    count -= rows.length;
    if (count <= 0) return;
  }
}

/**
 * The channel log as Markdown: one directory per room, one file per UTC day, newest day first when
 * read back. Dated files are the cheapest bound a model can act on, and `rg` reads them like any
 * other shelf, so `_search` answers from docs first and this root last. Claimed ids live in SQLite,
 * which keeps a restart from filing a message twice.
 */
export class Log {
  constructor(
    readonly dir: string,
    private readonly days: number,
  ) {}

  private path(room: string, at: number) {
    if (!name.test(room)) throw new Error("Bad room directory");
    const here = join(this.dir, room);
    if (!lstatSync(here, { throwIfNoEntry: false })) mkdirSync(here, { mode: 0o700 });
    else if (!lstatSync(here).isDirectory() || lstatSync(here).isSymbolicLink())
      throw new Error("Bad room directory");
    const file = join(here, new Date(at).toISOString().slice(0, 10) + ".md");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    // A full or unexpected day drops the entry rather than growing without bound.
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size >= cap)) return undefined;
    return file;
  }

  /**
   * False when the entry did not land: a full day, a bad room, author or id, or an unwritable
   * directory. Never throws, because a channel log that cannot be written must not stop a reply.
   */
  write(room: string, at: number, author: string, id: string, body: string): boolean {
    try {
      const file = this.path(room, at);
      if (!file) return false;
      const stamp = new Date(at).toISOString();
      if (!Archive.test(id) || !author || /[·\r\n]/.test(author)) return false;
      const text = body.slice(0, 24_000).replaceAll(/^### /gmu, "\\### ");
      appendFileSync(file, "### " + stamp + " · " + author.slice(0, 128) + " · " + id + "\n" + text + "\n\n");
      return true;
    } catch {
      return false;
    }
  }

  /** Expose only the requesting conversation, including on the partial first day. */
  files(room: string, now = Date.now()) {
    const horizon = now - this.days * day;
    const here = join(this.dir, room);
    const files = new Map<string, Page>();
    if (!this.days || !name.test(room)) return files;
    try {
      if (!lstatSync(here).isDirectory()) return files;
      const first = new Date(horizon).toISOString().slice(0, 10);
      for (const file of readdirSync(here).filter((n) => date.test(n)).sort().reverse()) {
        if (file.slice(0, 10) < first) break;
        const path = join(here, file);
        files.set(file, function* () {
          try {
            const stat = lstatSync(path);
            if (!lstatSync(here).isDirectory() || !stat.isFile() || stat.nlink !== 1 || stat.size > cap + 100_000) return;
            for (const raw of readFileSync(path, "utf8").split(/(?=^### )/mu)) {
              const end = raw.indexOf("\n");
              if (end < 0) continue;
              const hit = header.exec(raw.slice(0, end));
              if (!hit || !hit[1]!.startsWith(file.slice(0, 10))) continue;
              const at = Date.parse(hit[1]!);
              if (at >= horizon && at <= now) yield { raw, at, author: hit[2]!, start: end + 1 };
            }
          } catch {
            return;
          }
        });
      }
    } catch {
      // Missing rooms and unreadable logs are empty shelves.
    }
    return files;
  }

  read(room: string, now = Date.now()): Entry[] {
    return [...messages(this.files(room, now), limit)].flat();
  }

  /** Housekeeping only: an unreadable room or directory is skipped, never fatal to a live connector. */
  prune(now = Date.now()) {
    if (!this.days) return;
    const horizon = new Date(now - this.days * day).toISOString().slice(0, 10);
    try {
      for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !name.test(entry.name)) continue;
        const here = join(this.dir, entry.name);
        try {
          for (const file of readdirSync(here))
            if (date.test(file) && file.slice(0, 10) < horizon) rmSync(join(here, file), { force: true });
        } catch {
          continue; // one unreadable room must not end the pass, let alone the session
        }
      }
    } catch {
      return;
    }
  }
}


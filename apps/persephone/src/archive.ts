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
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.size >= cap)) return undefined;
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
      if (!Archive.test(id) || !author || author.includes("·")) return false;
      const text = body.slice(0, 24_000).replaceAll(/^### /gmu, "\\### ");
      appendFileSync(file, "### " + stamp + " · " + author.slice(0, 128) + " · " + id + "\n" + text + "\n\n");
      return true;
    } catch {
      return false;
    }
  }

  /** Newest stamp first, at most 250 messages, inside the retention window; empty on any read error. */
  read(room: string, now = Date.now()): Entry[] {
    const here = name.test(room) ? join(this.dir, room) : "";
    const stat = here ? lstatSync(here, { throwIfNoEntry: false }) : undefined;
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return [];
    try {
      return this.newest(here, now);
    } catch {
      return [];
    }
  }

  private newest(here: string, now: number): Entry[] {
    const horizon = now - this.days * day;
    const rows: Entry[] = [];
    for (const file of readdirSync(here).filter((n) => date.test(n)).sort().reverse()) {
      if (file.slice(0, 10) < new Date(horizon).toISOString().slice(0, 10)) break;
      const source = lstatSync(join(here, file));
      if (!source.isFile() || source.isSymbolicLink()) continue;
      const blocks: Entry[] = [];
      let at = 0;
      let author = "";
      let body: string[] = [];
      const push = () => {
        if (author) blocks.push({ at, author, body: body.join("\n").replace(/\n+$/u, "") });
        body = [];
      };
      for (const line of readFileSync(join(here, file), "utf8").slice(0, cap).split("\n")) {
        const hit = header.exec(line);
        if (hit) {
          push();
          at = Date.parse(hit[1]!);
          author = hit[2]!;
        } else if (author) body.push(line.startsWith("\\###") ? line.slice(1) : line);
      }
      push();
      // A day file holds entries in arrival order; ordering by stamp keeps recall newest first even
      // when a clock or a catch-up wrote them out of order.
      for (const e of blocks) if (e.at >= horizon) rows.push(e);
      if (rows.length >= limit) break;
    }
    return rows.sort((a, b) => b.at - a.at).slice(0, limit);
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


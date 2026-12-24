import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { digest } from "./launch.ts";
import type { Agent } from "./config.ts";
import type { Message } from "./platform.ts";
import type { Entry } from "./shelf.ts";
import { Archive, Log } from "./archive.ts";

export function privateDir(path: string) {
  path = resolve(path);
  let existing = path;
  while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
  if (relative(existing, realpathSync(existing))) throw new Error("Refusing noncanonical state directory");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = statSync(path);
  if (
    dirname(path) === path ||
    !stat.isDirectory() ||
    relative(path, realpathSync(path)) ||
    (process.platform !== "win32" && (stat.mode & 0o077 || stat.uid !== process.getuid?.()))
  )
    throw new Error("Use a private state directory owned by this user (0700)");
  return path;
}

function room(m: Message) {
  return digest(m.guild, m.room, m.thread);
}
const day = 86400000;

export class State {
  readonly dir: string;
  readonly db: Database;
  readonly ttl: number;
  readonly window: number;
  /** The channel log, when the profile keeps one: Markdown on disk, claimed ids in this database. */
  readonly log: Log | undefined;
  constructor(root: string, p: Agent) {
    this.dir = privateDir(join(privateDir(root), "agent." + p.id));
    // `sessions/` holds OMP's own conversation transcripts: a personal profile's, and the turns an
    // app's advisor runs through a public profile. `empty/` is the working directory those turns run
    // in, so a no-tool turn is never launched inside the operator's own tree.
    privateDir(join(this.dir, "sessions"));
    privateDir(join(this.dir, "empty"));
    const file = join(this.dir, "state.sqlite");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Unsafe state file");
    this.db = new Database(file, { create: true, strict: true });
    this.ttl = p.kind === "discord-public" ? p.memoryDays * day : 0;
    this.window = p.kind === "discord-public" ? (p.limit?.minutes ?? 0) * 60000 : 0;
    let log: Log | undefined;
    try {
      if (p.kind === "discord-public" && p.memoryDays)
        log = new Log(privateDir(join(this.dir, "archive")), p.memoryDays);
    } catch (e) {
      this.db.close();
      throw e;
    }
    this.log = log;
    try {
      // One owner per profile: a second launcher must not race an ongoing edit.
      for (const statement of [
        "PRAGMA locking_mode=EXCLUSIVE",
        "PRAGMA secure_delete=ON",
        "BEGIN EXCLUSIVE",
        "COMMIT",
        "CREATE TABLE IF NOT EXISTS conversations (scope TEXT, n INTEGER, touched INTEGER, title TEXT DEFAULT '', model TEXT, personality TEXT, PRIMARY KEY(scope,n))",
        "CREATE INDEX IF NOT EXISTS current_session ON conversations(scope,touched DESC)",
        "CREATE TABLE IF NOT EXISTS efforts (scope TEXT, n INTEGER, level TEXT NOT NULL, PRIMARY KEY(scope,n))",
        "CREATE TEMP TABLE IF NOT EXISTS next_model (scope TEXT, n INTEGER, sender TEXT, model TEXT, PRIMARY KEY(scope,n,sender))",
        "CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, expires INTEGER)",
        "CREATE TABLE IF NOT EXISTS blocked (sender TEXT PRIMARY KEY, expires INTEGER)",
        "CREATE TABLE IF NOT EXISTS turns (sender TEXT, at INTEGER)",
        "CREATE INDEX IF NOT EXISTS turns_window ON turns(sender, at DESC)",
        "CREATE TABLE IF NOT EXISTS logs (room TEXT, id TEXT, at INTEGER, PRIMARY KEY(room,id))",
        // An addressed message that arrived while the model was elsewhere: kept by sender and wording,
        // so the same person asking the same thing again is one held request and not two.
        "CREATE TABLE IF NOT EXISTS held (key TEXT PRIMARY KEY, room TEXT, sender TEXT, text TEXT, at INTEGER, expires INTEGER)",
        // The channel text lives in dated Markdown under archive/, where rg can reach it; only the
        // claimed ids stay here, so a restart that catches up files nothing twice.
        "DROP TABLE IF EXISTS history",
      ])
        this.db.exec(statement);
      this.prune();
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  prune(now = Date.now()) {
    this.db.run("DELETE FROM blocked WHERE expires<=?", [now]);
    this.db.run("DELETE FROM seen WHERE expires<=?", [now]);
    this.db.run("DELETE FROM turns WHERE at<=?", [now - Math.max(this.window, 3600000)]);
    this.db.run("DELETE FROM logs WHERE at<=?", [now - this.ttl]);
    this.db.run("DELETE FROM held WHERE expires<=?", [now]);
    this.log?.prune(now);
  }
  blocked(m: Message, now = Date.now()) {
    return !!this.db.query("SELECT 1 FROM blocked WHERE sender=? AND expires>?").get(digest(m.sender), now);
  }
  block(m: Message, until: number) {
    this.db.run("INSERT OR REPLACE INTO blocked VALUES (?,?)", [digest(m.sender), until]);
  }
  /** One admitted turn against the public rate window, kept apart from the memoryDays TTL. */
  turn(m: Message, now = Date.now()) {
    this.db.run("INSERT INTO turns VALUES (?,?)", [digest(m.sender), now]);
  }

  /** Once the window already holds max turns, mute the sender until its oldest turn ages out. */
  hold(m: Message, window: number, max: number, now = Date.now()): number {
    const sender = digest(m.sender);
    const held = this.db
      .query<{ n: number; first: number | null }, [string, number]>(
        "SELECT COUNT(*) AS n, MIN(at) AS first FROM turns WHERE sender=? AND at>?",
      )
      .get(sender, now - window);
    if (!held || held.n < max || held.first === null) return 0;
    const until = held.first + window;
    this.db.run("INSERT OR REPLACE INTO blocked VALUES (?,?)", [sender, until]);
    return until;
  }
  /**
   * File an addressed message that could not be answered, once per person and wording: the first
   * copy says so out loud, an exact repeat is already kept and stays quiet. Kept for a day, which is
   * how long a follow-up is still the same request rather than a new one.
   */
  keep(m: Message, now = Date.now()) {
    return (
      this.db.run("INSERT OR IGNORE INTO held VALUES (?,?,?,?,?,?)", [
        digest(room(m), m.sender, m.text),
        m.thread ?? m.room,
        digest(m.sender),
        m.text.slice(0, 2000),
        now,
        now + day,
      ]).changes === 1
    );
  }
  claim(m: Message) {
    return (
      this.db.run("INSERT OR IGNORE INTO seen VALUES (?,?)", [
        digest(room(m), m.id, m.sender),
        Date.now() + 7 * day,
      ]).changes === 1
    );
  }

  /** Claim a room and transport id for the archive: false if it is filed, expired or out of window. */
  logged(where: string, id: string, at: number, now = Date.now()) {
    if (!this.ttl || !this.log || at <= now - this.ttl || !Archive.test(id)) return false;
    return this.db.run("INSERT OR IGNORE INTO logs VALUES (?,?,?)", [where, id, at]).changes === 1;
  }

  /** File one message, claim first, so a live turn and a restart catch-up cannot both write it. */
  file(where: string, id: string, at: number, author: string, body: string) {
    return this.logged(where, id, at) && !!this.log?.write(where, at, author, id, body);
  }

  record(m: Message, answer?: string) {
    this.file(
      m.thread ?? m.room,
      (answer === undefined ? "" : "a") + m.id,
      Date.now(),
      answer === undefined ? (m.author ?? m.sender) : "assistant",
      answer ?? m.text,
    );
  }

  history(m: Message): Entry[] {
    return this.log?.read(m.thread ?? m.room) ?? [];
  }

  close() {

    this.db.close();
  }
}

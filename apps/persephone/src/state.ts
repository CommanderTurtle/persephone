import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { digest } from "./launch.ts";
import type { Agent } from "./config.ts";
import type { Message } from "./platform.ts";
import type { Entry } from "./shelf.ts";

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
  constructor(root: string, p: Agent) {
    this.dir = privateDir(join(privateDir(root), "agent." + p.id));
    privateDir(join(this.dir, p.kind === "personal" ? "sessions" : "empty"));
    const file = join(this.dir, "state.sqlite");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Unsafe state file");
    this.db = new Database(file, { create: true, strict: true });
    this.ttl = p.kind === "discord-public" ? p.memoryDays * day : 0;
    this.window = p.kind === "discord-public" ? (p.limit?.minutes ?? 0) * 60000 : 0;
    try {
      // One owner per profile: a second launcher must not race an ongoing edit.
      for (const statement of [
        "PRAGMA locking_mode=EXCLUSIVE",
        "PRAGMA secure_delete=ON",
        "BEGIN EXCLUSIVE",
        "COMMIT",
        "CREATE TABLE IF NOT EXISTS conversations (scope TEXT, n INTEGER, touched INTEGER, title TEXT DEFAULT '', model TEXT, personality TEXT, PRIMARY KEY(scope,n))",
        "CREATE INDEX IF NOT EXISTS current_session ON conversations(scope,touched DESC)",
        "CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, expires INTEGER)",
        "CREATE TABLE IF NOT EXISTS blocked (sender TEXT PRIMARY KEY, expires INTEGER)",
        "CREATE TABLE IF NOT EXISTS turns (sender TEXT, at INTEGER)",
        "CREATE INDEX IF NOT EXISTS turns_window ON turns(sender, at DESC)",
        "CREATE TABLE IF NOT EXISTS history (room TEXT, at INTEGER, author TEXT, body TEXT)",
        "CREATE INDEX IF NOT EXISTS recent ON history(room,at DESC)",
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
    this.db.run("DELETE FROM history WHERE at<=?", [now - this.ttl]);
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
  claim(m: Message) {
    return (
      this.db.run("INSERT OR IGNORE INTO seen VALUES (?,?)", [
        digest(room(m), m.id, m.sender),
        Date.now() + 7 * day,
      ]).changes === 1
    );
  }

  record(m: Message, answer?: string) {
    if (!this.ttl) return;
    this.db.run("INSERT INTO history VALUES (?,?,?,?)", [
      room(m),
      Date.now(),
      answer === undefined ? (m.author ?? m.sender) : "assistant",
      (answer ?? m.text).slice(0, 24000),
    ]);
  }
  history(m: Message): Entry[] {
    if (!this.ttl) return [];
    return this.db
      .query<
        Entry,
        [string, number]
      >("SELECT at, author, body FROM history WHERE room=? AND at>? ORDER BY at DESC,rowid DESC LIMIT 250")
      .all(room(m), Date.now() - this.ttl);
  }
  close() {
    this.db.close();
  }
}

import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { privateDir } from "../../persephone/src/state.ts";

export class Notice extends Error {}
export type Person = { user: string; guild: string; channel: string };
// `stage` is where the app's own question flow stands; only the app that asks
// questions reads it. `rolls` holds freshly generated answers for one step.
export type Draft = {
  prompt: string;
  suggestion?: string;
  // The prompt the gate last read. Pressing the button on that same prompt needs no
  // fresh look; text appended after it does, because that is the only field an
  // append rewrites.
  gated?: string;
  options?: Record<string, string>;
  input?: string;
  policy?: string;
  stage?: string;
  route?: string;
  rolls?: string[];
  // Questions the person answered by choosing the workflow's own default, so
  // they are not asked again even though no value was written for them.
  done?: string[];
};
export type Status = "draft" | "queued" | "running" | "sending" | "sent" | "cancelled" | "failed";
export type Ticket = Person & {
  id: string;
  rev: number;
  body: Draft;
  route: string;
  status: Status;
  submitted: number | null;
  // Why a render gave up, beside the body rather than inside it: the notice that tells the person is an
  // ephemeral message they dismiss, the body is emptied when a wish ends, and the next start sweeps
  // whatever the last one left. This column is the only copy that outlives all three.
  error: string | null;
};
type Row = Omit<Ticket, "body"> & { body: string };
const week = 7 * 86400000;
export const tag = () => randomBytes(8).toString("hex");
export const code = (t: Ticket) => t.id + "." + t.rev;
const fields = "id,user,guild,channel,rev,body,route,status,submitted,error";
const ticket = (r: Row): Ticket => ({ ...r, body: JSON.parse(r.body) });
const stale = () => new Notice("That preview changed. Use /status for the current version.");
export function validatePrompt(text: string) {
  if (!text.trim() || text.length > 24000)
    throw new Notice("Keep the full prompt between 1 and 24,000 characters.");
  return text;
}

// A single writer owns the queue. Versions bind each Discord action to the exact
// The ledger's shape, set once per shelf. The journal and the wait come first: WAL, and a
// five-second busy_timeout instead of an instant busy error, because a second process — a front
// end attaching to a running server, a restart that has not finished releasing the file, a
// `doctor` run against a live shelf — shares this ledger through the journal, not through an
// exclusive lock. `locking_mode` stays NORMAL: EXCLUSIVE pins the file to the process that last
// touched it, which is the single-process model, not this shared one.
const openSchema = (db: Database) => {
  for (const statement of [
    "PRAGMA secure_delete=ON",
    "PRAGMA busy_timeout=5000",
    "PRAGMA journal_mode=WAL",
    "BEGIN EXCLUSIVE",
    `CREATE TABLE IF NOT EXISTS jobs(
      id TEXT PRIMARY KEY, user TEXT, guild TEXT, channel TEXT, rev INTEGER, body TEXT,
      route TEXT, status TEXT, created INTEGER, submitted INTEGER, notified INTEGER DEFAULT 0,
      error TEXT)`,
    "CREATE UNIQUE INDEX IF NOT EXISTS drafts ON jobs(user,guild,channel) WHERE status='draft'",
    "CREATE INDEX IF NOT EXISTS slots ON jobs(user,route,submitted)",
    "CREATE INDEX IF NOT EXISTS pending ON jobs(status,submitted)",
    "CREATE TABLE IF NOT EXISTS outputs(id TEXT PRIMARY KEY, guild TEXT NOT NULL, channel TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), bot TEXT, guild TEXT, app TEXT)",
    // An admin's `/limits` never deletes anything: it moves this line, and every counter below
    // counts wishes submitted after it. Somebody's usage reads zero at once, and every row,
    // their posted wishes and their `@id` tags stay on disk exactly as they were.
    "CREATE TABLE IF NOT EXISTS resets(user TEXT NOT NULL, guild TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(user,guild))",
    "COMMIT",
  ])
    db.run(statement);
};
// private preview; long-running gate and upload calls never hold a transaction.
export class Queue {
  readonly db: Database;
  onDiscard?: (body: Draft) => void;
  constructor(directory: string) {
    const path = join(privateDir(directory), "requests.sqlite");
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Unsafe queue file");
    const db = (this.db = new Database(path, { create: true, strict: true }));
    try {
      // `BEGIN EXCLUSIVE` answers SQLITE_BUSY without consulting busy_timeout, and a live server
      // takes its write lock in passing — short transactions, but real ones. The open block is
      // idempotent, so the polite move is to wait that window out (up to five seconds, the same
      // wait the pragmas promise) rather than treat a momentary lock as a broken shelf. The
      // budget is one clock, not a count of tries: a single statement inside the block can sit
      // in the busy handler for the full five seconds on its own.
      const until = Date.now() + 5000;
      for (;;) {
        try {
          openSchema(db);
          break;
        } catch (e) {
          try {
            db.run("ROLLBACK"); // a half-run block leaves its transaction open; undo before retrying
          } catch {
            /* nothing was begun */
          }
          if (Date.now() >= until || (e as { errno?: number })?.errno !== 5) throw e;
          Bun.sleepSync(50);
        }
      }
      // A queue written before the reason column keeps its rows and gains the column.
      if (!db.query("SELECT 1 AS one FROM pragma_table_info('jobs') WHERE name='error'").get())
        db.run("ALTER TABLE jobs ADD COLUMN error TEXT");
    } catch (e) {
      db.close();
      throw e;
    }
  }
  close() {
    this.db.close();
  }
  bind(bot: string, guild: string, app: string) {
    this.db.run("INSERT OR IGNORE INTO identity VALUES(1,?,?,?)", [bot, guild, app]);
    if (!this.db.query("SELECT 1 FROM identity WHERE bot=? AND guild=? AND app=?").get(bot, guild, app))
      throw new Error("Use a separate private state directory for each bot and guild");
  }

  // Only the process that opened a wish can finish one: its dialog, its render and its post all live
  // in it. A row still open when a bot starts belongs to a process that stopped mid-flight, nothing
  // will ever run it, and it blocks that person's next request from starting at all — so an app whose
  // work dies with the process clears what the last one left. That includes a wish that ended
  // `failed`: while a process is running that row is kept so /status can explain the failure and
  // /cancel can clear it, but nobody is going to press anything for a wish whose process is gone.
  // An app whose queue outlives the process (a render farm reading the same table later) does not
  // call this.
  abandon() {
    const left = this.db
      .query<{ id: string; rev: number; body: string }, []>(
        "SELECT id, rev, body FROM jobs WHERE status IN ('draft','queued','running','sending','failed')",
      )
      .all();
    // `immediate`: every ledger transaction is write-first. Deferred would let the read that opens a
    // transaction take a WAL snapshot, and a commit by the other process since that snapshot answers
    // the write with an instant SQLITE_BUSY that busy_timeout cannot wait out. Asking for the write
    // lock up front makes every collision a plain wait behind the other process instead.
    this.db.transaction(() => {
      for (const { id, rev } of left)
        this.db.run("UPDATE jobs SET rev=rev+1,status='cancelled',notified=0,body='{}' WHERE id=? AND rev=?", [id, rev]);
    }).immediate();
    for (const { body } of left) this.onDiscard?.(JSON.parse(body));
    return left.length;
  }
  prune(now = Date.now()) {
    if (this.onDiscard) {
      for (const { body } of this.db
        .query<{ body: string }, [number]>("SELECT body FROM jobs WHERE status='draft' AND created<?")
        .all(now - week))
        this.onDiscard(JSON.parse(body));
    }
    this.db.run(
      "DELETE FROM jobs WHERE (status='draft' AND created<?) OR (status IN ('sent','failed','cancelled') AND COALESCE(submitted,created)<?)",
      [now - week, now - week],
    );
  }
  create(p: Person, body: Draft) {
    validatePrompt(body.prompt);
    this.prune();
    if (this.active(p)?.status === "draft")
      throw new Notice("You have a draft. Use /status, /append or /cancel first.");
    const id = tag();
    this.db.run(
      "INSERT INTO jobs(id,user,guild,channel,rev,body,route,status,created) VALUES(?,?,?,?,1,?,'','draft',?)",
      [id, p.user, p.guild, p.channel, JSON.stringify(body), Date.now()],
    );
    return this.get(id);
  }
  get(id: string) {
    const r = this.db.query<Row, [string]>("SELECT " + fields + " FROM jobs WHERE id=?").get(id);
    if (!r) throw new Notice("No such request.");
    return ticket(r);
  }
  active(p: Person, key?: string) {
    const r = this.db
      .query<
        Row,
        [string, string, string, string, string]
      >("SELECT " + fields + " FROM jobs WHERE user=? AND guild=? AND channel=? AND (?='' OR id=?) " + "AND status IN ('draft','queued','running','sending','failed') ORDER BY status='draft' DESC,created DESC,rowid DESC LIMIT 1")
      .get(p.user, p.guild, p.channel, key ?? "", key ?? "");
    return r ? ticket(r) : undefined;
  }
  owned(p: Person, ref?: string) {
    const t = this.active(p, ref?.split(".")[0]);
    if (!t || (ref && code(t) !== ref)) throw stale();
    return t;
  }
  edit(t: Ticket, body: Draft, queued = false) {
    validatePrompt(body.prompt);
    if (t.status !== "draft" && !(queued && t.status === "queued")) throw stale();
    this.change(t, "body=?,notified=0", [JSON.stringify(body)]);
    return this.get(t.id);
  }
  // The instant a person's counted usage begins again, or 0 when nobody has ever drawn the line
  // for them. This is the only thing `/limits` writes.
  private since(p: { user: string; guild: string }) {
    return this.db
      .query<{ at: number }, [string, string]>("SELECT at FROM resets WHERE user=? AND guild=?")
      .get(p.user, p.guild)?.at ?? 0;
  }
  reset(p: { user: string; guild: string }, now = Date.now()) {
    this.db.run("INSERT INTO resets VALUES(?,?,?) ON CONFLICT(user,guild) DO UPDATE SET at=excluded.at", [
      p.user,
      p.guild,
      now,
    ]);
    return now;
  }
  // How many wishes this person has already had accepted for one workflow inside the week, as the
  // allowance counts them: everything since the line, if there is one.
  weekly(p: { user: string; guild: string }, route: string, now = Date.now()) {
    return this.db
      .query<
        { n: number },
        [string, string, string, number, number]
      >("SELECT count(*) AS n FROM jobs WHERE user=? AND route=? AND guild=? AND submitted>? AND submitted>? AND status!='failed'")
      .get(p.user, route, p.guild, now - week, this.since(p))!.n;
  }
  submit(t: Ticket, route: string, weekly: number, now = Date.now()) {
    if (t.status !== "draft") throw stale();
    return this.db.transaction(() => {
      const used = this.weekly(t, route, now);
      if (used >= weekly)
        throw new Notice(
          "Weekly limit reached for " + route + " (" + weekly + " per 7 days). Your draft is saved.",
        );
      this.change(t, "route=?,submitted=?,status='queued',notified=0", [route, now]);
      return this.get(t.id);
    }).immediate();
  }
  private change(t: Ticket, sql: string, args: (string | number)[]) {
    const result = this.db.run("UPDATE jobs SET rev=rev+1," + sql + " WHERE id=? AND rev=? AND status=?", [
      ...args,
      t.id,
      t.rev,
      t.status,
    ]);
    if (!result.changes) throw stale();
  }
  // `why` is worth a column of its own: the person dismisses the notice about a failed wish, the body
  // is emptied because a finished wish has nothing left to show, and the next start sweeps the row.
  // Nothing else about a failure changes, so an app that has no reason to give is unaffected.
  move(t: Ticket, next: Status, why?: string) {
    const allowed: Record<Status, Status[]> = {
      draft: ["cancelled"],
      queued: ["cancelled", "running", "sending", "failed"],
      running: ["sending", "failed"],
      sending: ["sent", "queued", "failed"],
      sent: [],
      failed: ["cancelled"],
      cancelled: [],
    };
    if (!allowed[t.status].includes(next)) throw stale();
    const clear = next === "cancelled" || next === "sent" || next === "failed";
    const result = this.db.transaction(() => {
      this.change(
        t,
        "status=?,notified=0" + (clear ? ",body='{}'" : "") + (next === "failed" ? ",error=?" : ""),
        next === "failed" ? [next, (why ?? "no reason was given").slice(0, 400)] : [next],
      );
      if (next === "sent" && t.body.policy)
        this.db.run("INSERT INTO outputs VALUES(?,?,?)", [t.id, t.guild, t.channel]);
      return this.get(t.id);
    }).immediate();
    if (clear) this.onDiscard?.(t.body);
    return result;
  }
  published(id: string, p: Person) {
    return !!this.db
      .query("SELECT 1 FROM outputs WHERE id=? AND guild=? AND channel=?")
      .get(id, p.guild, p.channel);
  }
  pending(status: Status, unnotified = false, limit = 20, guild?: string) {
    return this.db
      .query<Row, [string, number, string, string, number]>(
        "SELECT " +
          fields +
          " FROM jobs WHERE status=? AND (?=0 OR notified=0) AND (?='' OR guild=?) ORDER BY submitted,rowid LIMIT ?",
      )
      .all(status, +unnotified, guild ?? "", guild ?? "", limit)
      .map(ticket);
  }
  notified(t: Ticket) {
    this.db.run("UPDATE jobs SET notified=1 WHERE id=? AND rev=?", [t.id, t.rev]);
  }
  next(guild: string) {
    const r = this.db
      .query<
        Row,
        [string]
      >("SELECT " + fields + " FROM jobs WHERE guild=? AND status='queued' AND notified=1 ORDER BY submitted,rowid LIMIT 1")
      .get(guild);
    return r ? ticket(r) : undefined;
  }
  // How often this person has already had a wish accepted, for a rate window
  // the app configures separately from the per-workflow weekly allowance.
  recent(p: Person, minutes: number, now = Date.now()) {
    return this.db
      .query<
        { n: number },
        [string, string, string, number, number]
      >("SELECT count(*) AS n FROM jobs WHERE user=? AND guild=? AND channel=? AND submitted>? AND submitted>? AND status!='failed'")
      .get(p.user, p.guild, p.channel, now - minutes * 60000, this.since(p))!.n;
  }
  position(t: Ticket) {
    return this.db
      .query<
        { n: number },
        [string]
      >("SELECT count(*) AS n FROM jobs WHERE status IN ('queued','running','sending') AND (submitted,rowid) <= (SELECT submitted,rowid FROM jobs WHERE id=?)")
      .get(t.id)!.n;
  }
}

/**
 * Everything an app asks a wish store, with `await`-friendly answers. The queue's synchronous
 * methods slot in as readily as the durable ledger's promises — callers await either — so a
 * server can run one room on the queue and the next on the spine while the window is open.
 */
export interface WishStore {
  onDiscard?: (body: Draft) => unknown;
  // A ledger-backed store's wishes are driven by their tasks, not by a poller: `drive === false`
  // means the app should not start its worker loop. A ledger-backed store must set it: a worker
  // left running polls `requests.sqlite`, which the ledger never writes, and silently runs no
  // wishes — the flag is the one source of truth for "no task phases here", shared with the
  // announcement gate in the button flow.
  drive?: boolean;
  bind?(bot: string, guild: string, app: string): void;
  active(p: Person, id?: string): Ticket | undefined | Promise<Ticket | undefined>;
  owned(p: Person, ref: string): Ticket | Promise<Ticket>;
  get(id: string): Ticket | Promise<Ticket>;
  create(p: Person, body: Draft): Ticket | Promise<Ticket>;
  edit(t: Ticket, body: Draft, queued?: boolean): Ticket | Promise<Ticket>;
  submit(t: Ticket, route: string, weekly: number, now?: number): Ticket | Promise<Ticket>;
  notified(t: Ticket): unknown | Promise<unknown>;
  next(guild: string): Ticket | undefined | Promise<Ticket | undefined>;
  pending(status: Status, unnotified?: boolean, limit?: number, guild?: string): Ticket[] | Promise<Ticket[]>;
  move(t: Ticket, next: Status, why?: string): Ticket | Promise<Ticket>;
  abandon(): number | Promise<number>;
  prune(now?: number): unknown | Promise<unknown>;
  weekly(p: Person, route: string, now?: number): number | Promise<number>;
  reset(p: Person, now?: number): unknown | Promise<unknown>;
  recent(p: Person, minutes: number, now?: number): number | Promise<number>;
  position(t: Ticket): number | Promise<number>;
  published(id: string, p: Person): boolean | Promise<boolean>;
  close(): unknown | Promise<unknown>;
}

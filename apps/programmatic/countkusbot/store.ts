// SPDX-License-Identifier: AGPL-3.0-only
import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { attempt, casualChat, emptySession } from "./count.ts";

interface Channel {
  guild_id: string;
  enabled: number;
  require_alternating_users: number;
  allow_chat: number;
  count: number;
  session_json: string;
  last_user_id: string | null;
  last_message_id: string | null;
}

type Outcome =
  | { kind: "ignored" | "correct" | "protected" }
  | { kind: "reset"; previous: number; error: string };

// Same tables and v1 session snapshots as the standalone Countku Discord database.
function initialize(db: Database) {
  db.run("PRAGMA locking_mode = EXCLUSIVE");
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run(`CREATE TABLE IF NOT EXISTS countku_channels (
    channel_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    require_alternating_users INTEGER NOT NULL DEFAULT 1, allow_chat INTEGER NOT NULL DEFAULT 0,
    count INTEGER NOT NULL DEFAULT 0, session_json TEXT NOT NULL,
    last_user_id TEXT, last_message_id TEXT, updated_at TEXT NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS countku_griefers (
    channel_id TEXT NOT NULL REFERENCES countku_channels(channel_id) ON DELETE CASCADE,
    user_id TEXT NOT NULL, suspended_until INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel_id, user_id)
  )`);
  if (!db.query("SELECT 1 FROM pragma_table_info('countku_channels') WHERE name='allow_chat'").get())
    db.run("ALTER TABLE countku_channels ADD COLUMN allow_chat INTEGER NOT NULL DEFAULT 0");
  if (!db.query("SELECT 1 FROM pragma_table_info('countku_griefers') WHERE name='suspended_until'").get())
    db.run("ALTER TABLE countku_griefers ADD COLUMN suspended_until INTEGER NOT NULL DEFAULT 0");
  db.run(`CREATE TABLE IF NOT EXISTS countku_grief_blocks (
    message_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, user_id TEXT NOT NULL,
    handled_at INTEGER, moderator_id TEXT,
    FOREIGN KEY (channel_id, user_id) REFERENCES countku_griefers(channel_id, user_id) ON DELETE CASCADE
  )`);
  // The rank belongs to a member of the server, not to one counting channel, so it keys there.
  db.run(`CREATE TABLE IF NOT EXISTS countku_roles (
    guild_id TEXT NOT NULL, user_id TEXT NOT NULL, earned_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  )`);
}

export class Store {
  private readonly db: Database;
  // How long a moderator's ❌ suspends a griefer's protection; the service YAML owns the length.
  private readonly suspensionMs: number;

  constructor(path: string, suspensionMs = 15 * 60_000) {
    this.suspensionMs = suspensionMs;
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { mode: 0o700, recursive: true });
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("Unsafe Countku database");
    }
    this.db = new Database(path, { create: true, strict: true });
    try {
      initialize(this.db);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  get(channel: string) {
    return this.db.query<Channel, [string]>("SELECT * FROM countku_channels WHERE channel_id=?").get(channel);
  }

  setup(channel: string, guild: string, alternate: boolean) {
    // An upsert, not REPLACE: resetting a run must not cascade-delete grief protection.
    this.db
      .query(
        `INSERT INTO countku_channels
      (channel_id, guild_id, enabled, require_alternating_users, allow_chat, count, session_json, updated_at)
      VALUES (?, ?, 1, ?, 0, 0, ?, ?)
      ON CONFLICT(channel_id) DO UPDATE SET enabled=1, allow_chat=0, count=0,
        require_alternating_users=excluded.require_alternating_users, session_json=excluded.session_json,
        last_user_id=NULL, last_message_id=NULL, updated_at=excluded.updated_at`,
      )
      .run(channel, guild, Number(alternate), emptySession, new Date().toISOString());
  }

  chat(channel: string, enabled: boolean) {
    this.db
      .query("UPDATE countku_channels SET allow_chat=?, updated_at=? WHERE channel_id=?")
      .run(Number(enabled), new Date().toISOString(), channel);
  }

  disable(channel: string) {
    this.db
      .query("UPDATE countku_channels SET enabled=0, updated_at=? WHERE channel_id=?")
      .run(new Date().toISOString(), channel);
  }

  reset(channel: string) {
    this.db
      .query(
        `UPDATE countku_channels SET count=0, session_json=?,
      last_user_id=NULL, last_message_id=NULL, updated_at=? WHERE channel_id=?`,
      )
      .run(emptySession, new Date().toISOString(), channel);
  }

  count(channel: string, guild: string, user: string, message: string, text: string): Outcome {
    const run = this.get(channel);
    if (!run?.enabled || run.guild_id !== guild || (run.allow_chat && casualChat(text)))
      return { kind: "ignored" };

    const next = run.count + 1;
    const result =
      run.require_alternating_users && run.last_user_id === user
        ? { error: "You cannot count twice in a row." }
        : attempt(text, next, run.session_json);
    if (result.error !== undefined) {
      if (this.protected(channel, user)) return { kind: "protected" };
      this.reset(channel);
      return { kind: "reset", previous: run.count, error: result.error };
    }
    this.db
      .query(
        `UPDATE countku_channels SET count=?, session_json=?,
      last_user_id=?, last_message_id=?, updated_at=? WHERE channel_id=?`,
      )
      .run(next, result.session, user, message, new Date().toISOString(), channel);
    return { kind: "correct" };
  }

  designate(channel: string, users: string[], enabled: boolean) {
    const query = this.db.query(
      enabled
        ? "INSERT OR IGNORE INTO countku_griefers (channel_id,user_id) VALUES (?,?)"
        : "DELETE FROM countku_griefers WHERE channel_id=? AND user_id=?",
    );
    this.db.transaction(() => {
      for (const user of users) query.run(channel, user);
    })();
  }

  protected(channel: string, user: string, now = Date.now()) {
    return !!this.db
      .query("SELECT 1 FROM countku_griefers WHERE channel_id=? AND user_id=? AND suspended_until<=?")
      .get(channel, user, now);
  }

  remember(channel: string, user: string, reply: string) {
    this.db
      .query(
        `INSERT OR IGNORE INTO countku_grief_blocks (message_id,channel_id,user_id)
      SELECT ?,channel_id,user_id FROM countku_griefers WHERE channel_id=? AND user_id=?`,
      )
      .run(reply, channel, user);
  }

  pending(channel: string, reply: string) {
    return this.db
      .query<{ user_id: string }, [string, string]>(
        `SELECT user_id FROM countku_grief_blocks
      WHERE channel_id=? AND message_id=? AND handled_at IS NULL`,
      )
      .get(channel, reply);
  }

  override(channel: string, guild: string, reply: string, moderator: string, now = Date.now()) {
    return this.db.transaction(() => {
      const run = this.get(channel);
      const block = this.pending(channel, reply);
      if (!run?.enabled || run.guild_id !== guild || !block) return;
      this.db
        .query("UPDATE countku_grief_blocks SET handled_at=?, moderator_id=? WHERE message_id=?")
        .run(now, moderator, reply);
      this.db
        .query(
          `UPDATE countku_griefers SET suspended_until=max(suspended_until, ?)
        WHERE channel_id=? AND user_id=?`,
        )
        .run(now + this.suspensionMs, channel, block.user_id);
      this.reset(channel);
      return { user: block.user_id, previous: run.count };
    })();
  }

  // The rank: one correct count earns it, and only another correct count keeps the window open.
  earn(guild: string, user: string, now = Date.now()) {
    this.db
      .query(
        `INSERT INTO countku_roles (guild_id, user_id, earned_at) VALUES (?,?,?)
      ON CONFLICT(guild_id, user_id) DO UPDATE SET earned_at=excluded.earned_at`,
      )
      .run(guild, user, now);
  }

  strip(guild: string, user: string) {
    this.db.query("DELETE FROM countku_roles WHERE guild_id=? AND user_id=?").run(guild, user);
  }

  // Holders whose window has run out, oldest earning first, so a long gap drains in order.
  expired(now: number, windowMs: number) {
    return this.db
      .query<{ guild_id: string; user_id: string }, [number]>(
        "SELECT guild_id, user_id FROM countku_roles WHERE earned_at<=? ORDER BY earned_at",
      )
      .all(now - windowMs);
  }
}

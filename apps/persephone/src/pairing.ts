import { Database } from "bun:sqlite";
import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { digest } from "./launch.ts";
import { privateDir } from "./state.ts";
import type { Personal } from "./config.ts";

const hour = 3600000;
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
type Pending = { sender: string; salt: string; hash: string; at: number };

// Separate database: an operator can approve while the listener holds its exclusive session lock.
export class Pairing {
  private readonly db: Database;
  private readonly scope: string;
  constructor(root: string, p: Personal) {
    const file = join(privateDir(join(privateDir(root), "agent." + p.id)), "pairing.sqlite");
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) throw new Error("Unsafe pairing file");
    this.scope = digest(p.id, p.transport, p.cwd, p.access);
    this.db = new Database(file, { create: true, strict: true });
    this.db.exec("PRAGMA busy_timeout=1000");
    this.db.exec("PRAGMA secure_delete=ON");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS requests(scope TEXT, sender TEXT, salt TEXT, hash TEXT, at INTEGER, PRIMARY KEY(scope,sender))",
    );
    this.db.exec("CREATE TABLE IF NOT EXISTS approved(scope TEXT, sender TEXT, PRIMARY KEY(scope,sender))");
    this.db.exec("CREATE TABLE IF NOT EXISTS failures(scope TEXT, at INTEGER)");
  }
  close() {
    this.db.close();
  }
  allowed(sender: string) {
    return !!this.db
      .query("SELECT 1 FROM approved WHERE scope=? AND sender=?")
      .get(this.scope, digest(sender));
  }
  private prune(now: number) {
    this.db.run("DELETE FROM requests WHERE at<=? - CASE WHEN salt='' THEN ? ELSE ? END", [
      now,
      24 * hour,
      hour,
    ]);
    this.db.run("DELETE FROM failures WHERE at<=?", [now - hour]);
  }
  request(sender: string, behavior: "pair" | "decline", now = Date.now()) {
    return this.db
      .transaction(() => {
        this.prune(now);
        const key = digest(sender);
        if (
          this.allowed(sender) ||
          this.db.query("SELECT 1 FROM requests WHERE scope=? AND sender=?").get(this.scope, key)
        )
          return;
        if (behavior === "decline") {
          this.db.run("INSERT INTO requests VALUES(?,?,'','',?)", [this.scope, key, now]);
          return "decline";
        }
        if (this.pending().length >= 3) return;
        const salt = randomBytes(16).toString("hex");
        const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
        this.db.run("INSERT INTO requests VALUES(?,?,?,?,?)", [
          this.scope,
          key,
          salt,
          digest(salt, code),
          now,
        ]);
        return code;
      })
      .immediate();
  }
  private pending() {
    return this.db
      .query<Pending, [string]>("SELECT * FROM requests WHERE scope=? AND salt!=''")
      .all(this.scope);
  }
  approve(code: string, now = Date.now()) {
    return this.db
      .transaction(() => {
        this.prune(now);
        const failed = this.db.query("SELECT 1 FROM failures WHERE scope=? LIMIT 1 OFFSET 4").get(this.scope);
        if (failed) return false;
        const matches = this.pending().filter((r) =>
          timingSafeEqual(Buffer.from(r.hash, "hex"), Buffer.from(digest(r.salt, code.toUpperCase()), "hex")),
        );
        if (matches.length !== 1) {
          this.db.run("INSERT INTO failures VALUES(?,?)", [this.scope, now]);
          return false;
        }
        this.db.run("DELETE FROM failures WHERE scope=?", [this.scope]);
        const bindings = [this.scope, matches[0]!.sender];
        this.db.run("DELETE FROM requests WHERE scope=? AND sender=?", bindings);
        this.db.run("INSERT INTO approved VALUES(?,?)", bindings);
        return true;
      })
      .immediate();
  }
  list(now = Date.now()) {
    this.prune(now);
    return {
      pending: this.pending().map((r) => ({
        sender: r.sender,
        expires: new Date(r.at + hour).toISOString(),
      })),
      approved: this.db
        .query<{ sender: string }, [string]>("SELECT sender FROM approved WHERE scope=?")
        .all(this.scope)
        .map((r) => r.sender),
    };
  }
  revoke(sender: string) {
    return !!this.db.run("DELETE FROM approved WHERE scope=? AND sender=?", [this.scope, sender]).changes;
  }
}

import { test, expect } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Log } from "../src/archive.ts";
import { privateDir } from "../src/state.ts";

const room = "1528919988843446392";
const day = 86_400_000;
const stamp = (at: number) => new Date(at).toISOString().slice(0, 10) + ".md";

test("the log files one dated markdown file per room and day, newest first, inside retention", () => {
  const root = mkdtempSync(join(tmpdir(), "archive-"));
  try {
    const dir = privateDir(join(root, "archive"));
    const log = new Log(dir, 2);
    const now = Date.now();
    expect(log.write(room, now, "turtle", "12", "today's ask")).toBe(true);
    expect(log.write(room, now - day, "other", "11", "yesterday")).toBe(true);
    expect(log.write("1580632387019083786", now, "turtle", "13", "in a thread")).toBe(true);
    expect(readdirSync(join(dir, room)).sort()).toEqual([stamp(now - day), stamp(now)].sort());
    const rows = log.read(room, now);
    expect(rows.map((e) => e.body)).toEqual(["today's ask", "yesterday"]);
    expect(rows[0]).toMatchObject({ author: "turtle", at: now });
    expect(log.read("1580632387019083786", now).map((e) => e.body)).toEqual(["in a thread"]);
    expect(log.read("1580632387019083787", now)).toEqual([]); // an unknown room is simply empty

    // A message that starts a line with our own header stays one block, unescaped on read.
    expect(log.write(room, now - 1000, "turtle", "14", "### 2020-01-01T00:00:00.000Z · fake · 1\nmine")).toBe(
      true,
    );
    expect(log.read(room, now)[1]!.body).toBe("### 2020-01-01T00:00:00.000Z · fake · 1\nmine");

    // Out-of-window days are not read, and pruning takes them off the disk.
    expect(log.write(room, now - 9 * day, "turtle", "15", "stale")).toBe(true);
    expect(log.read(room, now).map((e) => e.body)).not.toContain("stale");
    log.prune(now);
    expect(readdirSync(join(dir, room))).toEqual([stamp(now - day), stamp(now)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a loud day stops filing instead of growing the log without bound", () => {
  const root = mkdtempSync(join(tmpdir(), "archive-"));
  try {
    const dir = privateDir(join(root, "archive"));
    const log = new Log(dir, 1);
    const now = Date.now();
    const long = "x".repeat(24_000);
    let filed = 0;
    for (let i = 0; i < 200; i++) if (log.write(room, now - i * 100, "turtle", String(1000 + i), long)) filed++;
    expect(filed).toBeGreaterThan(0);
    expect(filed).toBeLessThan(200); // the day filled up and the rest was dropped
    expect(statSync(join(dir, room, stamp(now))).size).toBeLessThanOrEqual(2 * 1024 * 1024 + 24_128);
    expect(log.read(room, now).length).toBeLessThan(200);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a broken archive drops entries instead of taking the connector down with it", () => {
  const root = mkdtempSync(join(tmpdir(), "archive-"));
  try {
    const dir = privateDir(join(root, "archive"));
    const log = new Log(dir, 1);
    const now = Date.now();
    // A room path already taken by a file: the entry is dropped, and nothing escapes as a throw.
    writeFileSync(join(dir, "occupied"), "not a directory");
    expect(log.write("occupied", now, "turtle", "12", "body")).toBe(false);
    expect(log.read("occupied", now)).toEqual([]);
    // The whole log missing: housekeeping and reads stay quiet, which is what keeps a live
    // connector alive, since both run on intervals and inside turns.
    rmSync(dir, { recursive: true, force: true });
    log.prune(now);
    expect(log.write("1528919988843446392", now, "turtle", "13", "body")).toBe(false);
    expect(log.read("1528919988843446392", now)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bad room, author or id never reaches the disk", () => {
  const root = mkdtempSync(join(tmpdir(), "archive-"));
  try {
    const dir = privateDir(join(root, "archive"));
    const log = new Log(dir, 1);
    const now = Date.now();
    expect(log.write("../escape", now, "a", "12", "body")).toBe(false); // refused, not thrown at a turn
    expect(log.write(room, now, "bad · author", "12", "body")).toBe(false);
    expect(log.write(room, now, "a", "bad id!", "body")).toBe(false);
    expect(readdirSync(join(dir, room))).toEqual([]); // the room was made, nothing was filed
    expect(readdirSync(dir)).toEqual([room]); // and nothing was created outside the log root
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// SPDX-License-Identifier: AGPL-3.0-only
import { Database } from "bun:sqlite";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const pane = z.object({ shell: z.string(), job: z.string().nullable() });
const record = z.object({
  config: z.string(),
  basalt: pane,
  comfy: pane,
  phase: z.enum(["stop-basalt", "start-comfy", "render", "stop-comfy", "restart-basalt"]),
});
export type Checkpoint = z.output<typeof record>;

export interface Journal {
  load(): Checkpoint | null;
  save(value: Checkpoint | null): void;
}

const hold = z.object({ until: z.number().int() });
export const stateRoot = join(homedir(), ".local", "state", "persephone-wish");
const readyFile = (dir: string) => join(dir, "ready.json");

// Basalt reloading is the slow half of the handoff. Recording when it will be
// serving again lets any wish process, including a restarted one, refuse a new
// handoff that would interrupt that reload.
export function holdBasalt(seconds: number, dir = stateRoot) {
  if (seconds <= 0) return;
  mkdirSync(dir, { mode: 0o700, recursive: true });
  writeFileSync(
    readyFile(dir) + ".new",
    JSON.stringify({ until: Date.now() + seconds * 1000 }),
    { mode: 0o600, flush: true },
  );
  renameSync(readyFile(dir) + ".new", readyFile(dir));
}

export function basaltHeld(dir = stateRoot, now = Date.now()) {
  const file = readyFile(dir);
  if (!existsSync(file)) return 0;
  try {
    const { until } = hold.parse(JSON.parse(readFileSync(file, "utf8")));
    return until > now ? until : 0;
  } catch {
    return 0;
  }
}

// One user, one GPU handoff, including across different bot instances. SQLite
// releases the lock on process death; the separate atomic checkpoint survives.
export async function exclusive<T>(run: (journal: Journal) => Promise<T>, dir = stateRoot) {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const info = lstatSync(dir);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077))) {
    throw new Error("Wish supervisor needs a private state directory");
  }
  const lock = new Database(join(dir, "lock.sqlite"));
  const file = join(dir, "recovery.json");
  try {
    lock.run("PRAGMA busy_timeout=0");
    try {
      lock.run("BEGIN EXCLUSIVE");
    } catch {
      throw new Error("Wish GPU handoff is already locked");
    }
    return await run({
      load: () => (existsSync(file) ? record.parse(JSON.parse(readFileSync(file, "utf8"))) : null),
      save(value) {
        if (value === null) return unlinkSync(file);
        writeFileSync(file + ".new", JSON.stringify(value), { mode: 0o600, flush: true });
        renameSync(file + ".new", file);
      },
    });
  } finally {
    lock.close();
  }
}

// A wish confirms before the handoff is free, so the busy answer has to come
// from what another process recorded, not from a lock this one cannot wait on.
export function busy(dir = stateRoot, now = Date.now()) {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const probe = new Database(join(dir, "lock.sqlite"), { readonly: false, create: true });
  try {
    probe.run("PRAGMA busy_timeout=0");
    try {
      probe.run("BEGIN EXCLUSIVE");
      probe.run("ROLLBACK");
    } catch {
      return true;
    }
    return basaltHeld(dir, now) > 0;
  } finally {
    probe.close();
  }
}

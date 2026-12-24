import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue, code } from "./queue.ts";

const person = { user: "20", guild: "30", channel: "40" };


test("a failed wish keeps its wording and its reason; a cancelled one keeps neither", () => {
  const dir = mkdtempSync(join(tmpdir(), "request-"));
  const q = new Queue(dir);
  try {
    q.bind("bot", "guild", "wish");
    const a = q.create(person, { prompt: "a lighthouse at dusk", route: "generate" });
    q.submit(a, "generate", 1);
    const failed = q.move(q.get(a.id), "failed", "ComfyUI finished the prompt and executed nothing");
    expect(failed.error).toBe("ComfyUI finished the prompt and executed nothing");
    // The body is emptied like any finished wish, so /status cannot ask for the staged image that
    // discarding the wish already deleted. `Draft` says a prompt is in it, so the check is that
    // nothing survives, which is what the row actually holds.
    expect(Object.keys(failed.body)).toEqual([]);
    // Still this person's wish, so /status has something to read back.
    expect(q.active(person)?.id).toBe(a.id);
    q.close();
    // Restarted, the reason is still there — and still there after the startup sweep turns the row into
    // a cancelled one, because that sweep only touches status, revision and body.
    const again = new Queue(dir);
    try {
      expect(again.get(a.id).error).toBe("ComfyUI finished the prompt and executed nothing");
      expect(again.abandon()).toBe(1);
      expect(again.get(a.id)).toMatchObject({
        status: "cancelled",
        error: "ComfyUI finished the prompt and executed nothing",
      });
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // A cancelled wish that was never run keeps nothing, exactly as before the reason existed.
    const clean = new Queue(dir);
    try {
      const b = clean.create({ ...person, channel: "41" }, { prompt: "never mind" });
      expect(Object.keys(clean.move(b, "cancelled").body)).toEqual([]);
      expect(clean.get(b.id).error).toBeNull();
      clean.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("a fresh process cancels what the last one left open, and nothing that finished", () => {
  const dir = mkdtempSync(join(tmpdir(), "request-"));
  let q = new Queue(dir);
  try {
    q.bind("bot", "guild", "wish");
    // A rolling limit is counted per person per route, so each row gets its own person.
    const left = q.create({ ...person, user: "21", channel: "41" }, { prompt: "unanswered" });
    const queued = q.submit(q.create({ ...person, user: "22", channel: "42" }, { prompt: "in flight" }), "generate", 1);
    const sent = q.create({ ...person, user: "23", channel: "43" }, { prompt: "posted" });
    q.submit(sent, "generate", 1);
    q.move(q.move(q.get(sent.id), "running"), "sending");
    q.move(q.get(sent.id), "sent");
    const failed = q.submit(q.create({ ...person, user: "24", channel: "44" }, { prompt: "broke" }), "generate", 1);
    q.move(q.get(failed.id), "failed"); // while a process lives, this row is /status-able and /cancellable
    q.close();

    // The process that owned those two rows stopped with them still open.
    q = new Queue(dir);
    q.bind("bot", "guild", "wish");
    const seen: unknown[] = [];
    q.onDiscard = (body) => seen.push(body);
    expect(q.abandon()).toBe(3);
    expect(seen).toHaveLength(3);
    // Nothing is active for anyone now, so /wish starts a fresh draft instead of refusing.
    expect(q.active({ ...person, user: "21", channel: "41" })).toBeUndefined();
    expect(q.active({ ...person, user: "22", channel: "42" })).toBeUndefined();
    expect(q.active({ ...person, user: "24", channel: "44" })).toBeUndefined();
    expect(q.pending("queued")).toHaveLength(0);
    expect(() => q.owned({ ...person, user: "22", channel: "42" }, code(queued))).toThrow();
    // A cancelled row's dialog is dead, and a finished one is untouched.
    expect(() => q.owned({ ...person, user: "21", channel: "41" }, code(left))).toThrow();
    expect(q.get(sent.id).status).toBe("sent");
    expect(q.abandon()).toBe(0); // finished work is never touched twice
    // The draft slot the abandoned row held is free again, which is what lets /wish begin.
    q.create({ ...person, user: "21", channel: "41" }, { prompt: "wishing again" });
  } finally {
    q.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("reopen, stale prompts, private buttons, queue position, per-route rolling limits", () => {
  const dir = mkdtempSync(join(tmpdir(), "request-"));
  let q = new Queue(dir);
  try {
    q.bind("bot", "guild", "vidya");
    expect(() => q.bind("bot", "guild", "wish")).toThrow("separate");
    expect(() => q.bind("other", "guild", "vidya")).toThrow("separate");
    const a = q.create(person, { prompt: "first" });
    const b = q.edit(a, { prompt: "second" });
    expect(() => q.submit(a, "generate", 1)).toThrow();
    for (const prop of ["user", "channel", "guild"])
      expect(() => q.owned({ ...person, [prop]: "99" }, code(b))).toThrow();
    q.close();
    q = new Queue(dir);
    q.bind("bot", "guild", "vidya");
    expect(q.owned(person, code(b)).body.prompt).toBe("second");
    const then = Date.now();
    const c = q.submit(b, "generate", 1, then);
    expect(() => q.submit(b, "generate", 1, then)).toThrow();
    const d = q.create(person, { prompt: "third" });
    expect(() => q.submit(d, "generate", 1, then + 1)).toThrow("Weekly");
    const e = q.submit(d, "edit", 1, then + 1);
    expect(q.position(e)).toBe(2);
    q.notified(c);
    expect(q.next(person.guild)?.id).toBe(c.id);
    q.move(c, "cancelled");
    expect(q.next(person.guild)).toBeUndefined();
    const f = q.create(person, { prompt: "fourth" });
    expect(() => q.submit(f, "edit", 1, then + 604800000)).toThrow("Weekly");
    expect(q.submit(f, "edit", 1, then + 604800001).route).toBe("edit");
    expect(q.pending("queued")).toHaveLength(2);
  } finally {
    q.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { realpath } from "node:fs/promises";
import { shelf } from "../src/shelf.ts";
import { Log } from "../src/archive.ts";
import { card, emoji } from "../src/card.ts";
import { draw } from "../src/draw.ts";
import type { Media } from "../src/platform.ts";

const signal = new AbortController().signal;
test("virtual shelf: no outside, hidden or linked paths; numbered paging, literal recall, bounded regex", async () => {
  const dir = mkdtempSync(join(await realpath(tmpdir()), "shelf-"));
  try {
    const root = join(dir, "docs");
    mkdirSync(root);
    writeFileSync(join(root, "hello.md"), "abc\n" + "Foo\n".repeat(15) + "fin");
    writeFileSync(join(root, ".env"), "Foo-SECRET");
    symlinkSync(dir, join(root, "out"), "junction");
    // A real log root, the shape state.ts writes: one directory per room, one dated file per day.
    const room = "1528919988843446392";
    const log = join(dir, "log");
    mkdirSync(join(log, room), { recursive: true });
    const archive = new Log(log, 2);
    const now = Date.now();
    const date = new Date(now - 1000).toISOString().slice(0, 10) + ".md";
    archive.write(room, now - 1000, "osmar", "12", "literal .* (abc)");
    for (let i = 0; i < 260; i++) archive.write(room, now - i, "other", String(100 + i), "later");
    archive.write("thread", now, "osmar", "13", "not-visible");
    archive.write(room, now - 172801000, "osmar", "14", "not-visible");
    const tools = shelf({ omp: root }, { log: archive, room });
    const run = async (name: string, v: unknown) =>
      JSON.stringify(await tools.find((t) => t.name === name)!.invoke(v, signal));
    for (const path of [
      "omp/.env",
      "omp/../out",
      "omp/out",
      "omp/a:b",
      "C:\\outside",
      "/outside",
      "omp/./hello.md",
    ])
      await expect(run("_read", { path })).rejects.toThrow();
    expect(await run("_read", { path: "omp/hello.md", offset: -1 })).toContain("17| fin");
    expect(await run("_read", { path: "discord" })).toContain(room + "/");
    const file = "discord/" + room + "/" + date;
    expect(await run("_read", { path: "discord/" + room })).toContain(date);
    expect(await run("_read", { path: file })).toContain("literal");
    expect(await run("_search", { pattern: "literal" })).toContain(file + ":");
    expect(await run("_search", { pattern: "not-visible" })).not.toContain("not-visible");
    expect(await run("_recall", { path: file, author: "@Osmar" })).toContain("literal");
    for (const name of ["_read", "_recall", "_search"])
      await expect(run(name, { path: "discord/thread", ...(name === "_search" ? { pattern: "." } : {}) })).rejects.toThrow();
    expect(await run("_recall", { path: "discord", query: "literal" })).toContain("literal");
    await expect(run("_recall", { path: "omp", query: "literal" })).rejects.toThrow();
    expect(await run("_recall", { query: ".*" })).toContain("literal");

    expect(await run("_recall", { query: "^lit" })).not.toContain("literal");

    const hits = await run("_search", { pattern: "foo", ignore_case: true });
    expect(hits.match(/Foo/g)?.length).toBe(10);
    expect(hits).not.toContain("SECRET");
    await expect(run("_search", { pattern: "foo", ignore_case: "true" })).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cards require HTTPS links; drawing renders real PNG and replaces a name", async () => {
  const media: Media = { cards: [], images: new Map() };
  expect(emoji.safeParse("🐢").success).toBe(true);
  expect(emoji.safeParse("ab").success).toBe(false);
  const blocks = [{ type: "text", text: "okay", button: { label: "docs", url: "https://example.org" } }];
  const send = card(media);
  await send.invoke({ blocks }, signal);
  expect(media.cards.length).toBe(1);
  await expect(
    send.invoke({ blocks: [{ type: "text", text: "x", thumbnail: "file:///bad" }] }, signal),
  ).rejects.toThrow();
  const render = draw(media);
  const sample = {
    name: "diagram",
    description: "A red dot",
    svg: '<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="4" fill="red"/></svg>',
  };
  for (let i = 0; i < 2; i++)
    expect((await render.invoke(sample, signal))[0]).toMatchObject({ type: "image" });
  expect(media.images.size).toBe(1);
  expect(Array.from(media.images.get("diagram.png")!.bytes.slice(0, 4))).toEqual([137, 80, 78, 71]);
  await expect(
    render.invoke({ ...sample, svg: '<svg viewBox="0 0 8 8"><image href="file:///bad"/></svg>' }, signal),
  ).rejects.toThrow();
});

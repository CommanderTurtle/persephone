import { test, expect, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Queue, code } from "../shared/queue.ts";
import { fixture } from "../shared/fixture.ts";
import { config, vidya } from "./index.ts";

test("video submission is independent of optional AI, amendments invalidate old deliveries and only owner sends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vidya-"));
  const queue = new Queue(dir);
  const { client, posted, dm, hit, p } = fixture();
  const bot = vidya(
    config.parse({
      owner_id: "10",
      guild_id: "30",
      channels: ["40"],
      advisor: { config: "missing.yml", profile: "helper" },
      suggest_text: "Rewrite this draft, then stop.",
    }),
    dir,
    client,
    queue,
    new AbortController().signal,
  );
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => new Response("video"), { preconnect: fetch.preconnect }),
  );
  try {
    const draft = await bot.handle(hit("vidya", { prompt: "z".repeat(5400) }));
    expect(draft.files).toHaveLength(1);
    const t = queue.active(p)!;
    const submitted = await bot.handle(hit("confirm:" + code(t)));
    expect(submitted.content).toContain("ETA");
    await bot.notify();
    const pending = queue.active(p)!;
    expect(dm[0]?.content).toContain(code(pending));
    expect(posted).toHaveLength(0);
    await bot.handle(hit("append", { prompt: "daylight" }));
    const revised = queue.active(p)!;
    expect(revised.body.prompt.endsWith("daylight")).toBe(true);
    await bot.notify();
    await bot.notify();
    expect(dm).toHaveLength(2);
    await expect(bot.handle(hit("queue"))).rejects.toThrow("owner");
    const video = {
      name: "test.mp4",
      url: "https://cdn.discordapp.com/attachments/40/99/test.mp4",
      contentType: "video/mp4",
      size: 5,
    };
    await expect(bot.handle(hit("send", { request: code(pending), video }, "10"))).rejects.toThrow("latest");
    await expect(bot.handle(hit("send", { request: code(revised), video }, "21"))).rejects.toThrow("owner");
    await expect(
      bot.handle(
        hit("send", { request: code(revised), video: { ...video, url: "http://localhost/" } }, "10"),
      ),
    ).rejects.toThrow("Discord attachment");
    expect(mock).not.toHaveBeenCalled();
    await bot.handle(hit("send", { request: code(revised), video }, "10"));
    expect(posted).toHaveLength(1);
    expect(posted[0]?.content).toBe("<@20> Your Cinema Request has arrived!");
    expect(queue.get(t.id).status).toBe("sent");
    expect(JSON.stringify(queue.get(t.id))).not.toContain("daylight");
    await bot.handle(hit("vidya", { prompt: "one more" }));
    await expect(bot.handle(hit("confirm:" + code(queue.active(p)!)))).rejects.toThrow("Weekly");
    await bot.handle(hit("cancel"));
    expect(queue.active(p)).toBeUndefined();
  } finally {
    mock.mockRestore();
    bot.close();
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

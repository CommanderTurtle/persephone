import { expect, test } from "bun:test";
import { animation } from "../src/animation.ts";
import { draw } from "../src/draw.ts";
import { discord } from "../src/platforms/discord.ts";
import type { Media } from "../src/platform.ts";

const svg = '<svg viewBox="0 0 96 96"><circle cy="48" r="10" fill="crimson">' +
  '<animate attributeName="cx" values="12;84;12" dur="1s" repeatCount="indefinite"/></circle></svg>';
const signal = new AbortController().signal;
const media = (): Media => ({ images: new Map(), cards: [] });
const args = { name: "dot", description: "Moving red dot", svg, animated: true };

test("animation is deterministic and cannot target arbitrary attributes or durations", () => {
  const clip = animation(svg);
  expect(clip.frame(0)).toContain('cx="12"');
  expect(clip.frame(5)).toContain('cx="60"');
  expect(clip.frame(15)).toBe(clip.frame(0));
  const rotate = animation('<svg><g><animateTransform attributeName="transform" type="rotate" ' +
    'from="0 5 5" to="360 5 5" dur="2s"/></g></svg>');
  expect(rotate.frame(15)).toContain("rotate(180 5 5)");
  expect(() => animation(svg.replace("cx", "href"))).toThrow();
  expect(() => animation(svg.replace("1s", "1h"))).toThrow();
  expect(() => animation(svg.replace("84", "NaN"))).toThrow();
});

test.skipIf(!Bun.which("avifenc"))("a looping AVIF goes to Discord and a PNG comes back to OMP", async () => {
  const queue = media();
  const render = draw(queue);
  const output = await render.invoke(args, signal);
  expect(output[0]).toMatchObject({ type: "image", mimeType: "image/png" });
  const clip = queue.images.get("dot.avif")!;
  const header = Buffer.from(clip.bytes).toString("latin1");
  expect(header).toContain("ftypavis");
  expect(header).toContain("moov");

  const io = discord({ tokenEnv: "TOKEN", messageContent: true }, () => "fake", false, async (_, init) => {
    const form = init.body as FormData;
    const file = form.get("files[0]") as File;
    expect(file.name).toBe("dot.avif");
    expect(file.type).toBe("image/avif");
    expect(JSON.parse(String(form.get("payload_json"))).attachments[0].description).toBe(args.description);
    expect(await file.bytes()).toEqual(new Uint8Array(clip.bytes));
    return new Response(null, { status: 204 });
  });
  await io.publish!({ id: "1", sender: "2", room: "3", addressed: true, direct: false, text: "go" }, queue, signal);
  await expect(render.invoke({ ...args, svg: svg.replace("cx", "href") }, signal)).rejects.toThrow();
  expect(queue.images.get("dot.avif")).toBe(clip);
  await render.invoke({ ...args, svg: svg.replace(/<animate[^>]+\/>/, ""), animated: false }, signal);
  expect([...queue.images.keys()]).toEqual(["dot.png"]);
}, 30000);

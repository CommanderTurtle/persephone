import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { tool, words } from "./tool.ts";
import { environment } from "./launch.ts";
import type { Media } from "./platform.ts";

/** One line, at most 200 characters: why the encoder gave up, never its whole transcript. Bun and
 * Rust both print the message above their footer, so the message wins over the last line. */
function reason(why: string) {
  const lines = why.trim().split("\n").filter(Boolean);
  const message = lines.find((l) => /^(?:error|panic|fatal)\b|panicked at|memory allocation/iu.test(l.trim())) ??
    lines.at(-1);
  return (message ?? "").trim().slice(0, 200) || "no output";
}

async function run(args: string[], signal: AbortSignal, cwd: string, svg?: string) {
  signal.throwIfAborted();
  const child = Bun.spawn(args, {
    cwd, env: environment(), stdin: svg ? new Blob([svg]) : "ignore", stdout: "pipe", stderr: "pipe",
  });
  const kill = () => child.kill(9);
  signal.addEventListener("abort", kill, { once: true });
  try {
    // Drain both pipes at once: an undrained stderr deadlocks a chatty avifenc, and that first line
    // is the only surviving record of why resvg or the encoder gave up.
    const [bytes, why, code] = await Promise.all([
      new Response(child.stdout).bytes(),
      new Response(child.stderr).text().catch(() => ""),
      child.exited,
    ]);
    signal.throwIfAborted();
    if (code) throw new Error("Drawing failed: " + reason(why));
    return bytes;
  } finally {
    signal.removeEventListener("abort", kill);
    if (child.exitCode === null) kill();
    await child.exited;
  }
}

async function encode(svg: string, encoder: string, signal: AbortSignal) {
  const cwd = await mkdtemp(join(tmpdir(), "persephone-draw-"));
  try {
    const info = await run([process.execPath, "--no-env-file", import.meta.dir + "/render.ts", "--animated"], signal, cwd, svg);
    const [frames, ms] = new TextDecoder().decode(info).trim().split(" ").map(Number);
    if (!frames || !ms || frames > 60 || ms > 6000) throw new Error("Invalid clip");
    const files = Array.from({ length: frames }, (_, i) => i + ".png");
    await run([encoder, "-j", "2", "-s", "9", "--timescale", String(frames * 1000),
      "--duration", String(ms), "--repetition-count", "infinite", ...files, "clip.avif"], signal, cwd);
    const clip = Bun.file(join(cwd, "clip.avif"));
    if (!clip.size || clip.size > 2_000_000) throw new Error("Invalid AVIF size");
    return { bytes: await clip.bytes(), preview: await Bun.file(join(cwd, "0.png")).bytes() };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function draw(media: Media) {
  const encoder = Bun.which("avifenc");
  return tool(
    "_draw",
    "Queue a PNG. Use SVG with a viewBox and basic geometry/text, no CSS, references or entities. Redraw a name to replace. " +
      (encoder ? "For looping AVIF set animated:true and nest animate or animateTransform inside shapes/groups. " +
        "Use values or from/to, numeric coordinates, opacity, #rrggbb fill/stroke or rotate/translate/scale. " +
        "Use a shared dur like 2s, up to 6s. Preview is the first PNG frame." : "Animation unavailable; omit animated."),
    z.strictObject({
      svg: z.string().min(1).max(64000),
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}(\.(png|avif))?$/),
      description: z.string().min(1).max(1024),
      animated: z.boolean().default(false),
    }),
    async ({ svg, name, description, animated }, signal) => {
      const stem = name.replace(/\.(png|avif)$/, "");
      const key = stem + (animated ? ".avif" : ".png");
      const previous = stem + (animated ? ".png" : ".avif");
      const full = () => !media.images.has(key) && !media.images.has(previous) && media.images.size >= 3;
      if (full()) throw new Error("Drawing limit");
      if (animated && !encoder) return words("Animation requires avifenc. No file queued. Use a static SVG instead.");
      const budget = AbortSignal.any([signal, AbortSignal.timeout(animated ? 20000 : 5000)]);
      const clip = animated ? await encode(svg, encoder!, budget) : undefined;
      const preview = clip?.preview ?? await run([process.execPath, "--no-env-file", import.meta.dir + "/render.ts"], budget, import.meta.dir, svg);
      budget.throwIfAborted();
      if (!preview.length || full()) throw new Error("Invalid drawing");
      media.images.delete(previous);
      media.images.set(key, { bytes: clip?.bytes ?? preview, type: clip ? "image/avif" : "image/png", description });
      return [{ type: "image", mimeType: "image/png", data: Buffer.from(preview).toString("base64") }];
    },
  );
}

import { z } from "zod";
import { tool } from "./tool.ts";
import { environment } from "./launch.ts";
import type { Media } from "./platform.ts";

export function draw(media: Media) {
  return tool(
    "_draw",
    "Queue a PNG. Use SVG with a viewBox and basic geometry/text, no CSS, references or entities. Redraw a name to replace.",
    z.strictObject({
      svg: z.string().max(64000),
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}(\.png)?$/),
      description: z.string().min(1).max(1024),
    }),
    async ({ svg, name, description }, signal) => {
      const key = name.endsWith(".png") ? name : name + ".png";
      if (!media.images.has(key) && media.images.size >= 3) throw new Error("Drawing limit");
      const proc = Bun.spawn([process.execPath, "--no-env-file", import.meta.dir + "/render.ts"], {
        env: environment(),
        stdin: new Blob([svg]),
        stdout: "pipe",
        stderr: "ignore",
      });
      const budget = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const kill = () => proc.kill(9);
      budget.addEventListener("abort", kill, { once: true });
      try {
        const [png, status] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
        budget.throwIfAborted();
        if (status || !png.length || (!media.images.has(key) && media.images.size >= 3))
          throw new Error("Invalid SVG");
        media.images.set(key, { png, description });
        return [{ type: "image", mimeType: "image/png", data: Buffer.from(png).toString("base64") }];
      } finally {
        budget.removeEventListener("abort", kill);
      }
    },
  );
}

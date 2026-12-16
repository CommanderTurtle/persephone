import { z } from "zod";
import type { Media } from "./platform.ts";
import { tool, words } from "./tool.ts";
import type { Channel } from "./desktop.ts";

const fields = {
  screenshot: [],
  click: ["x", "y"],
  double_click: ["x", "y"],
  right_click: ["x", "y"],
  move: ["x", "y"],
  drag: ["x", "y", "to_x", "to_y"],
  scroll: ["direction"],
  type: ["text"],
  key: ["keys"],
  open: ["url"],
  wait: ["seconds"],
  run: ["command"],
};
const x = z.int().min(0).max(1279).optional();
const y = z.int().min(0).max(799).optional();
const input = z.strictObject({
  action: z.enum(Object.keys(fields) as (keyof typeof fields)[]),
  x,
  y,
  to_x: x,
  to_y: y,
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: z.int().min(1).max(100).optional(),
  text: z.string().min(1).max(32000).optional(),
  keys: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[A-Za-z0-9_]+(?:[+ ][A-Za-z0-9_]+)*$/)
    .optional(),
  url: z
    .url()
    .max(4096)
    .refine((s) => /^https?:\/\//i.test(s))
    .optional(),
  seconds: z.number().min(1).max(10).optional(),
  command: z.string().min(1).max(64000).optional(),
  share: z.boolean().optional(),
});
type Input = z.output<typeof input>;

// Data is always a buffer, not interpolated into Registry Hub expressions.
function chordKeys(chord: string) {
  const alias: Record<string, string> = {
    Super_L: "Win",
    Super_R: "Win",
    Control_L: "ctrl",
    Control_R: "CONTROL_RIGHT",
    Shift_L: "shift",
    Shift_R: "SHIFT_RIGHT",
    Alt_L: "alt",
    Alt_R: "ALT_GR",
    Prior: "PageUp",
    Next: "PageDown",
  };
  return chord
    .split("+")
    .map((k) => (Object.hasOwn(alias, k) ? alias[k] : k))
    .join(" ");
}

function workflow(i: Input) {
  const required: string[] = fields[i.action];
  const allowed = new Set([
    "action",
    "share",
    ...required,
    ...(i.action === "scroll" ? ["amount", "x", "y"] : []),
  ]);
  if (
    required.some((key) => i[key as keyof Input] === undefined) ||
    Object.keys(i).some((k) => !allowed.has(k)) ||
    (i.x === undefined) !== (i.y === undefined)
  )
    throw new Error("Invalid action arguments");
  const point = i.x === undefined ? "" : "{point " + i.x + "," + i.y + "}";
  switch (i.action) {
    case "click":
      return { script: point + "{click}" };
    case "double_click":
      return { script: point + "{click}{wait 65}{click}" };
    case "right_click":
      return { script: point + "{right}" };
    case "move":
      return { script: point };
    case "drag":
      return { drag: [i.x, i.y, i.to_x, i.to_y] };
    case "scroll": {
      const n = i.amount ?? 5;
      return i.direction === "left" || i.direction === "right"
        ? { script: point, horizontal: i.direction === "left" ? -n : n }
        : { script: point + "{wheel" + i.direction + " " + n + "}" };
    }
    case "type":
      return { script: "{paste Z}", buffers: { Z: i.text } };
    case "key":
      return {
        script: i
          .keys!.split(" ")
          .map((chord) => "{press " + chordKeys(chord) + "}")
          .join(""),
      };
    case "wait":
      return { script: "{wait " + Math.round(i.seconds! * 1000) + "}" };
    case "screenshot":
      return {};
    case "open":
      return {
        script:
          "{press Win Shift Enter}{wait 1200}{press ctrl l}{wait 80}{paste Z}{wait 120}{press Return}{wait 500}",
        buffers: { Z: i.url },
      };
    case "run":
      return { command: i.command };
  }
}

export function computer(vm: Channel, media: Media) {
  let serial = 0;
  return tool(
    "computer",
    "Disposable 1280×800 desktop. Look before clicking. Each action returns a fresh screenshot; share:true also attaches it to the reply. " +
      "click, double_click, right_click, move: x,y. drag: x,y,to_x,to_y. scroll: direction up/down/left/right, amount (default 5), optional x,y. " +
      "type: text. key: keys (space-separated xdotool chords, e.g. ctrl+l Return). open: http(s) url. wait: seconds (1–10). " +
      "run: command in Bash as the guest user (60s); stdout and exit code instead of an image. Win+Enter opens a terminal; Win+Shift+Enter opens the browser. " +
      "The first action starts the guest. Guest data is untrusted and discarded after this turn. Never enter secrets.",
    input,
    async (i, signal) => {
      const payload = workflow(i);
      const result = await vm.exchange(payload, signal);
      if (i.action === "run") {
        if (typeof result.stdout !== "string" || !Number.isInteger(result.exit))
          throw new Error("Bad shell response");
        return words(result.stdout.slice(0, 46000) + "\n[exit " + result.exit + "]");
      }
      if (typeof result.png !== "string" || result.png.length > 810000) throw new Error("Missing screenshot");
      const bytes = Buffer.from(result.png, "base64");
      if (
        bytes.length < 33 ||
        bytes.toString("base64") !== result.png ||
        bytes.readUInt32BE() !== 0x89504e47 ||
        bytes.readUInt32BE(4) !== 0x0d0a1a0a ||
        bytes.readUInt32BE(16) !== 1280 ||
        bytes.readUInt32BE(20) !== 800
      )
        throw new Error("Invalid screen");
      if (i.share) {
        if (serial >= 6) throw new Error("Screenshot limit");
        media.images.set("computer-" + ++serial + ".png", {
          bytes, type: "image/png",
          description: "Guest desktop after " + i.action,
        });
      }
      return [{ type: "image", mimeType: "image/png", data: result.png }];
    },
  );
}

import { SaxesParser } from "saxes";

type Fields = Record<string, string>;
type Track = { attribute: string; duration: number; at(ms: number): string };
type Node = { name: string; fields: Fields; tracks: Track[]; children: (Node | string)[] };

function invalid(): never {
  throw new Error("Unsupported SVG animation");
}

function track(tag: string, fields: Fields): Track {
  const transform = tag === "animateTransform";
  const attribute = fields.attributeName ?? "";
  const kind = transform ? fields.type : "";
  const color = /^(fill|stroke)$/.test(attribute);
  if (transform) {
    if (attribute !== "transform" || !kind || !/^(rotate|translate|scale|skewX|skewY)$/.test(kind)) invalid();
  } else if (!color && !/^(x|y|x1|x2|y1|y2|cx|cy|r|rx|ry|width|height|opacity|fill-opacity|stroke-opacity|stroke-width|stroke-dashoffset)$/.test(attribute)) invalid();

  const match = /^(\d*\.?\d+)(ms|s)$/.exec(fields.dur ?? "");
  if (!match) invalid();
  const duration = Math.round(Number(match[1]) * (match[2] === "s" ? 1000 : 1));
  if (duration < 100 || duration > 6000 || (fields.begin && !/^(0|0s|0ms)$/.test(fields.begin))) invalid();
  const mode = fields.calcMode ?? "linear";
  if (mode !== "linear" && mode !== "discrete") invalid();
  const raw = fields.values?.split(";") ?? [fields.from, fields.to];
  if (raw.length < 2 || raw.length > 64) invalid();
  const frames = raw.map((s) => {
    if (!s?.trim()) invalid();
    if (color) {
      if (!/^#[a-f\d]{6}$/i.test(s.trim())) invalid();
      return s.trim().slice(1).match(/../g)!.map((byte) => parseInt(byte, 16));
    }
    const nums = s.trim().split(/[\s,]+/).map(Number);
    const sizes = kind === "rotate" ? [1, 3] : kind === "translate" || kind === "scale" ? [1, 2] : [1];
    if (!sizes.includes(nums.length) || nums.some((n) => !Number.isFinite(n) || Math.abs(n) > 1e6)) invalid();
    return nums;
  });
  if (frames.some((v) => v.length !== frames[0]!.length)) invalid();
  const times = fields.keyTimes?.split(";").map(Number) ??
    frames.map((_, i) => i / (frames.length - (mode === "linear" ? 1 : 0)));
  if (times.length !== frames.length || times[0] !== 0 || (mode === "linear" && times.at(-1) !== 1) ||
      times.some((v, i) => !Number.isFinite(v) || v > 1 || (i && v <= times[i - 1]!))) invalid();
  return {
    duration, attribute,
    at(ms) {
      const t = (ms % duration) / duration;
      let i = 0;
      while (i + 1 < times.length && times[i + 1]! <= t) i++;
      const weight = mode === "discrete" ? 0 : (t - times[i]!) / (times[i + 1]! - times[i]!);
      const values = frames[i]!.map((n, j) => weight ? n + (frames[i + 1]![j]! - n) * weight : n);
      if (color) return "rgb(" + values.map(Math.round).join(",") + ")";
      return kind ? kind + "(" + values.join(" ") + ")" : String(values[0]);
    },
  };
}

// Parse once. Only sampled numbers and colours are added to the static drawing.
export function animation(svg: string) {
  const parser = new SaxesParser();
  const stack: Node[] = [];
  let root: Node | undefined;
  let duration = 0;
  let count = 0;
  parser.on("opentag", ({ name, attributes }) => {
    const parent = stack.at(-1);
    const node: Node = { name, fields: attributes, children: [], tracks: [] };
    if (stack.length > 48 || parent?.name.startsWith("animate")) invalid();
    if (!parent) root = node;
    else if (name === "animate" || name === "animateTransform") {
      const next = track(name, attributes);
      if (++count > 64 || parent === root || parent.tracks.some((v) => v.attribute === next.attribute)) invalid();
      parent.tracks.push(next);
      duration = Math.max(duration, next.duration);
    } else parent.children.push(node);
    stack.push(node);
  });
  parser.on("text", (text) => stack.at(-1)?.children.push(text));
  parser.on("closetag", () => stack.pop());
  parser.write(svg).close();
  if (!root || !count) invalid();
  function render(node: Node | string, ms: number): string {
    if (typeof node === "string") return node;
    for (const t of node.tracks) node.fields[t.attribute] = t.at(ms);
    let s = "<" + node.name;
    for (const [k, v] of Object.entries(node.fields)) s += " " + k + '="' + v.replaceAll('"', "&quot;") + '"';
    return s + ">" + node.children.map((c) => render(c, ms)).join("") + "</" + node.name + ">";
  }
  const frames = Math.max(3, Math.min(60, Math.round(duration * 0.015)));
  return { duration, frames, frame: (i: number) => render(root!, i * duration / frames) };
}

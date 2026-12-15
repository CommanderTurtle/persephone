import { Resvg } from "@resvg/resvg-js";

const svg = await Bun.stdin.text();
if (
  !/^<svg\s/.test(svg) ||
  !svg.trimEnd().endsWith("</svg>") ||
  /[&!@\\?]|href|url\s*\(|\b(?:style|filter|mask|clip-path|marker|pattern|font-face)\s*=/i.test(svg)
)
  process.exit(1);
const tags = [...svg.matchAll(/<\s*\/?\s*([^\s/>]+)/g)];
if (
  tags.length > 1500 ||
  tags.some(
    (m) => !/^(svg|g|path|text|tspan|rect|line|circle|polygon|polyline|ellipse|title|desc)$/.test(m[1]!),
  )
)
  process.exit(1);
const [head, ...body] = svg.split(">");
const box = head
  ?.match(/\bviewBox\s*=\s*["']([^'"]+)["']/)?.[1]
  ?.trim()
  .split(/[\s,]+/)
  .map(Number);
if (!box || box.length !== 4 || !box.every(Number.isFinite) || box[2]! <= 0 || box[3]! <= 0) process.exit(1);
const ratio = box[2]! / box[3]!;
if (ratio < 0.125 || ratio > 8) process.exit(1);
const size = Math.min(1, 1024 / Math.max(box[2]!, box[3]!));
const root =
  '<svg xmlns="http://www.w3.org/2000/svg" width="' +
  Math.ceil(size * box[2]!) +
  '" height="' +
  Math.ceil(size * box[3]!) +
  '" viewBox="' +
  box.join(" ") +
  '">';
const image = new Resvg(root + body.join(">")).render().asPng();
if (image.byteLength > 600000) process.exit(1);
await Bun.write(Bun.stdout, image);

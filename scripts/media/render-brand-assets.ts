import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext } from "@playwright/test";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Text chunks that would leak a capture date or author into a shipped raster. */
const FORBIDDEN_PNG_CHUNKS: Readonly<Record<string, true>> = {
  eXIf: true,
  tEXt: true,
  zTXt: true,
  iTXt: true,
  tIME: true,
};

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

function parsePng(bytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly chunks: readonly string[];
} {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assertCondition(
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    "invalid PNG signature",
  );
  let offset = 8;
  let width: number | undefined;
  let height: number | undefined;
  let bitDepth: number | undefined;
  let colorType: number | undefined;
  const chunks: string[] = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const nextOffset = offset + 12 + length;
    assertCondition(nextOffset <= buffer.length, `truncated PNG ${type} chunk`);
    chunks.push(type);
    if (type === "IHDR") {
      assertCondition(length === 13, "invalid PNG IHDR length");
      width = buffer.readUInt32BE(offset + 8);
      height = buffer.readUInt32BE(offset + 12);
      bitDepth = buffer[offset + 16];
      colorType = buffer[offset + 17];
    }
    offset = nextOffset;
    if (type === "IEND") break;
  }
  assertCondition(width !== undefined && height !== undefined, "PNG is missing IHDR");
  assertCondition(bitDepth !== undefined && colorType !== undefined, "PNG IHDR is incomplete");
  assertCondition(chunks.at(-1) === "IEND", "PNG is missing IEND");
  return { width, height, bitDepth, colorType, chunks };
}

/** Source and output digests prove each committed PNG matches the artwork that rendered it. */
export const ARTWORK_MANIFEST = "assets/artwork.json";

export interface ArtworkManifest {
  readonly generatedBy: string;
  readonly artwork: Readonly<Record<string, {
    readonly source: string;
    readonly sourceSha256: string;
    readonly outputSha256: string;
    readonly width: number;
    readonly height: number;
    /** Other committed files the render reads, so a change to one of them invalidates the output too. */
    readonly inputs?: Readonly<Record<string, string>>;
  }>>;
}

type ArtworkRecord = ArtworkManifest["artwork"][string];

/**
 * Exported artwork renders from its committed HTML source with the PWA's own vendored text faces;
 * `fonts` names each family the page must have loaded and the file it comes from. See the asset
 * inventory in docs/BRANDING.md.
 */
const GEIST = "apps/web/src/fonts/geist/geist-latin.woff2";
const GEIST_MONO = "apps/web/src/fonts/geist/geist-mono-latin.woff2";
const ARTWORK: readonly {
  source: string; output: string; width: number; height: number; scale: number; fonts: Readonly<Record<string, string>>;
}[] = [
  { source: "assets/banner.html", output: "assets/banner.png", width: 1280, height: 320, scale: 2, fonts: { Geist: GEIST } },
  { source: "assets/og.html", output: "assets/og.png", width: 1280, height: 640, scale: 1, fonts: { Geist: GEIST, "Geist Mono": GEIST_MONO } },
];

/**
 * Use the original portrait for small rasters, not the favicon's traced paths.
 * A 56% square fits completely inside the maskable icon's 80% safe circle.
 */
const portrait = "apps/web/src/persephone-icon.png";
const backing = "radial-gradient(#bd6750, #5a0812 58%, #1d0308)";
const ICONS: readonly { source: string; output: string; size: number; fill?: string; inset?: number; mask?: boolean }[] = [
  { source: portrait, output: "apps/web/src/icon-192.png", size: 192 },
  { source: portrait, output: "apps/web/src/icon-512.png", size: 512 },
  { source: portrait, output: "apps/web/src/icon-maskable-512.png", size: 512, fill: backing, inset: 22 },
  { source: portrait, output: "apps/web/src/apple-touch-icon-180.png", size: 180, fill: backing, inset: 8 },
  { source: portrait, output: "apps/web/src/badge-96.png", size: 96, mask: true },
];

/**
 * Every render loads from one virtual origin whose paths are repository files. Nothing else is
 * reachable, so a render makes no network request and same-origin font loading needs no flag.
 */
const ORIGIN = "https://brand.invalid";
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

async function serveRepository(context: BrowserContext, refused: string[]): Promise<void> {
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    const path = normalize(decodeURIComponent(url.pathname.slice(1))).replaceAll("\\", "/");
    const contentType = CONTENT_TYPES[extname(path)];
    if (
      url.origin !== ORIGIN || route.request().method() !== "GET" || contentType === undefined ||
      !/^(?:assets|apps\/web\/src)\//u.test(path)
    ) {
      refused.push(`${url.origin}${url.pathname}`);
      await route.abort();
      return;
    }
    await route.fulfill({ contentType, body: await readFile(join(REPOSITORY_ROOT, path)) });
  });
}

async function recordOutput(source: string, output: string, width: number, height: number): Promise<ArtworkRecord> {
  const info = parsePng(await readFile(join(REPOSITORY_ROOT, output)));
  assertCondition(
    info.width === width && info.height === height,
    `${output}: rendered ${info.width}x${info.height}, expected ${width}x${height}`,
  );
  for (const chunk of info.chunks) {
    assertCondition(FORBIDDEN_PNG_CHUNKS[chunk] !== true, `${output}: contains forbidden PNG ${chunk} metadata`);
  }
  console.log(`media:brand: ${output} ${info.width}x${info.height}`);
  return {
    source,
    sourceSha256: await sha256File(join(REPOSITORY_ROOT, source)),
    outputSha256: await sha256File(join(REPOSITORY_ROOT, output)),
    width: info.width,
    height: info.height,
  };
}

async function renderArtwork(browser: Browser, artwork: (typeof ARTWORK)[number]): Promise<ArtworkRecord> {
  const context = await browser.newContext({
    viewport: { width: artwork.width, height: artwork.height },
    deviceScaleFactor: artwork.scale,
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  const refused: string[] = [];
  try {
    await serveRepository(context, refused);
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/${artwork.source}`, { waitUntil: "load" });
    const families = Object.keys(artwork.fonts);
    const loadedFamilies = await page.evaluate(async names => {
      await document.fonts.ready;
      const faces = [...document.fonts];
      return names.filter(family =>
        faces.some(face => face.family.replaceAll('"', "") === family && face.status === "loaded"),
      );
    }, families);
    const missing = families.filter(family => !loadedFamilies.includes(family));
    assertCondition(missing.length === 0, `${artwork.source}: display faces did not load (${missing.join(", ")})`);
    assertCondition(refused.length === 0, `${artwork.source}: refused request to ${[...new Set(refused)].join(", ")}`);

    await page.screenshot({
      path: join(REPOSITORY_ROOT, artwork.output),
      fullPage: false,
      animations: "disabled",
      scale: "device",
    });
    const inputs: Record<string, string> = {};
    for (const input of Object.values(artwork.fonts)) inputs[input] = await sha256File(join(REPOSITORY_ROOT, input));
    return {
      ...await recordOutput(artwork.source, artwork.output, artwork.width * artwork.scale, artwork.height * artwork.scale),
      inputs,
    };
  } finally {
    await context.close();
  }
}

async function renderIcon(browser: Browser, icon: (typeof ICONS)[number]): Promise<ArtworkRecord> {
  const context = await browser.newContext({
    viewport: { width: icon.size, height: icon.size },
    deviceScaleFactor: 1,
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  const refused: string[] = [];
  try {
    await serveRepository(context, refused);
    const page = await context.newPage();
    await page.route(`${ORIGIN}/icon`, route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><body style="margin:0;padding:${icon.inset ?? 0}%;background:${icon.fill ?? "transparent"}">
        <img src="/${icon.source}" style="display:block;width:100%;aspect-ratio:1;object-fit:contain;filter:${icon.mask ? "brightness(0) invert(1)" : "none"}">`,
    }));
    await page.goto(`${ORIGIN}/icon`, { waitUntil: "load" });
    await page.locator("img").evaluate(image => (image as HTMLImageElement).decode());
    assertCondition(refused.length === 0, `${icon.source}: refused request to ${[...new Set(refused)].join(", ")}`);
    await page.screenshot({
      path: join(REPOSITORY_ROOT, icon.output),
      fullPage: false,
      omitBackground: icon.fill === undefined,
      animations: "disabled",
      scale: "device",
    });
    return await recordOutput(icon.source, icon.output, icon.size, icon.size);
  } finally {
    await context.close();
  }
}

async function main(): Promise<void> {
  const browser = await chromium.launch({ headless: true });
  const rendered: Record<string, ArtworkRecord> = {};
  try {
    for (const artwork of ARTWORK) rendered[artwork.output] = await renderArtwork(browser, artwork);
    for (const icon of ICONS) rendered[icon.output] = await renderIcon(browser, icon);
  } finally {
    await browser.close();
  }
  const manifest: ArtworkManifest = { generatedBy: "bun run media:brand", artwork: rendered };
  await writeFile(join(REPOSITORY_ROOT, ARTWORK_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
}

if (import.meta.main) await main();

import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { copyFile, open, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { privateDir } from "../../persephone/src/state.ts";
import { Notice, type Ticket } from "../shared/queue.ts";
import { load, patched, type Settings, type Workflow } from "./config.ts";
import { type Prompt } from "./graph.ts";

export function imageType(data: Buffer) {
  if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (data.subarray(0, 3).toString("hex") === "ffd8ff") return "jpg";
  if (data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP") return "webp";
  throw new Notice("Use a PNG, JPEG or WebP image.");
}
export function shelfFile(root: string, key: string) {
  if (!/^(input|output)\/[a-f0-9]{16}\.(png|jpg|webp)$/.test(key)) throw new Notice("Invalid image tag.");
  const path = join(root, key);
  const s = lstatSync(path);
  if (!s.isFile() || s.nlink !== 1 || realpathSync(path) !== path) throw new Notice("Image not available.");
  return path;
}
// A published wish is addressable by its request id. The untouched source file
// is stored under the same id with its own extension, and `lookup` prefers it, so a
// workflow that takes an image is handed the original rather than the delivery copy.
export function lookup(root: string, id: string) {
  if (/^[a-f0-9]{16}$/.test(id))
    for (const ext of ["png", "jpg", "webp"]) {
      const key = "output/" + id + "." + ext;
      if (lstatSync(join(root, key), { throwIfNoEntry: false })) {
        shelfFile(root, key);
        return key;
      }
    }
  throw new Notice("No such output tag.");
}
// A catch directory belongs to the operator's graph, and its own steps may move or clean
// files between runs. A file that has already left is therefore not a failed wish, but a
// permission problem on one that is still there is, so only that one error is set aside.
async function release(path: string) {
  try {
    await unlink(path);
  } catch (reason) {
    if ((reason as { code?: string }).code !== "ENOENT") throw reason;
  }
}
export function discardUpload(root: string, key?: string) {
  if (!key?.startsWith("input/")) return;
  try {
    unlinkSync(shelfFile(root, key));
  } catch {
    console.error("Could not remove a private wish upload. Inspect the input shelf.");
  }
}
export async function shelve(root: string, area: "input" | "output", id: string, data: Buffer) {
  if (!/^[a-f0-9]{16}$/.test(id)) throw new Error("Invalid request ID");
  const key = area + "/" + id + "." + imageType(data);
  await writeFile(join(root, key), data, { flag: "wx", mode: 0o600 });
  return key;
}
export function initShelf(root: string) {
  for (const name of ["input", "output", "runs"]) privateDir(join(root, name));
}

// An @tag or an upload has to be inside the input directory ComfyUI resolves
// names against, so the shelf copy is handed over under the request's own name
// and removed as soon as the run ends. The shelf stays the only long copy.
export async function stage(c: Settings, root: string, key: string, id: string) {
  const directory = join(c.comfy_dir, c.input_dir);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const staged = join(directory, id + extname(key));
  await copyFile(shelfFile(root, key), staged);
  return { value: basename(c.input_dir) + "/" + basename(staged), staged };
}
export function unstage(staged: string) {
  try {
    unlinkSync(staged);
  } catch {
    console.error("Could not remove the staged wish image: " + staged);
  }
}

// `/object_info` of the server about to run the graph is asked one question: has this ComfyUI
// finished importing its custom nodes. No value read here is ever copied into a graph — the
// operator's exported file decided every value in it.
export async function objectInfo(url: string, signal: AbortSignal) {
  const response = await fetch(url + "/object_info", { signal });
  if (!response.ok || !response.body) throw new Error("ComfyUI refused /object_info");
  const defs = (await response.json()) as Record<string, { input?: { required?: object; optional?: object } }>;
  return {
    accepted: Object.fromEntries(
      Object.entries(defs).map(([name, def]) => [name, Object.keys({ ...(def.input?.required ?? {}), ...(def.input?.optional ?? {}) })]),
    ),
  };
}

// A graph naming a class the server has never heard of is accepted, then answered with every
// output ignored and nothing executed — ComfyUI reports that on its own console, not in the
// history record the wish polls, so the wish would wait out its deadline over an empty catch
// directory. Name the classes before anything is posted.
export function runnable(graph: Prompt, info: Awaited<ReturnType<typeof objectInfo>>) {
  const absent = [...new Set(Object.values(graph).map((node) => node.class_type))].filter((name) => !(name in info.accepted));
  if (absent.length)
    throw new Error(
      "ComfyUI cannot run this graph: it has not loaded " + absent.sort().join(", ") + " — its custom nodes are still starting.",
    );
}

async function json(url: string, signal: AbortSignal, init?: RequestInit) {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = await response.text();
  if (!response.ok) throw new Error("ComfyUI " + response.status + ": " + body.slice(0, 400));
  return body ? (JSON.parse(body) as Record<string, unknown>) : {};
}

export async function submit(url: string, prompt: Prompt, signal: AbortSignal) {
  const posted = await json(url + "/prompt", signal, { method: "POST", body: JSON.stringify({ prompt }) });
  const id = posted.prompt_id;
  if (typeof id !== "string" || !id) throw new Error("ComfyUI accepted no graph");
  return id;
}

// A finished prompt is a history record. Anything but success in it is worth
// reporting, since the render is over by the time it can be read.
export async function completed(url: string, id: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const entry = (await json(url + "/history/" + id, signal).catch(() => undefined))?.[id] as
      | { status?: { status_str?: string }; outputs?: Record<string, unknown> }
      | undefined;
    if (entry) {
      if (entry.status?.status_str && entry.status.status_str !== "success")
        throw new Error("ComfyUI reported " + entry.status.status_str);
      // ComfyUI answers a graph whose outputs it considered invalid with a success record and nothing
      // executed: it reports the invalid nodes on its own console, drops those outputs, and calls the
      // remainder done. Without this check the wish would wait out its deadline over an empty catch
      // directory and blame the service panes.
      if (entry.status?.status_str === "success" && !Object.keys(entry.outputs ?? {}).length)
        throw new Error("ComfyUI finished the prompt and executed nothing — its log names the outputs it ignored.");
      return;
    }
    await sleep(400, undefined, { signal });
  }
}

const listed = (dir: string) =>
  new Set(readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name));
const stamp = (path: string) => {
  const s = lstatSync(path);
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");
};

// The workflow's own last node (ComfyUI's shell step) exports one delivery copy
// into the catch directory under a name nothing else dictates. Watching for what
// appeared since submission needs no naming convention; the file is only taken
// once its metadata stops moving, and the directory is emptied again after
// delivery. More than one file means the workflow was changed under us.
// Two names that differ only by extension are the same wish: the file that gets posted and
// the untouched image the graph cloned beside it.
const sameName = (a: string, b: string) => basename(a, extname(a)) === basename(b, extname(b));

async function appeared(
  dir: string,
  before: Set<string>,
  limit: number,
  signal: AbortSignal,
  posted?: string,
  cloneHere = false,
) {
  let previous: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    // With a webp clone written beside the delivery file, one wish puts two names in this
    // directory and only the posted extension is the delivery copy; the untouched sibling is
    // collected by name after the post. Anything else that turns up here belongs to somebody
    // else's run, so it still fails loudly instead of lingering in a directory this run
    // promised to leave empty.
    const fresh = [...listed(dir)].filter((name) => !before.has(name));
    const mine = fresh.filter((name) => posted === undefined || name.endsWith("." + posted));
    const foreign = fresh.filter((name) => !mine.includes(name));
    if (mine.length > 1) throw new Error("More than one file appeared in " + dir);
    if (!cloneHere && foreign.length) throw new Error("Unexpected file appeared in " + dir);
    if (mine.length && foreign.some((name) => !sameName(mine[0]!, name)))
      throw new Error("Unexpected file appeared in " + dir);
    if (mine.length === 1) {
      const path = join(dir, mine[0]!);
      const s = lstatSync(path, { throwIfNoEntry: false });
      if (s?.isFile()) {
        if (s.nlink !== 1) throw new Error("Unexpected file in " + dir);
        if (s.size > limit) throw new Error("Rendered file exceeds max_image_mb");
        const now = stamp(path);
        if (s.size && previous === now) return path;
        previous = now;
      }
    }
    await sleep(400, undefined, { signal });
  }
}

// The catch directory must exist, so a typo in the YAML fails at confirmation
// (and in doctor) rather than after a full generation.
export function outputOf(c: Settings, route: Workflow) {
  const directory = resolve(c.comfy_dir, route.output);
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
    throw new Error("Output directory is missing: " + directory);
  // Files already there belong to earlier runs, and only what appears after
  // submission is ever claimed, so they cost nothing but a directory listing.
  return directory;
}

// One wish end to end: patch the operator's saved graph, hand ComfyUI the
// expanded prompt, wait for the finished file, keep shelf copies, deliver,
// then empty the catch directory again.
export async function render(
  c: Settings,
  root: string,
  route: Workflow,
  t: Ticket,
  signal: AbortSignal,
  send: (data: Buffer, name: string) => Promise<void>,
) {
  const directory = outputOf(c, route);
  const staged = t.body.input ? await stage(c, root, t.body.input, t.id) : undefined;
  const doc = patched(c, route, t.body, t.id, staged?.value);
  const file = join(root, "runs", t.id + ".json");
  signal.throwIfAborted();
  await writeFile(file, JSON.stringify(doc), { flag: "wx", mode: 0o600 });
  try {
    // The file ComfyUI exported, with the wish's answers swapped into the places the operator
    // pointed at, and nothing else: no node added, no value inferred from the server.
    runnable(doc, await objectInfo(c.comfy_url, signal));
    const before = listed(directory);
    const id = await submit(c.comfy_url, doc, signal);
    await completed(c.comfy_url, id, signal);
    const found = await appeared(
      directory,
      before,
      c.max_image_mb * 1024 * 1024,
      signal,
      c.webp_plugin ? "webp" : undefined,
      c.webp_plugin && !route.pair,
    );
    signal.throwIfAborted();
    // A retry of an accepted wish re-runs under its own id, so copies kept but never
    // delivered by the failed attempt make way for this run's. Only the output directory is
    // swept, and only by request id: the shelf's own wishes.sqlite sits at the root, and a
    // wider sweep would delete the history along with the images.
    for (const name of readdirSync(join(root, "output")))
      if (name.startsWith(t.id + ".")) await unlink(join(root, "output", name));
    const data = await readFile(found);
    const key = await shelve(root, "output", t.id, data);
    const clone = c.webp_plugin ? await companion(c, route, route.pair, root, found, t.id, key) : undefined;
    signal.throwIfAborted();
    await send(data, basename(key));
    // Both catch directories are transient: the shelf keeps the copies, so each directory
    // the graph exports into is left as the previous run found it. Nothing else in either
    // one is touched. Only a posted wish is cleared this way — a failed or cancelled run
    // leaves its own files where the graph wrote them, and nothing is ever claimed from a
    // file that was already there.
    await release(found);
    if (clone) await release(clone.path);
    // Recorded only for a wish that was actually posted.
    record(root, {
      at: Date.now(),
      id: t.id,
      route: t.body.route ?? "",
      delivery: key,
      source: clone?.key ?? null,
      // The name the graph exported under, kept so the file beside it can be found again.
      exported: basename(found, extname(found)),
      output: route.output,
      pair: route.pair ?? null,
    });
  } finally {
    await unlink(file);
    if (staged) unstage(staged.staged);
  }
}

// With `webp_plugin` on, the graph clones the delivery file into an untouched image of the
// same name. That clone is what a workflow taking an image should be handed, so it joins the
// shelf under the same request id, and its path comes back so the directory holding it is
// emptied once the wish has been posted. `pair` names that directory only when the graph
// writes it elsewhere; without it the clone sits beside the delivery file, which is what a
// single-directory graph export produces, so a first-time operator needs one directory and
// one line of YAML. The delivery file itself is skipped when matching by name.
async function companion(
  c: Settings,
  route: Workflow,
  pair: string | undefined,
  root: string,
  found: string,
  id: string,
  key: string,
): Promise<{ path: string; key: string }> {
  const stem = basename(found, extname(found));
  const directory = resolve(c.comfy_dir, pair ?? route.output);
  const source = readdirSync(directory, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== basename(found) && basename(e.name, extname(e.name)) === stem)
    .map((e) => join(directory, e.name));
  if (source.length !== 1) throw new Error("Expected one source copy beside " + found);
  const data = await readFile(source[0]!);
  const copy = "output/" + id + "." + imageType(data);
  if (copy !== key) await writeFile(join(root, copy), data, { flag: "wx", mode: 0o600 });
  return { path: source[0]!, key: copy };
}

// Every wish that was actually posted gets a row of the shelf's own database: the request id,
// the name the graph exported under, and where each copy went. The shelf's files stay what an
// `@tag` resolves against; this is the history that keeps a wish addressable by name after its
// files are pruned, and it lives inside the shelf so the shelf is the entire setup.
export type Wish = {
  id: string;
  at: number;
  route: string;
  delivery: string;
  source: string | null;
  exported: string;
  output: string;
  pair: string | null;
};

function openWishes(root: string) {
  const db = new Database(join(root, "wishes.sqlite"), { create: true });
  db.run("PRAGMA locking_mode = EXCLUSIVE");
  db.run("PRAGMA journal_mode = WAL");
  db.run(`CREATE TABLE IF NOT EXISTS wishes (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, route TEXT NOT NULL, delivery TEXT NOT NULL,
    source TEXT, exported TEXT NOT NULL, output TEXT NOT NULL, pair TEXT
  )`);
  return db;
}

// A wish is re-run under its own id after a failure, so a retry replaces its row rather
// than leaving a superseded one behind.
function record(root: string, line: Wish) {
  const db = openWishes(root);
  try {
    db.run("INSERT OR REPLACE INTO wishes VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      line.id,
      line.at,
      line.route,
      line.delivery,
      line.source,
      line.exported,
      line.output,
      line.pair,
    ]);
  } catch (reason) {
    // The wish has already been delivered and its catch directories are already empty:
    // losing a history row is worth reporting, not worth failing the wish over.
    console.error("wish history write failed:", reason instanceof Error ? reason.message : reason);
  } finally {
    db.close();
  }
}

export function readWishes(root: string): Wish[] {
  if (!lstatSync(join(root, "wishes.sqlite"), { throwIfNoEntry: false })) return [];
  const db = openWishes(root);
  try {
    return db
      .query("SELECT id, at, route, delivery, source, exported, output, pair FROM wishes ORDER BY at, id")
      .all() as Wish[];
  } finally {
    db.close();
  }
}


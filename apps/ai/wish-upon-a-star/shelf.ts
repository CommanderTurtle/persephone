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

const stamp = (path: string) => {
  const s = lstatSync(path);
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");
};
// What a directory holds at one instant, each name with its own metadata. A graph's step may be moving
// its own files between runs, so anything that cannot be measured in this instant is simply not
// recorded: the next look sees it properly, and this one never claims a file it did not finish reading.
const listed = (dir: string) => {
  const seen = new Map<string, string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(dir, entry.name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) seen.set(entry.name, stamp(path));
  }
  return seen;
};

// The workflow's own last node (ComfyUI's shell step) exports one delivery copy
// into the catch directory under a name nothing else dictates. Watching for what
// changed since submission needs no naming convention, and it is all this does: the
// graph's own files stay exactly where the graph wrote them, a file is only claimed
// once its metadata stops moving, and a file an earlier run left behind untouched is
// never this run's, whatever it is called. More than one fresh file means the
// workflow was changed under us.
// Two names that differ only by extension are the same wish: the file that gets posted and
// the untouched image the graph cloned beside it.
const sameName = (a: string, b: string) => basename(a, extname(a)) === basename(b, extname(b));

// How long the watch keeps looking after ComfyUI has already answered that the prompt finished. The
// delivery copy is written inside the prompt, but for an upscale it is the graph's own shell step
// that writes it — a ~100 MB move followed by a ~5 MB cwebp output on an external drive, against a
// ~300 KB generation — so the window is sized for that write. A file landing after it stays on disk
// unclaimed and the wish fails by name, with this number in the reason; raising the window is this
// one line.
const settle_ms = 15_000;

// `pair` is the directory the graph's untouched copy is staged in when that is somewhere other than
// the watched one. The step that exports a wish writes the clone first and the posted copy last, so
// a clone that has appeared is proof the export step ran partway: the posted file is still owed, and
// the wish waits for it to the service deadline rather than being failed by the settle window.
async function appeared(
  dir: string,
  before: Map<string, string>,
  limit: number,
  signal: AbortSignal,
  posted?: string,
  cloneHere = false,
  pair?: { dir: string; before: Map<string, string> },
) {
  let previous: string | undefined;
  // This is only ever reached once ComfyUI has answered that the prompt is finished, so a catch
  // directory still empty past the settle window is not a slow graph: it is a graph whose own export
  // step died quietly while ComfyUI called the run a success. Holding the GPU to `deadline_seconds`
  // to learn the difference is what leaves a room with a wish that looks slow instead of failed. A
  // file that has appeared still waits out its flush, whatever this window says.
  const settled = Date.now() + settle_ms;
  let landed = false;
  let cloning = false;
  while (!signal.aborted) {
    // With a webp clone written beside the delivery file, one wish puts two names in this
    // directory and only the posted extension is the delivery copy; the untouched sibling is
    // collected by name after the post. Anything else that turns up here belongs to somebody
    // else's run, so it still fails loudly instead of lingering in a directory this run
    // keeps its hands off. "New since submission" is the file's own metadata, not merely its
    // name: a graph that writes the same name every run still shows up as new work, while a
    // file that has sat there untouched since an earlier run never does.
    const fresh = [...listed(dir)].filter((seen) => before.get(seen[0]) !== seen[1]).map((seen) => seen[0]);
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
        landed = true;
        const now = stamp(path);
        if (s.size && previous === now) return path;
        previous = now;
      }
    }
    // A clone beside the delivery copy, or a new name in the pair directory, says the export step
    // started; only a wish where nothing at all has appeared is answered by the settle window.
    if (foreign.length) cloning = true;
    if (pair && [...listed(pair.dir)].some(([n, s]) => pair.before.get(n) !== s)) cloning = true;
    if (!landed && !cloning && Date.now() > settled) break;
    await sleep(400, undefined, { signal }).catch(() => {});
  }
  // The wait ended with nothing new in the directory. An AbortError blames the wish for the
  // operator's own graph having exported nothing, which is how a wish comes to look like it
  // succeeded while the room never saw a picture.
  throw new Error(
    "Nothing new was exported into " +
      dir +
      (cloning && pair
        ? " within " +
            settle_ms / 1000 +
            "s of ComfyUI finishing the prompt, and its untouched copy did reach " +
            pair.dir +
            " — the export step got that far and stopped there; its log names what failed"
        : " within " +
            settle_ms / 1000 +
            "s of ComfyUI finishing the prompt — the graph's own step wrote no delivery copy; its log names the step that failed"),
  );
}

// The watch directories must exist, so a typo in the YAML fails at confirmation (and in doctor)
// rather than after a full generation. Both are the file's, not the graph's: one shelf of wishes
// is watched in one place whatever produced it.
export function outputOf(c: Settings) {
  const directory = resolve(c.comfy_dir, c.output);
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
    throw new Error("Output directory is missing: " + directory);
  if (c.webp_plugin && c.pair) {
    const paired = resolve(c.comfy_dir, c.pair);
    if (!lstatSync(paired, { throwIfNoEntry: false })?.isDirectory())
      throw new Error("Pair directory is missing: " + paired);
  }
  // Files already there belong to earlier runs, and only what appears after
  // submission is ever claimed, so they cost nothing but a directory listing.
  return directory;
}

// One wish end to end: patch the operator's saved graph, hand ComfyUI the
// expanded prompt, wait for the finished file, keep shelf copies, deliver.
// Nothing in ComfyUI's tree is emptied afterwards: the graph's own step wrote
// those files, and only what this app staged or wrote itself is taken back.
export async function render(
  c: Settings,
  root: string,
  route: Workflow,
  t: Ticket,
  signal: AbortSignal,
  send: (data: Buffer, name: string) => Promise<void>,
) {
  const directory = outputOf(c);
  const staged = t.body.input ? await stage(c, root, t.body.input, t.id) : undefined;
  const doc = patched(c, route, t.body, t.id, staged?.value);
  const file = join(root, "runs", t.id + ".json");
  signal.throwIfAborted();
  await writeFile(file, JSON.stringify(doc), { flag: "wx", mode: 0o600 });
  // The attempt itself, written before anything is spent on it: a wish that rendered nothing is
  // the part of the history an operator actually needs, and the wording plus every answer that
  // went with it is what makes a shelf of pictures mean something afterwards.
  const attempt = {
    id: t.id,
    at: Date.now(),
    route: t.body.route ?? "",
    usr: t.user,
    prompt: t.body.prompt,
    choices: JSON.stringify(t.body.options ?? {}),
    output: c.output,
    pair: c.pair ?? null,
  };
  record(root, { ...attempt, delivery: "", source: null, exported: "", status: "rendering", error: null });
  try {
    // The file ComfyUI exported, with the wish's answers swapped into the places the operator
    // pointed at, and nothing else: no node added, no value inferred from the server.
    runnable(doc, await objectInfo(c.comfy_url, signal));
    const before = listed(directory);
    // The untouched copy is matched by name, so the directory holding it is watched the same way:
    // the graph's step reuses names and nothing here prunes them, so a file an earlier run left under
    // the name this run is about to write must not be taken for this run's original. One listing
    // covers both directories when the clone is written beside the delivery copy.
    const paired = c.webp_plugin && c.pair ? resolve(c.comfy_dir, c.pair) : undefined;
    const beforePair = paired ? listed(paired) : before;
    const id = await submit(c.comfy_url, doc, signal);
    await completed(c.comfy_url, id, signal);
    // The delivery copy is simply the fresh file that landed in the watched directory: the untouched
    // clone is found by name in `pair`, so no extension has to be believed at all. Only the one
    // directory case — `webp_plugin` on, no `pair`, where the graph writes both names side by side —
    // needs the posted extension to tell the two apart.
    const shared = c.webp_plugin && !c.pair;
    const found = await appeared(
      directory,
      before,
      c.max_image_mb * 1024 * 1024,
      signal,
      shared ? "webp" : undefined,
      shared,
      paired && !shared ? { dir: paired, before: beforePair } : undefined,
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
    const clone = c.webp_plugin ? await companion(c, root, found, t.id, key, beforePair) : undefined;
    signal.throwIfAborted();
    await send(data, basename(key));
    // Nothing here moves, renames or removes anything inside ComfyUI's tree: the graph's step
    // wrote those files and they stay where it wrote them. The shelf holds the copies, which is
    // the only place this app curates, and the one file it staged into ComfyUI's input directory
    // is the one file it takes back.
    // Recorded again now that it is real: the posted copy, the untouched one and the name the
    // graph exported under.
    record(root, {
      ...attempt,
      delivery: key,
      source: clone?.key ?? null,
      // The name the graph exported under, kept so the file beside it can be found again.
      exported: basename(found, extname(found)),
      status: "sent",
      error: null,
    });
  } catch (reason) {
    // The row stays behind with the reason, so the failure outlives the ephemeral notice the
    // wisher dismissed and the queue row that is emptied when a wish ends. A ledger write is never
    // worth failing a wish over, and this one must not turn into a second failure.
    const why = reason instanceof Error ? reason.message : String(reason);
    record(root, { ...attempt, delivery: "", source: null, exported: "", status: "failed", error: why.slice(0, 400) });
    throw reason;
  } finally {
    await unlink(file);
    if (staged) unstage(staged.staged);
  }
}

// With `webp_plugin` on, the graph clones the delivery file into an untouched image of the
// same name. That clone is what a workflow taking an image should be handed, so it joins the
// shelf under the same request id. `pair` names the directory it sits in only when the graph
// writes it elsewhere; without it the clone sits beside the delivery file, which is what a
// single-directory graph export produces, so a first-time operator needs one directory and one
// line of YAML. The delivery file itself is skipped when matching by name.
async function companion(
  c: Settings,
  root: string,
  found: string,
  id: string,
  key: string,
  before: Map<string, string>,
): Promise<{ path: string; key: string }> {
  const stem = basename(found, extname(found));
  const directory = resolve(c.comfy_dir, c.pair ?? c.output);
  const source = readdirSync(directory, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== basename(found) && basename(e.name, extname(e.name)) === stem)
    .map((e) => join(directory, e.name))
    // Only what this run wrote. Matching on the name alone would hand an upscale an earlier run's
    // file the moment the graph repeated a name, which is exactly the mistake that looks like the
    // graph having produced nothing.
    .filter((path) => before.get(basename(path)) !== stamp(path));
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
  // Who wished, so a room's history reads as a room's history.
  usr: string;
  // The wording that was rendered, and every answer that went with it, kept as the labels that
  // were pressed — the same form the questions store them in.
  prompt: string;
  choices: string;
  // The posted copy, and the untouched one a later img2img wish is handed. Both are empty until
  // the wish has been posted: the row is written when the graph is handed over, so a wish that
  // never rendered is still in the ledger.
  delivery: string;
  source: string | null;
  exported: string;
  output: string;
  pair: string | null;
  status: "rendering" | "sent" | "failed";
  error: string | null;
};

// A shelf written before a column existed keeps its rows and gains the column, exactly the way the
// queue's ledger does: upgrading never asks anybody to throw away a shelf of published wishes.
const added = [
  ["usr", "usr TEXT NOT NULL DEFAULT ''"],
  ["prompt", "prompt TEXT NOT NULL DEFAULT ''"],
  ["choices", "choices TEXT NOT NULL DEFAULT '{}'"],
  ["status", "status TEXT NOT NULL DEFAULT 'rendering'"],
  ["error", "error TEXT"],
] as const;

function openWishes(root: string) {
  const db = new Database(join(root, "wishes.sqlite"), { create: true });
  db.run("PRAGMA locking_mode = EXCLUSIVE");
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA journal_mode = WAL");
  db.run(`CREATE TABLE IF NOT EXISTS wishes (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, route TEXT NOT NULL, delivery TEXT NOT NULL,
    source TEXT, exported TEXT NOT NULL, output TEXT NOT NULL, pair TEXT
  )`);
  for (const [name, ddl] of added)
    if (!db.query("SELECT 1 AS one FROM pragma_table_info('wishes') WHERE name=?").get(name))
      db.run("ALTER TABLE wishes ADD COLUMN " + ddl);
  return db;
}

// A wish is re-run under its own id after a failure, so a retry replaces its row rather
// than leaving a superseded one behind.
function record(root: string, line: Wish) {
  const db = openWishes(root);
  try {
    db.run(
      `INSERT OR REPLACE INTO wishes
       (id, at, route, delivery, source, exported, output, pair, usr, prompt, choices, status, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        line.id,
        line.at,
        line.route,
        line.delivery,
        line.source,
        line.exported,
        line.output,
        line.pair,
        line.usr,
        line.prompt,
        line.choices,
        line.status,
        line.error,
      ],
    );
  } catch (reason) {
    // A ledger row is worth reporting, never worth failing a wish over: the wish has already been
    // delivered by now, and a row written to say a wish failed must not become a second failure.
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
      .query(
        `SELECT id, at, route, delivery, source, exported, output, pair, usr, prompt, choices, status, error
         FROM wishes ORDER BY at, id`,
      )
      .all() as Wish[];
  } finally {
    db.close();
  }
}


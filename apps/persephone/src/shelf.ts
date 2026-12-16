import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { environment } from "./launch.ts";
import { markdown, messages, type Log } from "./archive.ts";
import { tool, words } from "./tool.ts";

export interface Entry {
  at: number;
  author: string;
  body: string;
}
const path = z.string().max(1024);
const line = z.int().min(-1_000_000).max(1_000_000);
const visible = (s: string) => !!s && !s.startsWith(".") && !/[\\:\x00-\x1f]/.test(s) && !/[. ]$/.test(s);

async function locate(roots: Record<string, string>, input: string) {
  const [key, ...parts] = input.split("/");
  if (!key || !Object.hasOwn(roots, key)) throw new Error("Unknown shelf");
  const root = roots[key]!;
  let file = root;
  if (relative(root, await realpath(root))) throw new Error("Noncanonical shelf");
  for (const part of parts) {
    if (!visible(part)) throw new Error("Bad path");
    file = join(file, part);
    if ((await lstat(file)).isSymbolicLink()) throw new Error("No links");
  }
  const stat = await lstat(file);
  if (relative(file, await realpath(file)) || (!stat.isDirectory() && !stat.isFile()))
    throw new Error("Invalid shelf entry");
  return { file, directory: stat.isDirectory() };
}

async function read(file: string, directory: boolean) {
  if (directory)
    return (await readdir(file, { withFileTypes: true }))
      .filter((e) => visible(e.name) && (e.isDirectory() || e.isFile()))
      .map((e) => e.name + (e.isDirectory() ? "/" : ""))
      .sort();
  const handle = await open(file, "r");
  try {
    const size = (await handle.stat()).size;
    if (size > 4 * 1024 * 1024) throw new Error("Large file");
    const data = Buffer.alloc(size);
    const n = (await handle.read(data)).bytesRead;
    if (data.includes(0)) throw new Error("Binary");
    return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, n)).split(/\r?\n/);
  } finally {
    await handle.close();
  }
}

// Never invoke a shell or accept ripgrep switches, preprocessors or ambient config.
async function search(
  label: string,
  source: { file: string; directory: boolean } | string,
  pattern: string,
  fold: boolean,
  signal: AbortSignal,
  output: string[],
) {
  const stdin = typeof source === "string";
  const args = [
    "--no-config",
    "--json",
    "--no-follow",
    "--max-filesize",
    "4M",
    "-m",
    "10",
    "--threads",
    "2",
    ...(fold ? ["-i"] : []),
    "-e",
    pattern,
    "--",
    stdin ? "-" : source.directory ? "." : source.file,
  ];
  signal.throwIfAborted();
  const child = spawn("rg", args, {
    env: environment(),
    windowsHide: true,
    ...(typeof source === "object" && source.directory ? { cwd: source.file } : {}),
    stdio: ["pipe", "pipe", "ignore"],
  });
  child.stdin.on("error", () => {});
  const stop = () => {
    child.kill("SIGKILL");
  };
  signal.addEventListener("abort", stop, { once: true });
  const done = new Promise<number | null>((resolve) => {
    child.once("error", () => {
      child.stdout.destroy();
      resolve(2);
    });
    child.once("close", resolve);
  });
  child.stdin.end(typeof source === "string" ? source : "");
  try {
    let pending = "";
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout) {
      pending += chunk;
      if (pending.length > 1024 * 1024) throw new Error("Excessive match");
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const { type, data } = JSON.parse(line);
        if (type !== "match" || !data.lines.text) continue;
        const path =
          typeof source === "object" && source.directory
            ? label + "/" + String(data.path.text).replaceAll("\\", "/").replace(/^\.\//, "")
            : label;
        output.push(path + ":" + data.line_number + ": " + String(data.lines.text).trimEnd().slice(0, 600));
        if (output.length >= 60) return;
      }
    }
    signal.throwIfAborted();
    const code = await done;
    if (code !== 0 && code !== 1) throw new Error("Search failed");
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

export function shelf(roots: Record<string, string>, history?: { log: Log; room: string }) {
  // The channel log answers last, so a common word is answered from the docs roots before the log can
  // fill the hit budget, which is how the observed public bot behaves as well.
  const names = Object.keys(roots).filter((n) => n !== "discord");
  if (history) names.push("discord");
  function archive(key: string) {
    const room = history?.room;
    if (!room || !history) throw new Error("No archive");
    const dir = "discord/" + room;
    const files = history.log.files(room);
    if (key === "discord" || key === dir) return { dir, room, files };
    const file = key.slice(dir.length + 1);
    const read = files.get(file);
    if (!key.startsWith(dir + "/") || !read) throw new Error("Unknown archive path");
    return { dir, room, files: new Map([[file, read]]), single: read };
  }
  const archived = (key: string) => key === "discord" || key.startsWith("discord/");
  if (!names.length) return [];
  const tools = [
    tool(
      "_read",
      "List directories or read numbered lines on the read-only shelf. Roots: " +
        names.join(", ") +
        ". Empty path lists roots. offset starts at 1; negative counts from end.",
      z.strictObject({ path, offset: line.optional(), limit: z.int().min(1).max(500).optional() }),
      async ({ path, offset = 1, limit = 250 }) => {
        const key = path.replace(/\/$/, "");
        let lines: string[];
        if (!key || key === ".") lines = names.map((n) => n + "/");
        else if (archived(key)) {
          const { files, room, single } = archive(key);
          lines = single ? markdown(single).split("\n") :
            key === "discord" ? [room + "/"] : [...files.keys()];
        } else {
          const item = await locate(roots, key);
          lines = await read(item.file, item.directory);
        }
        const start = Math.max(0, offset < 0 ? lines.length + offset : offset - 1);
        let body = "";
        let end = start;
        for (const line of lines.slice(start, start + limit)) {
          const row = end + 1 + "| " + (line.length > 2000 ? line.slice(0, 1999) + "…" : line) + "\n";
          if (body.length + row.length > 45000) break;
          body += row;
          end++;
        }
        if (!body) return words("No lines at this offset.");
        const more =
          end < lines.length
            ? "… " + (lines.length - end) + " more lines; read again with offset " + (end + 1)
            : "";
        return words(
          (key || ".") + " (lines " + (start + 1) + "-" + end + " of " + lines.length + ")\n" + body + more,
        );
      },
    ),
    tool(
      "_search",
      "Rust regex over the shelf, optionally within a path. Up to 60 hits, 10 per file.",
      z.strictObject({
        pattern: z.string().min(1).max(512),
        path: path.optional(),
        ignore_case: z.boolean().optional(),
      }),
      async ({ path, pattern, ignore_case = false }, signal) => {
        const budget = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        const hits: string[] = [];
        for (const name of !path || path === "." ? names : [path.replace(/\/$/, "")]) {
          if (archived(name)) {
            const { dir, files } = archive(name);
            for (const [file, load] of files) {
              budget.throwIfAborted();
              const text = markdown(load);
              if (text) await search(dir + "/" + file, text, pattern, ignore_case, budget, hits);
              if (hits.length >= 60) break;
            }
          } else await search(name, await locate(roots, name), pattern, ignore_case, budget, hits);
          if (hits.length >= 60) break;
        }
        if (hits.length >= 60) hits.push("… match limit reached; narrow the pattern or path");
        return words(hits.join("\n"));
      },
    ),
  ];

  if (history)
    tools.push(
      tool(
        "_recall",
        "Newest complete messages in this channel or thread, matching literal substrings. Dates and rooms come from _read and _search on the discord root.",
        z.strictObject({
          query: z.string().max(500).optional(),
          author: z.string().max(128).optional(),
          path: path.optional(),
          limit: z.int().min(1).max(30).optional(),
        }),
        async ({ query = "", author = "", path = "discord", limit = 10 }, signal) => {
          const matches = messages(archive(path.replace(/\/$/, "")).files, limit, query, author);
          let body = "";
          for (const day of matches) {
            for (const e of day) {
              const message = new Date(e.at).toISOString() + " · " + e.author + "\n" + e.body + "\n\n";
              if (body.length + message.length > 48000) return words(body);
              body += message;
            }
            await Bun.sleep(0);
            signal.throwIfAborted();
          }
          return words(body);
        },
      ),
    );
  return tools;
}

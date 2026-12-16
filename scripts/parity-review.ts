// Read-only parity review for the two archived sources this repo was merged from.
//
// Each archive is a separate local clone, and that clone's remote-tracking ref is the only place the
// source history lives: persephone carries no source remote. The script reads the clones and this
// working tree. It fetches only with --fetch, and never merges, commits or pushes.
//
// THE THREE-WAY CHECK, per fork, before and after any port:
//
//   1. source tip        the clone's `<remote>/<branch>` ref (fetch it with --fetch)
//   2. archive tip       the clone's `main`, which equals the anchor recorded below and the commit
//                        pushed to this repo's carrythroughsystems--… / ataberkus--… branch
//   3. this tree         `--drift` for the paths whose layouts match one to one
//
//   bun run parity --fetch                    step 1 for both clones, then the since-anchor list
//   bun run parity --only gateway --drift     step 3, and the divergence the next port must reconcile
//   bun run parity --json                     the same report for an agent, one object per archive
//   bun run parity --companion ~/other/archive--omp-companion   the clone is not a sibling of this repo
//
// Reading the report: LOOK changes a file this repo has, so it is a candidate to port; READ touches a
// surface this repo only reimplements, so read the diff and decide; dropped maps to a path this repo no
// longer keeps; no tie and merge need no action.
//
// Sync order, because the archive tip IS the baseline: port what you want into this repo first, then in
// the clone merge the source branch into main and push it to the archive repo and to this repo's archive
// branch, and only then move the anchor constant in ARCHIVES below, in the same commit. Syncing before
// the port moves the baseline and loses the "since" this report measures against. The one reason to sync
// early is a source history that could vanish (force-push or branch deletion); if you do, note on the
// anchor commit which range went unreviewed.
//
// The two forks are read differently on purpose:
//
//   gateway   the same monorepo layout, so paths map one to one and a port is a plain file edit. This is
//             the backend and daemon lineage, and it still feeds persephone.
//   companion a different product: its own Node server (companion/), iOS app, Tauri desktop, and a
//             committed single-file web bundle (local-dist/). persephone's client is OMP's collab-web,
//             pinned by packages/collab-client/upstream/UPSTREAM.json, so companion commits never apply
//             as patches. Read them for behaviour, then check whether the concern is already answered
//             here: stale-answer ordering by epoch (`apps/web/src/app.ts`), unbounded table width guards
//             (`packages/collab-client/upstream/src/components/transcript/transcript.css`), composer
//             stability and phone photo handling in the `localPatches` ledger of that same UPSTREAM.json.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootPath = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * A source archive clone and where its paths land here. `map: "file"` means the layouts match, so a
 * path maps one to one and can be compared; `map: "read"` means the surfaces differ and the listed
 * directories are only where to look. `to: []` means the surface does not exist in this repo.
 */
interface Archive {
  readonly name: string;
  readonly dir: string;
  /** The source remote's name inside that clone; it is not a remote of this repo. */
  readonly remote: string;
  readonly branch: string;
  /** The last commit ported here, and the commit recorded on this repo's archive branch. */
  readonly anchor: string;
  /** First matching prefix wins. */
  readonly paths: readonly {
    readonly from: string;
    readonly map: "file" | "read";
    readonly to: readonly string[];
    readonly note: string;
  }[];
}

const ARCHIVES: readonly Archive[] = [
  {
    name: "companion",
    dir: "../archive--omp-companion",
    remote: "upstream",
    branch: "main",
    anchor: "aab2a8779771b4abbe53318f6ec47eb2cc064319",
    paths: [
      {
        from: "local-dist/",
        map: "read",
        to: ["packages/collab-client/src", "packages/collab-client/upstream/src/components/transcript", "apps/web/src"],
        note: "their committed web bundle; here the client is the pinned collab-web plus the ported transcript renderer, so read the diff and port by hand",
      },
      { from: "companion/", map: "read", to: ["apps/gateway/src", "apps/persephone/src"], note: "their Node server has no counterpart here; only the behaviour can cross" },
      { from: "ios/", map: "file", to: [], note: "no iOS app in this repo" },
      { from: "tests/", map: "file", to: [], note: "their test suite" },
      { from: "docs/", map: "file", to: [], note: "their docs" },
      { from: "README.md", map: "file", to: [], note: "their readme" },
    ],
  },
  {
    name: "gateway",
    dir: "../archive--omp-session-gateway",
    remote: "upstream",
    branch: "main",
    anchor: "9c81a766255e08b51de19fe98b28ba45a670a577",
    paths: [
      { from: "apps/gateway/", map: "file", to: ["apps/gateway/"], note: "same layout; compare the file" },
      { from: "apps/web/", map: "file", to: ["apps/web/"], note: "same layout; this repo re-cuts and themes it, so a diff is expected" },
      { from: "packages/protocol/", map: "file", to: ["packages/protocol/"], note: "same layout" },
      { from: "packages/collab-client/", map: "read", to: ["packages/collab-client/upstream/src", "packages/collab-client/src"], note: "vendored under upstream/, with this repo's transcript tools beside it" },
      { from: "scripts/", map: "file", to: ["scripts/"], note: "this repo keeps only the scripts it runs" },
      { from: "docs/", map: "file", to: ["docs/"], note: "this repo keeps the pages that own its behaviour" },
    ],
  },
];

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index < 0 ? undefined : args[index + 1];
};
const wants = (name: string): boolean => args.includes(`--${name}`);
const DIRS = ["--companion", "--gateway"];
if (
  args.some(
    value =>
      value.startsWith("--") && !["--json", "--fetch", "--drift", "--only", "--help", ...DIRS].includes(value),
  )
) {
  throw new Error(
    `unknown flag; usage: bun run parity [--only companion|gateway] [--fetch] [--drift] [--json] [--companion DIR] [--gateway DIR]`,
  );
}
if (wants("help")) {
  console.log([
    "usage: bun run parity [--only companion|gateway] [--fetch] [--drift] [--json]",
    "",
    "--companion DIR / --gateway DIR name an archive clone that is not a sibling of this repo;",
    "the default is the ARCHIVES dir below, relative to this repo's root.",
    "",
    "Three-way check, per fork:",
    "  1. source tip   the clone's <remote>/<branch> ref            --fetch updates it",
    "  2. archive tip  the clone's main, equal to the anchor below and to this repo's archive branch",
    "  3. this tree    --drift compares the paths whose layouts match one to one",
    "",
    "Report labels: LOOK port candidate, READ behaviour to reimplement by hand, dropped path not kept",
    "here, no tie / merge nothing to do.",
    "",
    "Order: port into this repo, then merge and push the clone, then move its anchor in ARCHIVES below in",
    "the same commit. Syncing first loses the 'since'. The full procedure is the header comment of this file.",
  ].join("\n"));
  process.exit(0);
}
const selected = option("only");
const chosen = ARCHIVES.filter(archive => selected === undefined || archive.name === selected);
if (chosen.length === 0) throw new Error(`unknown archive ${JSON.stringify(selected ?? "")}; expected ${ARCHIVES.map(archive => archive.name).join(" or ")}`);

/** Runs git in one clone, returning trimmed stdout, or undefined when the arguments fail. */
function git(cwd: string, cmd: readonly string[]): string | undefined {
  const result = spawnSync("git", [...cmd], { cwd, encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : undefined;
}

interface Candidate {
  readonly path: string;
  readonly state: "present" | "absent" | "pointer";
}

interface ChangedFile {
  readonly status: string;
  readonly path: string;
  readonly note: string;
  readonly candidates: readonly Candidate[];
}

interface Commit {
  readonly sha: string;
  readonly subject: string;
  readonly merge: boolean;
  readonly files: readonly ChangedFile[];
}

function mapPaths(archive: Archive, listing: readonly string[]): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of listing) {
    const [status = "", rest = ""] = line.split("\t");
    // A rename or copy carries two paths; review the destination.
    const path = (rest.includes("\t") ? rest.split("\t").at(-1) ?? "" : rest).trim();
    if (path === "") continue;
    const rule = archive.paths.find(entry => path.startsWith(entry.from) || path === entry.from);
    if (rule === undefined) {
      files.push({ status, path, note: "unmapped", candidates: [] });
      continue;
    }
    if (rule.map === "read") {
      files.push({ status, path, note: rule.note, candidates: rule.to.map(target => ({ path: target, state: "pointer" as const })) });
      continue;
    }
    if (rule.to.length === 0) {
      files.push({ status, path, note: rule.note, candidates: [] });
      continue;
    }
    const remainder = path.slice(rule.from.length);
    files.push({
      status,
      path,
      note: rule.note,
      candidates: rule.to.map(target => {
        const mapped = target.endsWith("/") ? target + remainder : target;
        return { path: mapped, state: existsSync(join(rootPath, mapped)) ? ("present" as const) : ("absent" as const) };
      }),
    });
  }
  return files;
}

function review(archive: Archive, dir: string): { archive: Archive; dir: string; tip?: string; behind: number; commits: Commit[]; hint?: string } {
  const ref = `${archive.remote}/${archive.branch}`;
  if (wants("fetch")) {
    const fetched = spawnSync("git", ["fetch", "--quiet", archive.remote], { cwd: dir, encoding: "utf8" });
    if (fetched.status !== 0) throw new Error(`${archive.name}: fetch failed: ${(fetched.stderr ?? "").trim() === "" ? "unknown error" : (fetched.stderr ?? "").trim()}`);
  }
  const tip = git(dir, ["rev-parse", "--verify", "--quiet", ref]);
  if (tip === undefined) return { archive, dir, behind: -1, commits: [], hint: `${ref} is not fetched locally; rerun with --fetch` };
  if (git(dir, ["merge-base", "--is-ancestor", archive.anchor, tip]) === undefined) {
    throw new Error(`${archive.name}: ${archive.anchor.slice(0, 7)} is not an ancestor of ${ref}; re-record the anchor after the next port`);
  }
  const behind = Number(git(dir, ["rev-list", "--count", `${archive.anchor}..${tip}`, "--"]) ?? "0");
  const log = git(dir, ["log", "--reverse", "--name-status", "--format=%x1e%H%x09%s", `${archive.anchor}..${tip}`, "--"]) ?? "";
  const commits: Commit[] = log
    .split("\x1e")
    .map(block => block.trim())
    .filter(block => block !== "")
    .map(block => {
      const [head = "", ...listing] = block.split("\n");
      const [sha = "", subject = ""] = head.split("\t");
      const ancestors = (git(dir, ["rev-list", "--parents", "-n", "1", sha, "--"]) ?? "").split(/\s+/u).filter(id => id !== "" && id !== sha);
      return { sha, subject, merge: ancestors.length > 1, files: mapPaths(archive, listing) };
    });
  return { archive, dir, tip, behind, commits };
}

/** Files under `prefix` in an extracted tree or in this repo, keyed by path relative to `prefix`. */
function harvest(root: string, prefix: string): Map<string, string> {
  const base = join(root, prefix);
  const found = new Map<string, string>();
  if (!existsSync(base)) return found;
  for (const entry of readdirSync(base, { recursive: true })) {
    const rel = typeof entry === "string" ? entry : entry.toString();
    if (rel.includes("node_modules") || rel.startsWith(".git/")) continue;
    const absolute = join(base, rel);
    if (!statSync(absolute).isFile()) continue;
    found.set(rel, createHash("sha256").update(readFileSync(absolute)).digest("hex"));
  }
  return found;
}

/** Prints one bucket of paths, naming the remainder exactly. */
function bucket(sink: (row: string) => void, label: string, prefix: string, paths: readonly string[]): void {
  if (paths.length === 0) return;
  const shown = paths.slice(0, 12);
  sink(`  ${label} ${prefix}  ${paths.length} file(s)`);
  for (const path of shown) sink(`             ${path}`);
  if (paths.length > shown.length) sink(`             and ${paths.length - shown.length} more`);
}

/**
 * What this repo changed, dropped or added against the archived commit, for the paths whose layouts
 * match one to one. Read-only: the archive is only ever read, and the extraction is a temp tree.
 */
async function drift(report: { archive: Archive; dir: string }, sink: (row: string) => void): Promise<void> {
  const rules = report.archive.paths.filter(rule => rule.map === "file" && rule.to[0] === rule.from);
  if (rules.length === 0) {
    sink(`  drift: ${report.archive.name} shares no one-to-one path with this repo`);
    return;
  }
  const temp = mkdtempSync(join(tmpdir(), "parity-"));
  try {
    for (const rule of rules) {
      const pack = Bun.spawn({ cmd: ["git", "archive", "--format=tar", report.archive.anchor, rule.from], cwd: report.dir, stdout: "pipe", stderr: "pipe" });
      const unpack = Bun.spawn({ cmd: ["tar", "-x", "-f", "-", "-C", temp], stdin: pack.stdout, stdout: "ignore", stderr: "pipe" });
      if ((await unpack.exited) !== 0 || (await pack.exited) !== 0) {
        throw new Error(`${report.archive.name}: could not extract ${rule.from} at ${report.archive.anchor.slice(0, 7)}`);
      }
      const theirs = harvest(temp, rule.from);
      const ours = harvest(rootPath, rule.from);
      const changed: string[] = [];
      const dropped: string[] = [];
      let same = 0;
      for (const [path, digest] of theirs) {
        const mine = ours.get(path);
        if (mine === undefined) dropped.push(path);
        else if (mine !== digest) changed.push(path);
        else same += 1;
      }
      const added = [...ours.keys()].filter(path => !theirs.has(path)).sort();
      bucket(sink, "changed", rule.from, changed.sort());
      bucket(sink, "added  ", rule.from, added);
      bucket(sink, "dropped", rule.from, dropped.sort());
      sink(`  ${rule.from}  ${same} identical, ${changed.length} changed here, ${added.length} new here, ${dropped.length} not kept here`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

for (const archive of chosen) {
  const dir = resolve(rootPath, option(archive.name) ?? archive.dir);

  if (!existsSync(join(dir, ".git"))) {
    if (wants("json")) console.log(JSON.stringify({ archive: archive.name, missing: dir, anchor: archive.anchor, commits: [] }));
    else console.log(`${archive.name}: no clone at ${dir}\n`);
    continue;
  }
  const report = review(archive, dir);
  if (wants("json")) {
    console.log(JSON.stringify({
      archive: archive.name,
      anchor: report.archive.anchor,
      tip: report.tip,
      behind: report.behind,
      hint: report.hint,
      commits: report.commits.map(commit => ({
        sha: commit.sha,
        subject: commit.subject,
        merge: commit.merge,
        files: commit.files.map(file => ({ status: file.status, path: file.path, note: file.note, candidates: file.candidates })),
      })),
    }, null, 2));
    continue;
  }
  if (report.tip === undefined) {
    console.log(`${archive.name}  anchor ${archive.anchor.slice(0, 7)}  ${report.hint ?? ""}\n`);
    continue;
  }
  console.log(`${archive.name}  ${archive.anchor.slice(0, 7)} -> ${report.tip.slice(0, 7)}  ${report.behind === 0 ? "in sync with the source branch" : `since the last port: ${report.behind} commit(s)`}`);
  let looks = 0;
  let reads = 0;
  for (const commit of report.commits) {
    const hasFile = commit.files.some(file => file.candidates.some(candidate => candidate.state === "present"));
    const hasPointer = commit.files.some(file => file.candidates.some(candidate => candidate.state === "pointer"));
    const label = commit.merge ? "merge" : hasFile ? "LOOK" : hasPointer ? "READ" : commit.files.some(file => file.candidates.length > 0) ? "dropped" : "no tie";
    if (label === "LOOK") looks += 1;
    if (label === "READ") reads += 1;
    console.log(`  ${label.padEnd(7)} ${commit.sha.slice(0, 7)} ${commit.subject}`);
    let shownNote: string | undefined;
    for (const file of commit.files) {
      const targets = file.candidates.map(candidate => candidate.state === "absent" ? `${candidate.path} [absent]` : candidate.path).join(" · ");
      console.log(`           ${file.status} ${file.path}${targets === "" ? "  ->  nothing here" : `  ->  ${targets}`}`);
      // One note per mapping per commit is enough for a reader to act on.
      if (targets !== "" && file.note !== shownNote) {
        console.log(`               ${file.note}`);
        shownNote = file.note;
      }
    }
  }
  const merges = report.commits.filter(commit => commit.merge).length;
  console.log(`  ${report.commits.length} commit(s): ${looks} change a file this repo has, ${reads} only a surface to read by hand, ${merges} merge(s)`);
  if (wants("drift")) await drift(report, row => console.log(row));
  console.log("");
}

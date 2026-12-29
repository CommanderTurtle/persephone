# Durable Persephone — Report v2 (2026-12-27)

Acting on `Original.md` (v1.1, ~release date of Pi Durable) and `Persephone-Research.md` (Discord thread clip, 2026-12-25). Supersedes both where they conflict; primary sources re-read this time:

- `earendil-works/pi@main` cloned → `pi-durable-src/` (`packages/durable` v1.12.0, `packages/chord` v1.12.0)
- `can1357/oh-my-pi@main` cloned → `omp-src/` (matches installed `omp 19.8.14`)
- `CommanderTurtle/persephone@6952bce` (v0.4.3, local) — 89,308 TS/TSX LOC (`apps/persephone` 12,016; `apps/gateway` 23,536; rest `apps/web` + `packages/collab-client`)
- working probe in `probe/` (this directory) — see §4, it runs against the real OMP binary

---

## 0. Verdict

**Rewriting Persephone "entirely in the durable SDK" is the wrong frame; rebuilding its *spine* in Pi Durable is right, and it works.** Verified end to end, ~230 lines:

- **Keep OMP as the brain.** Dura's harness runs *pi's* loop; the moment you substitute it you lose exactly what you refuse to maintain twice — LSP-wired writes, hashline, native crates, subagents, skills, MCP, memory, `--restore`. The "dura is missing OMP's commands" gap is not a wiring gap; it is an identity gap. The probe therefore never lets dura call a model: OMP answers every turn.
- **Adopt dura as the gateway ledger.** Persephone's real drift problem — `state.ts` (SQLite claims/TTL) + `--session-dir` OMP sessions + `archive.ts` Markdown logs being *three stores with separate failure modes* — is precisely the construct dura ships as one commit line: entries + documents + tasks, atomic, resume-on-restart, exactly-once intake (`requestId`/claim-before-commit). Same lesson Nous enforced in hermes-agent PR #106742 ("one gateway owns every local session", durable admission ledger): one authority per session; everything else projects from it.
- **Don't buy Chord wholesale yet.** The probe needed exactly one Chord import (`BACKGROUND_CONTEXT`). Chord objects/principals/rollouts are the *multi-host* payoff; adopt when the gateway needs to be a fleet, as Original.md §9.4 (path E) already argued.

Net maintenance effect: state db + archive + in-flight bookkeeping collapse into one `*.sqlite`; crash recovery stops being hand-rolled; attachments become entries committed with the message that carried them. Transports (Discord/Slack/Signal/Teams/iMessage adapters) stay — no SDK owns those.

---

## 1. Corrections to Original.md (staleness found, with sources)

| # | Original.md claim (v1.1) | Status 2026-12-27 | Source |
|---|---|---|---|
| C1 | "omp today (`main`) … the **weakest authority**"; state "not derived from the journal"; the defect "`omp2` exists to remove" | **Stale.** The `omp2` branch tip is **2026-09-04** and has been dormant ~4 months; all product work landed on `main` (tip 2026-12-27, installed 19.8.14). Main grew its own authority story: `--restore` = "resume a session … then go on with what its last process left unfinished (the interrupted turn and the subagents it was running)"; `omp ps` daemon-supervises background processes across restarts; sessions are append-only JSONL with `id`/`parentId` trees (probed file inspected). omp²'s journal-materialized state is **not coming to a repo near you** — plan against main. | `git fetch origin omp2` tip date; live `omp --help`; session JSONL dump (§4) |
| C2 | Tern "closed beta behind a Stencil-account waitlist" | **Stale → wrong direction.** Tern is **1.0 GA, open source, MIT**: `stencil-hq/tern`, v1.0.5 released 2026-12-26; downloads on stencil.so/tern; `omp.sh/docs/tern` documents live agent cards / native drawing; Tern ships **persistent sessions served by a background daemon** (its own CHANGELOG). The "shared UI layer" now exists, is OMP's, and is not gated. | stencil-hq/tern releases + CHANGELOG; omp.sh/docs/tern |
| C3 | Chord = "the layer beneath Pi Durable" (§4.7, added v1.1) | **Confirmed at source.** `pi-durable-src/packages/chord` is real; durable's README: "Built on pi-ai … and **chord for document state**"; `openNodeSqliteStorage` literally imports `@earendil-works/chord/sqlite`; install line is `npm i @earendil-works/pi-durable @earendil-works/pi-ai @earendil-works/chord`. Versions move in lockstep (both 1.12.0). | cloned tree; durable README:1-10,44; `dist/storage/sqlite/node.js` |
| C4 | Pi Durable "experimental" risk row | **Still true, sharpened.** README banner verbatim: "**Experimental.** The API changes without notice between releases." But cadence is extreme: 1.0.x (Oct 2026) → **1.12.0 on 2026-12-25** (the day before the Discord thread). Pin exact versions; budget churn. | durable README:3, CHANGELOG |
| C5 | pi-pocket as boundary case / existence proof | **Attribution fix:** community project, `TannerMidd/pi-pocket` ("built on Pi Durable", mobile-first, multiplayer), not Earendil first-party. The "a finished app was still needed" reading stands and still argues against dura-first full rewrites. | GitHub TannerMidd/pi-pocket |
| C6 | Oct 1 2026 announcement links tree at v1.0.0 | **Confirmed.** earendil.com/posts/pi-1-0 (Thu 01 Oct 2026), release `v1.0.0` 2026-10-01T19:20Z. | earendil.com; GitHub release |
| C7 | Discord-clip claims: `PRAGMA locking_mode=EXCLUSIVE`, "one process owns a storage; others attach to that process", Postgres advisory-lock community backend, JSONL `readOnly` viewer | **Confirmed** at HEAD: "One process writes a storage at a time; there is no cross-process locking"; JSONL `{ readOnly: true }` viewer semantics; Cloudflare Durable Object backend is the first-party multi-tenant answer. | durable README Storage |
| C8 | omp² ↔ durable isomorphism table (§4.2) | Keep as history, downgrade: with omp2 dormant, the isomorphism is now mainly **aspirational evidence** that OMP's team sees the same topology (`envd`/`serve`/collab ≈ execution env / multi-client harness / watch) — and ships it piecemeal on main instead. | C1 |

Also verified fresh: hermes-agent **PR #106742** "Unified gateway runtime: one gateway owns every local session (classic CLI, TUI, Desktop, API, ACP, bots, cron)", merged ~2026-10-17; webhook destinations "durable in the admission ledger"; queued admissions "recover at startup". That is the gateway-attachments-made-durable pattern by name — and it is an argument for dura at the **gateway** layer, not for dura at the **agent** layer (hermes' gateway still runs the hermes agent inside; nobody re-hosted the agent loop).

---

## 2. Layer map, three systems (who occupies what)

● owns it · ◐ partial · ○ absent. "Gateway" = the messaging/reach layer Persephone builds.

| Concern | OMP main 19.8.14 | pi-durable+chord 1.12.0 | Persephone today |
|---|---|---|---|
| Agent loop, tools, LSP, subagents, skills, MCP, memory, review | ● (workstation: Rust natives, `--restore` of interrupted turns + subagents) | ◐ own loop w/ `CodingTools`, hooks, compaction, forks — but it's *pi*, missing OMP's whole table | ○ delegates to OMP per turn |
| Durable transcript of the **thread** | ● JSONL session trees, fork/resume/`/export`/`/share` (E2EE gist), `omp join` | ● entries/tasks/docs, commit-before-show | ◐ mirrors via `--session-dir` (invisible to OMP sessions — its own README admits) |
| Durable transcript of the **channel** (messages, redelivery, attachments) | ○ (sessions are per-process artifacts; discovery dir is ephemeral) | ● — probe pattern: `gw.inbound/outbound` entries + claims doc | ● but in its own SQLite (`state.ts`) + Markdown log (`archive.ts`) = third store |
| Exactly-once intake | ○ | ● `requestId` submission dedupe; claim+entry+task in one commit | ● claimed-ids in SQLite (restart catch-up) — hand-rolled |
| Crash-resumable **outer workflow** (GitHub PR steps, multi-message turns, approvals) | ◐ `ps` daemon + `--wait-async`; not a workflow engine | ● checkpointed task state machines, child tasks, sleeping, signals, `waitForTask` | ○ fatal error ⇒ `halt()`, profiles die together, rebuild from files |
| Multi-client live view / late join | ● collab (`my.omp.sh`, `omp join`), Tern daemon sessions | ● `conversation.watch(window)`, transcript views with gap-fill, Chord browser objects | ● PWA (`apps/web`, `collab-client` renderer ≈ re-build of OMP's own `collab-web`) |
| Reachable endpoints / serving | ◐ collab relay + `auth-broker`/`auth-gateway`; no general host | ● Chord hosts (server/workers/browser tabs), CF Durable Objects storage | ● gatewayd on 127.0.0.1 + Tailscale-Serve identity (topological trust, `tailnet.ts`) |
| Principals / multi-tenant | ◐ collab guest roles | ● Chord principal stamped per call | ◐ per-profile processes |
| Attachments durable with the message | ○ | ● documents/entries in the same commit (probe: sha256 + OMP `@file`-style path) | ● shelf + `sharedScreenshots`, separate store |
| Messaging adapters | ○ | ○ (SDK owns none) | ● — the actual product |

Read row-by-row: the overlap Original.md hunted is real but **complementary**, not competitive. Dura's ● rows are exactly Persephone's hand-rolled ◐/● rows; OMP's ● rows are exactly what dura cannot be for this project; the adapters are nobody's.

---

## 3. The gap, correctly framed

"Dura is missing OMP's commands" (LSP, upgrades, the omp.sh/docs surface) only matters if dura **runs the agent**. It doesn't have to:

- Dura's `Harness` is optional on the agent half: `createSession` + custom entry kinds + `defineTask` (no model ever called) is a first-class usage — durable's own examples 00/01/11 do exactly this, and `pi.generation` only fires on `submit({type:"input"})`, which a gateway never does.
- The turn boundary is just a task phase: spawn/attach OMP → capture answer → commit. OMP keeps its session (context, tools, trace, restore); dura keeps the channel (claims, ordering, attachments, retries, view).

So the missing "wiring" is ~1 file, and it is the probe.

---

## 4. The probe (`probe/gateway.ts`, verified 2026-12-27)

One SQLite durable store + one OMP session id stored in a durable **document**; a `gw.omp-run` task per inbound message; OMP is invoked via print mode `omp -p --session-dir … --session-id …` (the probe uses print mode for brevity; production is Persephone's existing `--mode rpc` + `set_host_tools` — same turn boundary).

Design decisions that the durable API forced (good ones):
1. **Claim-before-commit**: redelivery check, entry append, task creation, OMP-session-doc write all live in one `root.commit(tx…)`. Discord can retry `m1` forever; it is answered once (run 3: 4 redeliveries, 0 model calls, transcript unchanged).
2. **Checkpoint before the side effect, idempotent probe after it**: the task records `phase:"send"`, then calls OMP embedding a marker `[gw:<id>]`. Crash after OMP answered but **before** the answer commit ⇒ restart reruns the phase, the marker scan of the OMP session JSONL finds the assistant answer inside that one turn window, and it commits `recovered:true` **without re-billing the model**.
3. **One-turn window matters**: the first version scanned "last assistant after marker" across the whole session and m1's recovery returned *m2's* answer — a real bug class for shared-session gateways; fixed by closing the window at the next user message (`probe/gateway.ts:93-97`).

The driver is deliberately deterministic — real-gateway per-channel ordering: `resume()` → `waitForIdle()` (anything the last process left unfinished lands its commits first) → create each new turn's task and await it before the next message is taken. An earlier concurrent version let the crash `exit(9)` race a completed turn's queued commit and made the evidence ambiguous; that ordering requirement is itself a finding for any gateway built this way.

Evidence, verbatim (2026-12-27, wiped store, `tsc --noEmit` clean):

```text
run 1 (GW_RUN=1 GW_CRASH_AFTER=m2):                                          EXIT=9
  [task new] 9 completed recovered=false answer="PONG-PROBE-GW"   ← m1 committed BEFORE the crash line
  [crash] gateway killed after OMP answered, before the answer commit
run 2 (GW_RUN=2):                                                              EXIT=0
  [dedupe] m1/m2/m1 already claimed — redelivery ignored, no task   ×3
  [task new] 15 completed recovered=false answer="THE-CAKE-IS-A-LIE"
  #8  gw.inbound   "Reply with exactly: PONG-PROBE-GW"
  #10 gw.outbound recovered=false "PONG-PROBE-GW"        ← run 1's commit, durable
  #11 gw.inbound   "Read ./notes.txt with the read tool…"
  #13 gw.outbound recovered=true  "THE-CAKE-IS-A-LIE"    ← m2 recovered, no model call re-billed
  #14 gw.inbound   "In one word: what was the secret line…earlier…"
  #16 gw.outbound recovered=false "THE-CAKE-IS-A-LIE"    ← m3 fresh call, remembers the crash-run attachment
run 3 (idle redelivery replay):     all four queue entries deduped, 0 spawns EXIT=0
```

m3 is the one that matters for the drift question: it proved **OMP-side continuity across gateway restarts** (same durable-stored OMP session id ⇒ the model remembers an attachment from a previous, crashed run) *while* the gateway's own recovery logic ran from dura checkpoints. Attachment `notes.txt` was hashed (sha256) into the durable `gw.inbound` entry at intake.

Run it: `cd probe && GW_RUN=1 GW_CRASH_AFTER=m2 bun gateway.ts && GW_RUN=2 bun gateway.ts` (needs `omp` on PATH, a configured model; deletes `gw.sqlite*`/`probe-sessions` for a clean replay).

Prior art inside durable's own `test/examples/` for the production port: `40-tool-waits-for-webhook.ts` and `41-tool-polls.ts` (tools parked on an external system), `12-recovery.ts` (crash-resume semantics), `23-child-tasks.ts` (roboomp-style step graphs).

What the probe does **not** prove: streaming edit-back (durable's `watch(window)` + partial-progress persistence cover it — README "Watching a Conversation", settings `progress.*`), RPC v2 host-tools multiplexing (Persephone already ships it), multi-process hosting (durable says one writer per storage; Chord is the answer there).

---

## 5. Migration sketch (Persephone on the dura spine)

| Persephone today | Dura form | Notes |
|---|---|---|
| `state.ts` claims/TTL/profile locks | claims in a channel document, TTL as entry ages or `sleeping` task | one writer per DB = one gateway per storage, already the deployment shape |
| `archive.ts` Markdown channel log | `gw.*` entries; Markdown export becomes a projection | log can no longer drift from state — same commits |
| pairing / DM allowlists | host-scope documents | editable, rewindable (`history: "rewindable"`), per-principal if on Chord |
| `launch.ts`/`rpc.ts` per-turn spawn | **keep**, wrapped as the `send` phase of a task | probe pattern, incl. marker-based recovery |
| `--session-id <uuid derived from profile+conversation+generation>` | uuid in a durable doc (probe) | plus: the doc is *visible* to the web half |
| roboomp / Discussions bots | task graphs: one task per PR/issue workflow, child tasks per step, `waiting`/signals for CI + human approvals | the showcase use-case; hermes' admission ledger made of the same fabric |
| `web.ts` gateway PWA + `collab-client` | short-term: keep; long-term: render durable **views** (`watch(window)`, gap-fill) or drop the custom surface entirely for Tern/collab links now that Tern is MIT-GA and OMP publishes collab hosts | the 89k-LOC repo's fattest overlap sits here (23.5k gateway + web/collab-client) |
| profiles YAML | keep; import into documents at boot | documents give live edit + audit for free |

Rules of the port: no model call leaves OMP; every external side effect (Discord post, PR comment, reaction) sits after a checkpoint with an idempotency probe (Discord message-id echo, PR comment search) — the probe's marker pattern generalizes.

Estimated shape: messaging half 12k LOC → transports + host tools + ~2–3k of adapters/tasks; state/archive/pairing recovery code deleted, not rewritten.

## 6. Risks

| Risk | Mitigation |
|---|---|
| "Experimental — API changes without notice"; 12 minor versions in 12 weeks | pin `@earendil-works/pi-durable@1.12.0` (+chord lockstep); wrap all SDK touchpoints in one `dura.ts` adapter; run their storage conformance suite against anything custom |
| one writer per storage ⇒ no multi-process gateway | matches current `serve PROFILE...` single-process model already; move to Chord hosts / CF DO only when a second machine appears |
| session-file marker recovery is OMP-format-dependent | prefer RPC ack + `requestId` where the protocol gives one; marker scan is the crash-path fallback, pin tested against OMP major |
| the seduction of dura-first full rewrite | Original.md §8.3 + pi-pocket's 2,375 commits both say the pane/workstation halves get rebuilt by hand if you go that way; keep OMP's ● rows untouched |

## 7. Is this a worthwhile pursuit? — yes, scoped

Worth it: one ledger instead of three drift-prone stores; hermes-grade durable admission/attachments without hermes-grade gateway runtime; crash-resumable GitHub agents as durable task graphs (the showcase, but running *your* brain); a web half that can finally show Persephone conversations because they live in one attachable store instead of "invisible to OMP Sessions" (its own README's complaint).

Not worth it: making dura *be* the harness — that re-litigates omp vs pi and loses the workstation; and adopting Chord objects before needing multi-host.

Next concrete steps: (1) port the probe into `apps/persephone/src/dura.ts` + move `state.ts` claims behind it; (2) flip roboomp steps to task graphs; (3) decide Tern-vs-PWA at the web half once OMP RPC grows a collab-publish method (watch upstream; RPC v2 currently publishes nothing — confirmed in `docs/rpc.md` vs `docs/collab.md`).

## 8. Landed (2026-12-27) — the port, with receipts

The probe became production code in `~/Documents/Dev/persephone/persephone` (branch `main`):

| Commit | Step | What it carries |
|---|---|---|
| `c360603` | 1 | pin `pi-durable`/`chord`/`pi-ai` 1.12.0 exactly; `src/dura.ts` as the only SDK import; ADR-053 |
| `d6084f5` | 2–5 | ledger bootstrap (`gw.sqlite` beside `state.sqlite`), claim-before-commit intake, `gw.omp-run` chained tasks, `[gw:<externalId>]` marker + one-turn-window probe, `ready()` → backlog startup order, dual-write vs `state.ts` |
| step 6 (this session) | 6 | `Ledger.rows()`/`project()`: the dated Markdown is now derivable from `gw.*` entries; startup projection fills gaps claim-first |

Evidence, all run against the ported code:

- `apps/persephone/test/gateway-ledger.test.ts` — redelivery is a no-op with no task; a crash mid-turn
  (`Harness.close` joins the invocation) resumes once and delivers exactly one answer; the archive
  rebuilds from entries into a fresh store (`written: 2`, then idempotent `0`).
- `apps/persephone/test/replay.test.ts` — the three-run replay of §4, over the **real** RPC transport
  (`rpc.ts` spawn + frames) with a protocol-faithful fake OMP that writes the same session JSONL:
  crash inside the answer window (after transcript, before frame) → resume recovers `answer <claim>`
  from the file, spawn count unchanged (never re-bills); third run: idle, replayed intake files
  nothing twice. The §4 window-close rule is unit-tested at `dura.test.ts:33`.
- Full-repo `bun run check`: 1651 pass / 1 fail — the only failure is the pre-existing
  `apps/programmatic/countkusbot/countku.test.ts:216` fixture drift on another workstream.

Step 7 assessed rather than built (§7 item 2 resolved): `runRobo` supervises a Compose stack whose
containers own the PR/issue steps, and the Discussions bot is a polling transport — already durable
through ledger intake. PR-task-graphs wait for an actual in-process flow; the pattern (
`12-recovery`, `23-child-tasks`, `40-tool-waits-for-webhook`) is recorded in ADR-053 for then.
Step 8: web half frozen, same ADR. Still open, operational: the dual-write window — retire `seen`
and `logs` once `project()` writes nothing new across real restarts (§8 bar), then ADR-052's
tables go. §7 item 3 (Tern vs PWA at the web half) stays parked behind OMP RPC gaining
collab-publish.

---

Revision Bump v1.0.0 :

```text
feat(persephone): durable gateway ledger landed — Pi Durable employed, OMP kept as the brain

The comparison session ended as a port. Pi Durable (pinned exactly at 1.12.0,
API banner-Experimental, sole seam apps/persephone/src/dura.ts) now carries the
gateway ledger; OMP stays the brain — every turn still runs through the same
`--mode rpc` + `set_host_tools` child process. Commits: c360603 (step 1: pins,
dura.ts seam, ADR-053), d6084f5 (steps 2–5: ledger bootstrap, claim-before-commit
intake, chained gw.omp-run tasks, marker probe, startup order), ad002d9 (step 6:
archive projection), 965841a (replay sidecar fix), eaed809 (gitignore). ADR-053
records the decision; Report-v2 §8 carries the receipts.

The spine. One gw.sqlite per profile beside state.sqlite under the same 0700
private root, one writer, matching the single-process serve model. Intake is one
commit: claimed[externalId], the gw.inbound entry, the run task, and the claim
land together, so a connector replaying its backlog files nothing twice. Turns
are tasks chained per channel — admit waits on the channel's previous run — so
conversation order is a durable property, not an in-memory queue. The send phase
checkpoints before touching OMP, embeds `[gw:<externalId>]` in the prompt, and
only after the answer commits gw.outbound plus `:answered` and the session uuid
in the channel doc; a separate deliver phase posts committed text. Crash before
the commit reruns the turn; crash after it re-delivers without re-billing.
serve opens the ledger and listen() runs ready() — resume plus waitForIdle —
before the transport hears anything, so recovery commits before new turns.

Crash recovery reads OMP's own session JSONL through the marker, scanning one
turn window that closes at the next role:"user" entry — an unbounded scan
returns a later turn's answer from the shared session file (the wrong-answer-
after-restart bug class, caught live). The three-run replay (test/replay.test.ts)
proves §4 end to end over the real RPC transport with a protocol-faithful fake
OMP writing the same `<timestamp>_<uuid>.jsonl`: crash inside the answer window,
resume recovers `answer <claim>` with the spawn count unchanged, third run is a
no-op. Two SDK behaviors are now load-bearing, both caught by the full gate:
Harness.close() joins in-flight invocations unconditionally, so the ledger's
runtime signal composes into every turn's abort set, and runners.turn refuses to
commit an empty answer after an interruption; deadline and /stop still
terminalize with legacy expiry semantics — only ledger abort reruns. The replay
test's TMPDIR mutation once poisoned 42 sibling suites in one bun test process;
evidence now rides a fixture sidecar.

The archive is a projection. Ledger.rows() derives every Markdown line from
committed entries — inbound under thread ?? room, answers as a<id> by
assistant, timestamps carried so backfilled history lands on its real day —
and project() lands them through the existing claim-first state.file. The dated
Markdown the model greps is a regenerable view, not a source of truth: wiped or
brand-new stores rebuild from entries (written: 2, then idempotent 0). During
migration projection writes nothing on a healthy dual-written store; the day it
stays empty across real restarts is the bar for retiring state.ts's seen and
logs tables (ADR-052's retirement condition).

Steps 7–8 closed as findings, not phantoms. runRobo supervises a Docker Compose
stack whose containers own the PR/issue step flow; a durable twin there would be
a second supervisor, so per-PR task graphs wait for an actual in-process flow —
the patterns (12-recovery, 23-child-tasks, 40-tool-waits-for-webhook) and the
dura.ts seam are recorded in ADR-053 for when it arrives. The Discussions bot
needed no conversion: its polling transport replays its own backlog on restart,
which claim-before-commit turns into a no-op — durable through the gateway for
free. apps/web and collab-client stay frozen: durable views with gap-fill or
Tern/collab links later, no new renderer.

What this means at the chat edge. Slash commands keep working — they were never
pi-side: commandAccess tiers, the session() command set, /stop //steer //bg in
gateway.receive, and command answers resolve on the `typeof cfg === "string"`
path without ever spawning OMP; the durable layer just claims them like any
other message. Tool power is one dial: a personal profile with
access: "native-with-subagents" launches OMP in p.cwd without --no-tools/
--no-skills/--no-rules/--no-context-files, so the chat turn gets the full
workstation — LSP-wired edits, web tools, skills, ambient MCP, subagents. The
session transcript is the same artifact OMP writes for a TUI session (which is
why the probe can read it); what differs is the runtime wrapper — the process
lives per turn and resumes the same session id, the system prompt is the
persona rather than typed setup, and interactive prompts and typed /commands
do not exist. Store visibility is a choice: the private store keeps transcripts
under the profile dir; sessionStore: "workspace" puts them in OMP's own
cwd-scoped store, where a local OMP user can resume the Signal conversation by
ID and edits are visible to participants (per "Workspace messaging sessions").
Signal chat with native access and a workspace store is "the same agent, talking
through Signal" in the literal, file-level sense.

Honest lines: media publishes inside the turn (text repeats, images do not);
--no-session public profiles keep at-least-once turns — markers prevent double-
claims, not double-bills; the connector leans on a pinned Experimental API whose
blast radius is exactly dura.ts. Gate: bun run check 1653 pass / 1 fail — the
sole failure is the pre-existing countkusbot/countku.test.ts:216 fixture drift
on the PR-maintenance workstream, proven against a stashed tree and reconfirmed
against a reviewer advisory that misread it as new. Remaining work is
operational, not code: run the dual-write window on live profiles, then retire
the legacy tables.
```

See the original OMP Report:

[Original.md](https://a.shel.sh/#ss:WP@Oi3_tM'pYa&Ws?iGDYwFad*XD_C_lNutEsSr,ntzwm&) "Layered Substrates for Agentic Harnesses"

## 9. The wish store on the same spine (2026-12-28, landed)

The wish app answers to the same shape §5 describes, in the same seam (`dura.ts` only; the SDK
still enters nowhere else). `WishLedger` is to a wish store what `Ledger` is to a profile:

| requests.sqlite (Queue) | gw.sqlite (WishLedger) |
|---|---|
| draft row + rev column, one per person | `gw.wish` document: live preview + its code, claims, chain tail |
| `submit` (queued, announced via `notified`) | `intake`: claim + `gw.inbound` + chained `gw.wish-run` task in one commit |
| worker loop, one at a time | `admit` phase holding on the channel's previous task — the same order, written down |
| `running`/`sending` moves | `announce → render → deliver` phases, outside-world-first, claim-checked |
| `failed` + reason column | a `gw.outbound` entry with `failed: true` and its note; delivered like any answer |
| `outputs` row (the `@id` tag scoping) | delivered claim + entry files; the outputs row lands at the same moment |
| `abandon()` sweep at start | `ready()` — `resume()` then `waitForIdle()` — lands half-finished wishes first |
| `weekly`/`position`/`resets` | positions read from the chain; counts from the entries and claims |

The phase discipline is the proven one: a crash between render and commit repeats the GPU work
(the accepted cost, identical to today's worker death); a crash after it re-delivers from the
committed entry and never re-bills; the queued line may repeat once, which the notifier always
allowed. `ledger.test.ts` stands the GPU and the room in for the spine's six load-bearing
promises — the preview lock and its CAS codes, claim-once intake with the chain rendering once,
the failure line carried by the committed entry, the weekly refusal that keeps the draft, a
cancel landing while the GPU door is held, and the crash window itself: reopen a store whose
render committed but whose delivery did not, and the second process answers `sent` with zero
renders, reposting the owed delivery from disk exactly once (zero reposts when the first process
did finish posting). 6/6 green, `wish.test.ts` 28/28 and the MCP's `core.test.ts` 7/7 on the now
async-aware shared code, `tsc` clean across the repo.

The flip itself is `apps/ai/wish-upon-a-star/ledger.ts`: a `LedgerWish` that answers every
question `Queue` answered (drafts are the channel document's `preview`, claims carry its
`claimed`, statuses are re-derived from claim stages, `id.rev` codes ride the preview document's
revision), and `ledgerRunners`, which splits `run()`'s GPU turn along the task's phase lines —
announce posts the queued line, render spends the GPU and leaves the shelf files, deliver posts
from disk (never from memory), and the machine-wide supervisor handoff still runs first. The
store interface `WishStore` sits beside the queue in `shared/queue.ts` and tolerates sync or
async answers, so `connect()` runs either store — vidya and every other app keep their
`requests.sqlite` until they choose otherwise; the wish app passes a ledger. Counting parity was
measured against the queue's own SQL: a failed wish spends its weekly slot but not the rate
window, and board position counts every live task ahead, by task id, whoever posted it.

The MCP flipped with it, and the single-driver rule is why: a chord store has exactly one
driving process, so the tools are now hosted inside the wish server (`mcp/host.ts`, served over
`<shelf>/unserve.sock`) and the stdio `mcp/server.ts` relays one JSON line per line to that
socket. Nothing second opens `gw.sqlite`; the relay's only state is the YAML pointer, and an
identity both ends derive from the same wish directory. Mid-render wishes at the flip moment
belong to whichever store created them — the queue-era rows stay where they are, and the live
view (§ next) is what will let readers stop asking `requests.sqlite`.

**2026-12-29: the wish app is fully on the spine**, and two migration leftovers closed with it.
The Discord press's `confirm()` still published the star line queue-style beside the task's
announce phase — every wish announced twice; the press now only confirms, and `drive` (already
the worker's gate) is the single flag for "no task phases here": only the Queue fallback shape
publishes, and a ledger-backed store must pass `drive: false` or a stray worker silently runs
none of its wishes. A refused post — Discord weather, not a verdict — used to fault the phase
and freeze the wish in-process until the next restart; announce and deliver now sleep on the
journal with capped backoff (3s, doubling to a minute) at the phase boundary: a transient 500
heals itself, a deaf room never spends the GPU, and the live view shows the wish waiting rather
than stuck. The MCP's receipt text now states the spine's truth: the server drives an `mcp:` wish
through the same task as any channel wish, and only public posting is skipped — as it always was
(`publish` ignores the synthetic channel) — with the tool result, the shelf path and the `@id` as
the delivery. `ledger.test.ts`
pins one announcement per wish (including through a refused first post) and zero renders for a
room that never heard one.

**2026-12-29: the wish store rolled back to the Queue (v.1.4.2).** In production the spine wish
store kept failing to post, and each fix (post-order, retry sleep, boot gating, give-up) opened
a failure case the Queue never had. `apps/ai/wish-upon-a-star` — with the async-aware shared
seams (`queue.ts`, `discord.ts`) and the queue-era MCP — is restored to `ca8a147` (v.1.2.0),
with the `llm_*` schema-key rename re-landed so current wish files parse unchanged. The spine
code stays in `dura.ts`, now used only by the messaging ledger; the wish app is one stable,
understandable path again: SQLite claims, the worker loop, the post inside render. §9's design
analysis above stays true as history — the ledger primitives were not the problem, the
outside-world ordering around them was, and this app never needed them.

## 10. Live view, journal-as-archive, and the multi-host call (2026-12-28, landed)

The live view from §9 exists on both stores. `Ledger.window` and `WishLedger.window` page one
room's committed transcript from an opaque, backend-owned cursor — oldest first, and a reader that
polls, drifts, and re-reads from its last cursor gets the gap filled, because the journal is the
buffer and nothing per-viewer is kept anywhere. `transcriptRoute` (in the `dura.ts` seam, behind a
`TranscriptSource` interface both ledgers satisfy) answers `GET /transcript`: no room parameter
lists the rooms, a room answers one base64url-cursored page, only a broken cursor token earns a
400, and a first-seen room is 200-with-empty. The wish app mounts it on the MCP socket; the
messaging gateway opens a private `view.sock` beside each store from `Gateway.openView`, after
`ready()` and the startup projection have settled the journal — a reader never sees a half-recovered
room, and the socket file left by an unclean exit is removed before binding, since `Ledger.open`
has already refused a second owner of the store. Committed `gw.outbound` entries carry the answer's
OMP session id, so a client that wants the model's own live view follows that id into Tern rather
than re-rendering the turn over a transcript.

The archive stopped being a second store. In durable mode filing happens only through
`Ledger.project`: intake files the question from its own entry, delivery files the answer from the
committed one, observed traffic files after `fileObserved`, and startup sweeps every room — each row
stamped with the entry's commit time, never a second clock. Rows are emitted in canonical filing
order — commit time, then room, then id — which is the order live filing appends in, so one day
file fed by several senders' conversations still rebuilds in the same block positions. The
`gateway-ledger` test deletes the archive and rebuilds it from the journal, byte for byte
identical to what the live process wrote, with two senders sharing the day, and a second
projection writes nothing. Per-turn sweeps carry a per-room in-memory watermark — the newest
journal entry that room has already filed through — so a busy room never re-presents its whole
window to the claim table each turn; the answer pairing still derives from the full TTL window,
and a restart that loses the watermark only makes the next sweep redundant, never wrong. Sweeps
chain one at a time per store: a day file is fed by every conversation's sweep, and canonical
order only guarantees byte-identity if two turns' appends cannot interleave — they cannot, and
the same chain stops two sweeps of one room racing over the same scan. The
`seen` claim table retired from the durable path with
it: intake's journal claim is the only claim, and `seen.n` stays zero across intake and redelivery
in the same test. The `logs` table remains where it earns its keep — the archive claim that keeps a
reprojection from doubling Markdown written before the ledger existed — and rate/pairing state
(`turns`, `blocked`, `held`) was never part of the drift pair.

**Chord, deferred with evidence.** Nothing here needs a second driver today. The chord
node-sqlite adapter is WAL + `BEGIN IMMEDIATE` (dist/sqlite `node.js:132,182`, busy timeout via the
driver's own `timeout` option at `:174-179`), so the journal is
read-shareable across processes, but task driving is one-process-only, and the deployment is one
operator box with one `serve` per profile store. Every second consumer already attaches through
the owning process instead of opening the database a second time: the Unserve MCP relays over
`unserve.sock`, live viewers read `view.sock`, the archive projection runs inside `serve`. Wiring
Chord would mean driving one journal from two hosts, and there is no second host — failover of the
operator box is operator-mediated, exactly as before the port. The schema pays for the option
already: rooms, claims, tasks, and entries are Chord objects, and `openNodeSqliteStorage` is a
Chord adapter, so deferral costs nothing at the seam (`dura.ts` remains the only module that
imports the SDK). Reopen the decision when one of two needs is real: the gateway must survive the
operator box (a second Chord host, Postgres storage, driver role handed over), or the GPU box
starts claiming from the same journal the gateway serves — at which point the sockets keep readers
unmoved and only the driver moves.

## 11. Where the task graphs actually belong (2026-12-28)

The wish spine already showed the shape of durable task graphs — checkpointed phases, waiting
children, a recovery that never re-bills — so §5's "later" asked to give the same shape to `runRobo`
and the Discussions profile. Checked against the code, each one already has it, in the right place:

- **Discussions** is a gateway profile: `serve` attaches a ledger to it like every other, and the
  GraphQL poller re-presenting a fresh comment every cycle is just another redelivery. The journal
  claim admits it once — no seen table, no lost turns across a restart, one `addDiscussionComment`
  — with one task per requested reply: inbound claim, OMP turn, committed answer, delivered post.
  The thread's top-level comment is the room, exactly as a Discord thread is, and oversized GraphQL
  node ids yield to the external claim id in derived archive rows. `gateway-ledger.test.ts` pins the
  poller replay end to end. CI waits and human approvals do not exist in this flow: the profile
  reads discussions and posts comments, nothing else.
- **roboomp** carries its own state machine. `runRobo` composes a manifest and supervises one
  container; the PR-per-job tracking, CI polling, and approval gates live inside OMP's roboomp
  agent, where the GitHub events are. Re-expressing those as tasks on a persephone ledger would
  copy upstream state into a second repository of drift — the exact pair this port deleted from
  messages and wishes. The compose manifest is regenerated and served on stdin every start, so a
  restart is already the recovery: idempotent bring-up of a container whose restart policy covers
  the gaps. The machine-wide render door and the profile's own supervision predate the port and
  are untouched.

The task-graph work is therefore closed where it was real — one task per wish, one per message, one
per discussion reply, each surviving a crash without re-billing — and deliberately not done where
it would duplicate a state machine that another process owns. Reopen it on an operational trigger,
in the spirit of the Chord entry above: the day Persephone itself tracks PR state — hosting a
second roboomp host, or routing approvals through the gateway — not merely the day the shape looks
elegant.

/**
 * The one Persephone module that imports Pi Durable: the durable gateway ledger that replaces the
 * split between claimed ids (`state.ts`) and the channel archive (`archive.ts`) with a single
 * commit line per profile store. The SDK carries a banner-Experimental API ("changes without
 * notice"); it is pinned to exactly 1.12.0 and the three packages move in lockstep, so an upgrade
 * is one deliberate bump through this seam. Everything else in the gateway sees plain ids,
 * messages and callbacks — nothing else touches the SDK.
 *
 * The semantics are the ones proven in the session probe (Report-v2.md §4):
 *  - Claim-before-commit: one commit decides redelivery, appends `gw.inbound` and creates the run
 *    task, so a connector that replays its backlog after downtime files nothing twice.
 *  - Checkpoint before the side effect, idempotent probe after it: a run task reaches phase "send",
 *    the runner embeds a `[gw:<externalId>]` marker in the prompt it hands OMP, and only after the
 *    answer does the task commit `gw.outbound` and claim `:answered`. A crash between the answer
 *    and that commit is recovered by `answerWithinTurn()` — which scans the OMP session JSONL
 *    inside one turn window, closing at the next user message, because an unbounded scan returns
 *    a later turn's answer from a shared session (the bug class the probe caught live).
 *  - Crash after the answer commit re-delivers from the committed entry, never re-bills the model.
 *  - Per-channel order by chaining: each run task waits on the previous task of its channel
 *    conversation. A driver starts with `ready()` — `resume()` then `waitForIdle()` — before any
 *    transport listens, so unfinished work lands its commits before new turns interleave.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineDoc, defineExtension, defineTask, Harness } from "@earendil-works/pi-durable";
import type { ConversationId, Cursor, EntryId, JsonObject, Task, TaskId, Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Archive } from "./archive.ts";
import type { State } from "./state.ts";
import type { Media, Message } from "./platform.ts";

const context = BACKGROUND_CONTEXT;

/** The idempotency tag embedded in every OMP prompt; recovery scans for it. */
export const marker = (externalId: string) => `[gw:${externalId}]`;

/** A transport message as the ledger stores it: JSON-safe, without the ephemeral interaction reply. */
export type LedgerMessage = Omit<Message, "respond">;

/** One committed channel record as the gateway sees it: `gw.inbound` or `gw.outbound`. */
export type ChannelEntry = { kind: string; data: unknown };

/**
 * One page of a room's committed transcript, oldest first, from an opaque cursor: the replay
 * half of a live view. A client that lost touches simply re-reads from its last cursor and the
 * gap comes back — nothing is buffered per viewer, the journal is the buffer.
 */
export type EntryWindow = { entries: { id: number; kind: string; data: unknown }[]; cursor?: Cursor };

/** One live run of a channel as the scheduler sees it. */
export type LiveRun = { id: number; kind: "pending" | "running" | "waiting" | "sleeping" | "completing" | "blocked"; waitingOn: number[] };

export type TurnResult = { text: string; media?: Media; recovered?: boolean; session?: string };

/**
 * Process-side work a run task performs. `turn` must be safe to repeat: a task resumed after a
 * crash calls it again, and it is the caller's job to probe the outside world (the OMP session
 * file, a posted reply) before spending another model call. `deliver` may run more than once per
 * answer — text delivery repeats, media publication does not survive a crash by design.
 */
export interface LedgerRunners {
  turn(m: LedgerMessage, externalId: string, signal: AbortSignal): Promise<TurnResult>;
  deliver(
    m: LedgerMessage,
    text: string,
    media: Media | undefined,
    externalId: string,
    signal: AbortSignal,
  ): Promise<void>;
}

export type RunResult = { answer: string; recovered: boolean };

type RunInput = { externalId: string; message: LedgerMessage; prev?: number };
type RunCheckpoint =
  | { phase: "admit" }
  | { phase: "send" }
  | { phase: "deliver"; entry: number; answer: string; recovered: boolean; session?: string };

/** Per-channel ledger state: redelivery claims, the run chain, and the OMP session id in use. */
type ChannelLedger = { claimed: Record<string, string>; last?: number; session?: string };

/** One archive line derived from committed entries, in the exact tuple `state.file` accepts. */
export type ArchiveRow = { room: string; id: string; at: number; author: string; body: string };

// Canonical filing order: commit time, then room, then id. Live filing appends as arrivals
// commit — the same order, conversation by conversation — so a from-empty rebuild lands every
// block in the same position even when several senders share one day file.
function compareRows(a: ArchiveRow, b: ArchiveRow): number {
  return (
    a.at - b.at ||
    (a.room < b.room ? -1 : a.room > b.room ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

const Channel = defineDoc<ChannelLedger>({
  kind: "gw.channel",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  checkpointWhen: () => false,
  fork: "asOf",
  initial: () => ({ claimed: {} }),
});

/** Conversation-key → channel conversation map, kept on the ledger's root conversation. */
const Rooms = defineDoc<{ rooms: Record<string, ConversationId> }>({
  kind: "gw.rooms",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  checkpointWhen: () => false,
  fork: "asOf",
  initial: () => ({ rooms: {} }),
});

type OutboundData = { externalId: string; at: number; answer: string; recovered: boolean; session?: string };
type InboundData = { externalId: string; at: number; message: LedgerMessage };

/** The channel conversation for a key, created in the same commit when the key is new. */
async function roomFor(tx: Tx, root: ConversationId, key: string): Promise<ConversationId> {
  const rooms = await tx.doc(Rooms, root);
  const known = rooms.rooms[key];
  if (known !== undefined) return known;
  const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
  rooms.rooms[key] = created.id;
  return created.id;
}

// The document objects handed out inside a commit are live overlays that settle with it; a
// snapshot for use outside the commit must be a plain copy built while the commit is open.
function plain(channel: ChannelLedger): ChannelLedger {
  return {
    claimed: { ...channel.claimed },
    ...(channel.last === undefined ? {} : { last: channel.last }),
    ...(channel.session === undefined ? {} : { session: channel.session }),
  };
}

function outbound(data: unknown): OutboundData | undefined {
  const d = data as OutboundData | undefined;
  return d && typeof d.answer === "string" ? d : undefined;
}

// ------------------------------------------------------------- OMP session window //

type SessionMessage = { role?: string; content?: string | Array<{ type?: string; text?: string }> };

function messageText(m: SessionMessage | undefined): string | undefined {
  if (!m) return undefined;
  if (typeof m.content === "string") return m.content || undefined;
  if (Array.isArray(m.content)) {
    const t = m.content
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("\n");
    return t || undefined;
  }
  return undefined;
}

/**
 * The final assistant text of exactly one OMP turn: from the user message carrying `tag` up to
 * the next user message. Undefined means the tagged turn exists but never answered (safe to
 * retry) or the tag is absent (the turn never started).
 */
export function answerWithinTurn(sessionJsonl: string, tag: string): string | undefined {
  let seen = false;
  let answer: string | undefined;
  for (const line of sessionJsonl.trim().split("\n")) {
    let entry: { type?: string; message?: SessionMessage };
    try {
      entry = JSON.parse(line) as { type?: string; message?: SessionMessage };
    } catch {
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;
    const text = messageText(entry.message) ?? "";
    if (entry.message.role === "user" && text.includes(tag)) {
      seen = true;
      answer = undefined;
    } else if (entry.message.role === "user" && seen) break;
    else if (seen && entry.message.role === "assistant") {
      const t = messageText(entry.message);
      if (t) answer = t;
    }
  }
  return seen ? answer : undefined;
}

/** OMP names its session file `<timestamp>_<uuid>.jsonl` inside the profile's `sessions/` store. */
export function ompSessionText(dir: string, uuid: string): string | undefined {
  try {
    const file = readdirSync(dir).find((name) => name.endsWith(`_${uuid}.jsonl`));
    return file === undefined ? undefined : readFileSync(join(dir, file), "utf8");
  } catch {
    return undefined; // a missing store is simply no evidence: the caller may spawn
  }
}

// -------------------------------------------------------------------------- ledger //

/**
 * One ledger is one SQLite file (`gw.sqlite`) with one writer; the single-process `serve` model
 * already matches that. A second `Ledger.open` on a live directory throws rather than racing.
 */
// One page of a conversation, oldest first, from an opaque cursor — the single copy both
// ledgers share, so the live view can never drift from the archive projection's mapping.
// A nonsense limit degrades to the default instead of poisoning the scan.
async function pageWindow(
  harness: Harness,
  conversationId: ConversationId,
  cursor?: Cursor,
  limit = 100,
): Promise<EntryWindow> {
  const size = Math.max(1, Math.min(Math.trunc(limit) || 100, 500));
  const channel = await harness.conversation(conversationId, context);
  const page = await channel!.entries({ order: "ascending" }, size, cursor, context);
  return {
    entries: page.items.map((entry) => ({ id: Number(entry.id), kind: entry.kind, data: entry.data ?? null })),
    ...(page.next === undefined || page.next === null ? {} : { cursor: page.next }),
  };
}

/** Anything that can answer the read door: both ledgers do, and nothing else needs to. */
export type TranscriptSource = {
  rooms(): Promise<Record<string, ConversationId>>;
  window(key: string, cursor?: Cursor, limit?: number): Promise<EntryWindow>;
};

/**
 * GET `/transcript` over a ledger — the live view's read door, mounted on the wish app's MCP
 * socket and the messaging gateway's view socket alike. No room parameter lists the rooms; a
 * room answers one cursor-paged page, oldest first, and the returned cursor (opaque base64url,
 * round-tripped untouched) continues exactly where this page stopped. A reader that polls,
 * drifts, and re-reads from its last cursor gets the gap filled — the journal is the buffer, and
 * nothing per-viewer is kept anywhere. Rooms are append-only and never fork, so a gap-filled
 * replay is the whole story, not one branch of it. Only the cursor decode answers 400: ledger or
 * storage faults reject upward into a plain 500, never a falsely accused client token.
 */
export async function transcriptRoute(ledger: TranscriptSource, url: URL): Promise<Response> {
  const room = url.searchParams.get("room");
  if (!room) return Response.json({ rooms: Object.keys(await ledger.rooms()) });
  const asked = Number(url.searchParams.get("limit") ?? "100");
  const limit = Number.isInteger(asked) && asked >= 1 ? Math.min(asked, 500) : 100;
  const raw = url.searchParams.get("cursor");
  let cursor: Cursor | undefined;
  if (raw !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(raw, "base64url").toString());
    } catch {
      return new Response("bad cursor", { status: 400 });
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return new Response("bad cursor", { status: 400 });
    }
    cursor = parsed as Cursor;
  }
  const page = await ledger.window(room, cursor, limit);
  return Response.json({
    room,
    entries: page.entries,
    ...(page.cursor ? { cursor: Buffer.from(JSON.stringify(page.cursor)).toString("base64url") } : {}),
  });
}

// A whole conversation, oldest first — paged to the end through the same seam the live view
// uses, so no read path can silently truncate at one page.
async function allEntries(harness: Harness, conversationId: ConversationId): Promise<ChannelEntry[]> {
  const out: ChannelEntry[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await pageWindow(harness, conversationId, cursor, 500);
    for (const entry of page.entries) out.push({ kind: entry.kind, data: entry.data });
    cursor = page.cursor;
  } while (cursor !== undefined);
  return out;
}

export class Ledger {
  private constructor(
    private readonly harness: Harness,
    private readonly root: ConversationId,
    private readonly ompRun: Task<RunInput, RunCheckpoint, RunResult, object>,
  ) {}

  /** Open the ledger and the run task for a profile store; nothing runs until `ready()`. */
  static async open(dir: string, runners: LedgerRunners): Promise<Ledger> {
    const started: { ledger?: Ledger } = {};

    const OmpRun = defineTask<RunInput, RunCheckpoint, RunResult>({
      name: "gw.omp-run",
      version: 1,
      initial: () => ({ phase: "admit" }),
      phases: {
        // Channel order: hold until this channel's previous run is terminal.
        admit: async (task, runtime, taskContext) => {
          const previous = task.input.prev as TaskId<RunResult> | undefined;
          if (previous !== undefined) {
            const before = await runtime.getTask(previous, taskContext);
            if (before && before.state.status !== "terminal") {
              await runtime.commit(
                () => ({ status: "waiting", checkpoint: { phase: "admit" }, on: [previous], policy: "allSettled" as const }),
                taskContext,
              );
              return;
            }
          }
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "send" } }), taskContext);
        },
        // The outside world first, the commit second: a crash here reruns the phase, and the
        // runner's session-file probe turns a repeat into a recovery instead of a second model call.
        send: async (task, runtime, taskContext) => {
          const { externalId, message } = task.input;
          const ledger = started.ledger!;
          const channel = await ledger.channel(task.conversationId);
          const answered = channel.claimed[`${externalId}:answered`];
          if (answered) {
            const entry = await runtime.entry(Number(answered.slice(2)) as unknown as EntryId, taskContext);
            const past = outbound(entry?.data);
            if (past) {
              await runtime.commit(
                () => ({
                  status: "running",
                  checkpoint: {
                    phase: "deliver",
                    entry: Number(answered.slice(2)),
                    answer: past.answer,
                    recovered: past.recovered,
                    ...(past.session ? { session: past.session } : {}),
                  },
                }),
                taskContext,
              );
              return;
            }
          }
          const result = await runners.turn(message, externalId, runtime.signal);
          await runtime.commit(
            async (tx) => {
              const record = await tx.appendEntry(task.conversationId, {
                kind: "gw.outbound",
                data: {
                  externalId,
                  at: Date.now(),
                  answer: result.text,
                  recovered: result.recovered ?? false,
                  ...(result.session ? { session: result.session } : {}),
                } satisfies OutboundData,
              });
              const doc = await tx.doc(Channel, task.conversationId);
              doc.claimed[`${externalId}:answered`] = "e:" + record.id;
              if (result.session) doc.session = result.session;
              return {
                status: "running",
                checkpoint: {
                  phase: "deliver",
                  entry: record.id,
                  answer: result.text,
                  recovered: result.recovered ?? false,
                  ...(result.session ? { session: result.session } : {}),
                },
              };
            },
            taskContext,
          );
        },
        // Delivery repeats are the accepted cost of a crash between commit and send; the model never is.
        deliver: async (task, runtime, taskContext) => {
          const checkpoint = task.state.checkpoint;
          await runners.deliver(task.input.message, checkpoint.answer, undefined, task.input.externalId, runtime.signal);
          await runtime.commit(
            async (tx) => {
              const doc = await tx.doc(Channel, task.conversationId);
              doc.claimed[`${task.input.externalId}:delivered`] = "e:" + checkpoint.entry;
              return { status: "terminal", outcome: { status: "completed", result: { answer: checkpoint.answer, recovered: checkpoint.recovered } } };
            },
            taskContext,
          );
        },
      },
      abort: async (_task, runtime, taskContext) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext);
      },
    });

    const registry = createRegistry();
    registry.install(defineExtension({ name: "gw.ledger", tasks: [OmpRun] }));
    const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "gw.sqlite")), { models: createModels(), registry }, context);
    const ledger = new Ledger(harness, (await harness.root(context)).id, OmpRun);
    started.ledger = ledger;
    return ledger;
  }

  /** Re-run anything a previous process left unfinished, and land its commits before new work. */
  async ready(): Promise<void> {
    this.harness.resume();
    // Everything that can still finish — running, waiting, even a slow phase — settles first.
    // The one exception is a task parked in a retry sleep: it is waiting on the outside world,
    // and at startup that world is usually this very server, so waiting for it behind `ready()`
    // would deadlock boot behind the work it is waiting for. Parked work stays on the journal;
    // the driver wakes it on its own backoff, and the channel chain keeps its place in order.
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (!(await this.harness.inspect(context)).tasks.some((task) => task.state.kind !== "sleeping")) return;
      if (Date.now() >= deadline) {
        // A chain head parked in sleep leaves everything behind it `waiting`, and a dead outside
        // world can keep that shape forever — booting is worth more than waiting, so the chain
        // and the backoff finish the job while the server already serves.
        console.log("Durable recovery still in flight after 20s; serving anyway — the task chain keeps recovery ahead of new work.");
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  async close(): Promise<void> {
    await this.harness.close(context);
  }

  /**
   * Committed state of one channel conversation: claims, chain tail, session id. A read-only
   * commit is how the ledger side reads documents (document snapshots live inside `tx`).
   */
  async channel(conversationId: ConversationId): Promise<ChannelLedger> {
    const conversation = await this.harness.conversation(this.root, context);
    // Copy inside the commit: the live document overlay settles when the commit does.
    return await conversation!.commit(async (tx) => plain(await tx.doc(Channel, conversationId)), context);
  }

  /**
   * Admit one message: returns its run task, or null when the id is already claimed. The claim,
   * the `gw.inbound` entry, the channel conversation and the chained task all land together.
   */
  async intake(key: string, externalId: string, message: LedgerMessage): Promise<TaskId<RunResult> | null> {
    const conversation = await this.harness.conversation(this.root, context);
    return (await conversation!.commit(
      async (tx) => {
        const conversationId = await this.roomFor(tx, key);
        const channel = await tx.doc(Channel, conversationId);
        if (channel.claimed[externalId]) return null;
        const previous = channel.last;
        await tx.appendEntry(conversationId, {
          kind: "gw.inbound",
          data: { externalId, at: Date.now(), message } satisfies InboundData,
        });
        const task = await tx.createTask(
          this.ompRun,
          { externalId, message, ...(previous === undefined ? {} : { prev: previous }) },
          { ownership: { kind: "conversation" }, conversationId },
        );
        channel.claimed[externalId] = "t:" + task;
        channel.last = task;
        return task;
      },
      context,
    ));
  }

  /**
   * File an unaddressed or historic message: claimed and entered, but no run follows. `at` carries
   * the authoring time from a history row so the projected archive timestamps like the old writer.
   */
  async fileObserved(key: string, externalId: string, message: LedgerMessage, at?: number): Promise<boolean> {
    const conversation = await this.harness.conversation(this.root, context);
    return (await conversation!.commit(
      async (tx) => {
        const conversationId = await this.roomFor(tx, key);
        const channel = await tx.doc(Channel, conversationId);
        if (channel.claimed[externalId]) return false;
        await tx.appendEntry(conversationId, {
          kind: "gw.inbound",
          data: { externalId, at: at ?? Date.now(), message } satisfies InboundData,
        });
        channel.claimed[externalId] = "f";
        return true;
      },
      context,
    ));
  }

  /** The channel conversation for a key, created in the same commit when the key is new. */
  private roomFor(tx: Tx, key: string): Promise<ConversationId> {
    return roomFor(tx, this.root, key);
  }

  /** The committed transcript of one channel, oldest first — every page, never a silent cap. */
  async history(key: string): Promise<ChannelEntry[]> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return [];
    return await allEntries(this.harness, conversationId);
  }

  /** Every channel key the ledger has seen, mapped to its conversation — the view's room list. */
  async rooms(): Promise<Record<string, ConversationId>> {
    const conversation = await this.harness.conversation(this.root, context);
    const rooms = await conversation!.commit(async (tx) => ({ rooms: { ...(await tx.doc(Rooms, this.root)).rooms } }), context);
    return rooms.rooms;
  }

  /** The replay half of a live view: one room's transcript from an opaque cursor, oldest first. */
  async window(key: string, cursor?: Cursor, limit = 100): Promise<EntryWindow> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return { entries: [] };
    return await pageWindow(this.harness, conversationId, cursor, limit);
  }

  /** One archive line derivable from a ledger entry, in canonical filing order. */
  async rows(horizon = 0, key?: string): Promise<ArchiveRow[]> {
    const { rows } = await this.rowsFrom(horizon, key, 0);
    return rows.sort(compareRows);
  }

  /**
   * The derivation behind `rows`: the answer pairing needs the whole window in hand — answers
   * pair with their question's entry, which may sit below any watermark — so `since` filters
   * output by the row's source entry rather than skipping reads, and `after` reports the newest
   * entry scanned so a caller can hand the watermark back on the next call.
   */
  private async rowsFrom(
    horizon: number,
    key: string | undefined,
    since: number,
  ): Promise<{ rows: ArchiveRow[]; after: number }> {
    const out: ArchiveRow[] = [];
    let after = since;
    for (const conversationId of await this.roomIds(key)) {
      const conversation = await this.harness.conversation(conversationId, context);
      const asked = new Map<string, { room: string; id: string }>();
      let cursor: Cursor | undefined;
      for (;;) {
        const page = await conversation!.entries({ order: "ascending" }, 1000, cursor, context);
        for (const entry of page.items) {
          const source = Number(entry.id);
          if (source > after) after = source;
          const fresh = source > since;
          if (entry.kind === "gw.inbound") {
            const data = entry.data as InboundData;
            const where = data.message.thread ?? data.message.room;
            const id = Archive.test(data.message.id) ? data.message.id : data.externalId;
            asked.set(data.externalId, { room: where, id });
            if (fresh && data.at >= horizon)
              out.push({
                room: where,
                id,
                at: data.at,
                author: data.message.author ?? data.message.sender,
                body: data.message.text,
              });
          } else if (entry.kind === "gw.outbound") {
            const data = entry.data as OutboundData;
            const askedFor = asked.get(data.externalId);
            if (fresh && askedFor && data.at >= horizon && data.answer.trim())
              out.push({ room: askedFor.room, id: "a" + askedFor.id, at: data.at, author: "assistant", body: data.answer });
          }
        }
        cursor = page.next;
        if (cursor === undefined) break;
      }
    }
    return { rows: out, after };
  }

  /**
   * Bring the dated Markdown up to what the ledger has committed: every entry the archive has not
   * claimed yet lands through `state.file` — claim first, exactly as a live turn files it — so a
   * half-filled archive is only filled, never doubled. This is now the only filing path for
   * ledger-backed turns: the question lands at intake, the answer at delivery, and each row is
   * stamped with the entry's own commit time, so a rebuild from the journal is byte-identical to
   * what the live process wrote. `key` narrows the sweep to one channel, which keeps the per-turn
   * calls cheap; without it, every room catches up at once.
   */
  async project(state: State, key?: string, since = 0): Promise<{ written: number; present: number; after: number }> {
    if (!state.log || !state.ttl) return { written: 0, present: 0, after: since };
    const sweep = await this.rowsFrom(Date.now() - state.ttl, key, since);
    sweep.rows.sort(compareRows);
    let written = 0;
    let present = 0;
    for (const row of sweep.rows)
      if (state.file(row.room, row.id, row.at, row.author, row.body)) written++;
      else present++;
    return { written, present, after: sweep.after };
  }

  private async roomIds(key?: string): Promise<ConversationId[]> {
    if (key === undefined) return await this.roomIndex();
    const conversationId = await this.roomId(key);
    return conversationId === undefined ? [] : [conversationId];
  }

  /** Every channel conversation the ledger has ever created. */
  private async roomIndex(): Promise<ConversationId[]> {
    const conversation = await this.harness.conversation(this.root, context);
    const rooms = await conversation!.commit(
      async (tx) => ({ ...((await tx.doc(Rooms, this.root)).rooms) }),
      context,
    );
    return [...new Set(Object.values(rooms))];
  }

  /** The channel conversation for a key, undefined while the key has never been seen. */
  async roomId(key: string): Promise<ConversationId | undefined> {
    const conversation = await this.harness.conversation(this.root, context);
    const rooms = await conversation!.commit(
      async (tx) => ({ rooms: { ...(await tx.doc(Rooms, this.root)).rooms } }),
      context,
    );
    return rooms.rooms[key];
  }

  /** Live runs of one channel with the scheduler's own chain state, for order-sensitive handling. */
  async liveRuns(key: string): Promise<LiveRun[]> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return [];
    return (await this.harness.inspect(context)).tasks
      .filter((task) => task.record.conversationId === conversationId)
      .map((task) => ({
        id: Number(task.record.id),
        kind: task.state.kind,
        waitingOn: task.state.kind === "waiting" ? task.state.on.map(Number) : [],
      }));
  }

  /** Abort every live run of one channel; returns how many were still running. */
  async abortChannel(key: string): Promise<number> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return 0;
    const graph = await this.harness.watchTaskGraph(context);
    let stopped = 0;
    try {
      for (const node of Object.values(graph.value.tasks)) {
        if (node.conversationId !== conversationId) continue;
        const outcome = await this.harness.abortTask(node.id, context);
        if (outcome === "marked") stopped++;
      }
    } finally {
      await graph.stop();
    }
    return stopped;
  }

  /** Wait for one admitted message's answer; settles instantly for a finished run. */
  async waitFor(taskId: TaskId<RunResult>): Promise<RunResult | undefined> {
    const settled = await this.harness.waitForTask(taskId, context);
    const outcome = settled.state.outcome;
    return outcome && outcome.status === "completed" ? outcome.result : undefined;
  }
}

// ------------------------------------------------------------- the wish spine //

/**
 * The wish store on the same spine: one submitted wish is one claimed id, one `gw.inbound` entry
 * and one chained task — `announce` posts the queued line, `render` is the GPU turn, `deliver`
 * posts the picture or, for a local front end, states the shelf paths and lands the outputs row.
 * The phase discipline is the messaging one: the outside world first, the commit second, claims
 * as the idempotency probes. A crash between the render and its commit repeats the GPU work —
 * the accepted cost, same as the old worker; a crash after it never re-bills, and a wish that
 * finished while its process died lands its commits before new intake, because `ready()` runs
 * first. The wizard state lives in the same document as the claims, so preview, confirm and
 * redelivery can never disagree about which preview was live.
 */

/** A wish as the ledger stores it: the app's draft body, JSON-safe, no transport handles. */
export type WishBody = JsonObject;

/** What one render produced: the shelf names it left, and a note when it did not produce them. */
export type WishResult = { files: string[]; note?: string; failed: boolean };

export interface WishRunners {
  /** The "queued · position N" line. May repeat after a crash, like the old notifier did. */
  announce(body: WishBody, externalId: string, signal: AbortSignal): Promise<void>;
  /** The GPU turn. Repeating it after a crash is the accepted cost; the model never is. */
  render(body: WishBody, externalId: string, signal: AbortSignal): Promise<WishResult>;
  /** The post — or the local front end's shelf statement. May repeat per answer. */
  post(body: WishBody, result: WishResult, externalId: string, signal: AbortSignal): Promise<void>;
}

type WishInput = { externalId: string; body: WishBody; prev?: number };
type WishCheckpoint =
  | { phase: "admit" }
  | { phase: "announce"; tries?: number }
  | { phase: "render" }
  | { phase: "deliver"; entry: number; files: string[]; note?: string; failed: boolean; tries?: number };

// A refused post is Discord weather, not a verdict: a phase throw faults the task and freezes
// the wish in-process until the next restart, which is worse than the queue's catch-and-fail.
// Sleep on the journal instead and try again — the checkpoint stays at the phase boundary, so
// nothing is claimed that did not happen, and the live view shows the wish waiting, not stuck.
// Three seconds first, doubling to a one-minute cap; the post itself decides when it lands.
function postRetryAt(tries: number): number {
  return Date.now() + Math.min(2 ** tries * 3_000, 60_000);
}
type WishOutput = { externalId: string; at: number; files: string[]; note?: string; failed: boolean };

/** Per-wisher ledger state: claims, the render chain's tail, and the live preview with its code. */
type WishChannel = { claimed: Record<string, string>; last?: number; rev: number; preview?: WishBody };

const Wishes = defineDoc<WishChannel>({
  kind: "gw.wish",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  checkpointWhen: () => false,
  fork: "asOf",
  initial: () => ({ claimed: {}, rev: 0 }),
});

function wishPlain(w: WishChannel): WishChannel {
  return {
    claimed: { ...w.claimed },
    ...(w.last === undefined ? {} : { last: w.last }),
    rev: w.rev,
    // The document value is a live overlay, not clonable by structuredClone; the payload is JSON
    // by contract, so the snapshot is a JSON round-trip — the same copy discipline `plain()` uses.
    ...(w.preview === undefined ? {} : { preview: JSON.parse(JSON.stringify(w.preview)) as WishBody }),
  };
}

function asWishOutput(data: unknown): WishOutput | undefined {
  const d = data as WishOutput | undefined;
  return d && Array.isArray(d.files) ? d : undefined;
}

export class WishLedger {
  private constructor(
    private readonly harness: Harness,
    private readonly root: ConversationId,
    private readonly wishRun: Task<WishInput, WishCheckpoint, WishResult, object>,
  ) {}

  /** Open the wish ledger and its run task for one wish store; nothing runs until `ready()`. */
  static async open(dir: string, runners: WishRunners): Promise<WishLedger> {
    const started: { ledger?: WishLedger } = {};

    const WishRun = defineTask<WishInput, WishCheckpoint, WishResult>({
      name: "gw.wish-run",
      version: 1,
      initial: () => ({ phase: "admit" }),
      phases: {
        // Render order: one GPU at a time, so each wish holds until its wisher store's previous
        // render is terminal — the chain the single-worker loop gave, now written down.
        admit: async (task, runtime, taskContext) => {
          const previous = task.input.prev as TaskId<WishResult> | undefined;
          if (previous !== undefined) {
            const before = await runtime.getTask(previous, taskContext);
            if (before && before.state.status !== "terminal") {
              await runtime.commit(
                () => ({ status: "waiting", checkpoint: { phase: "admit" }, on: [previous], policy: "allSettled" as const }),
                taskContext,
              );
              return;
            }
          }
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "announce" } }), taskContext);
        },
        // The queued line first. A crash between post and claim repeats it, which the notifier
        // always allowed; a crash after it never posts twice on resume.
        announce: async (task, runtime, taskContext) => {
          const { externalId, body } = task.input;
          const ledger = started.ledger!;
          const state = await ledger.channel(task.conversationId);
          if (!state.claimed[`${externalId}:announced`]) {
            const tries = task.state.checkpoint.tries ?? 0;
            try {
              await runners.announce(body, externalId, runtime.signal);
            } catch (e) {
              if (runtime.signal.aborted) throw e; // a stop is not a refusal: leave the phase pending
              if (tries >= 5) {
                // Five refusals and the room is verdict: end the wish before the GPU in exactly
                // the shape a refused render ends it — a failed output entry, the configured
                // fail line through `deliver` — so the wish closes readably and the channel's
                // chain moves on. An unpostable head must not wedge a channel forever.
                await runtime.commit(
                  async (tx) => {
                    const record = await tx.appendEntry(task.conversationId, {
                      kind: "gw.outbound",
                      data: { externalId, at: Date.now(), files: [], note: "The room never heard this wish.", failed: true } satisfies WishOutput,
                    });
                    const doc = await tx.doc(Wishes, task.conversationId);
                    doc.claimed[`${externalId}:rendered`] = "e:" + record.id;
                    return {
                      status: "running",
                      checkpoint: { phase: "deliver", entry: record.id, files: [], note: "The room never heard this wish.", failed: true },
                    };
                  },
                  taskContext,
                );
                return;
              }
              await runtime.sleepUntil(postRetryAt(tries), { phase: "announce", tries: tries + 1 }, taskContext);
              return;
            }
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(Wishes, task.conversationId);
              doc.claimed[`${externalId}:announced`] = "a";
              return { status: "running", checkpoint: { phase: "render" } };
            }, taskContext);
            return;
          }
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "render" } }), taskContext);
        },
        // The outside world first, the commit second: resuming re-runs the GPU, never the ledger.
        render: async (task, runtime, taskContext) => {
          const { externalId, body } = task.input;
          const ledger = started.ledger!;
          const state = await ledger.channel(task.conversationId);
          const done = state.claimed[`${externalId}:rendered`];
          if (done) {
            const past = asWishOutput((await runtime.entry(Number(done.slice(2)) as unknown as EntryId, taskContext))?.data);
            if (past) {
              await runtime.commit(
                () => ({
                  status: "running",
                  checkpoint: {
                    phase: "deliver",
                    entry: Number(done.slice(2)),
                    files: past.files,
                    ...(past.note === undefined ? {} : { note: past.note }),
                    failed: past.failed,
                  },
                }),
                taskContext,
              );
              return;
            }
          }
          const result = await runners.render(body, externalId, runtime.signal);
          await runtime.commit(
            async (tx) => {
              const record = await tx.appendEntry(task.conversationId, {
                kind: "gw.outbound",
                data: {
                  externalId,
                  at: Date.now(),
                  files: result.files,
                  ...(result.note === undefined ? {} : { note: result.note }),
                  failed: result.failed,
                } satisfies WishOutput,
              });
              const doc = await tx.doc(Wishes, task.conversationId);
              doc.claimed[`${externalId}:rendered`] = "e:" + record.id;
              return {
                status: "running",
                checkpoint: {
                  phase: "deliver",
                  entry: record.id,
                  files: result.files,
                  ...(result.note === undefined ? {} : { note: result.note }),
                  failed: result.failed,
                },
              };
            },
            taskContext,
          );
        },
        // Posting repeats are the accepted cost of a crash between commit and post; the GPU never is.
        deliver: async (task, runtime, taskContext) => {
          const checkpoint = task.state.checkpoint;
          try {
            await runners.post(
              task.input.body,
              { files: checkpoint.files, ...(checkpoint.note === undefined ? {} : { note: checkpoint.note }), failed: checkpoint.failed },
              task.input.externalId,
              runtime.signal,
            );
          } catch (e) {
            if (runtime.signal.aborted) throw e; // mid-stop: the owed post resumes from the journal
            const tries = checkpoint.tries ?? 0;
            if (tries >= 5) {
              // Five refusals and the post is verdict: the journal and the shelf keep the paid
              // answer, the wish closes, and the next wish in the channel is not chained behind
              // a dead room forever — the queue never wedged a channel either.
              console.error("Room refused the delivery of @" + task.input.externalId + " five times; closing the wish unposted.");
              await runtime.commit(
                async (tx) => {
                  const doc = await tx.doc(Wishes, task.conversationId);
                  doc.claimed[`${task.input.externalId}:delivered`] = "e:" + checkpoint.entry;
                  return {
                    status: "terminal",
                    outcome: {
                      status: "completed",
                      result: {
                        files: checkpoint.files,
                        ...(checkpoint.note === undefined ? {} : { note: checkpoint.note }),
                        failed: checkpoint.failed,
                      },
                    },
                  };
                },
                taskContext,
              );
              return;
            }
            await runtime.sleepUntil(postRetryAt(tries), { ...checkpoint, tries: tries + 1 }, taskContext);
            return;
          }
          await runtime.commit(
            async (tx) => {
              const doc = await tx.doc(Wishes, task.conversationId);
              doc.claimed[`${task.input.externalId}:delivered`] = "e:" + checkpoint.entry;
              return {
                status: "terminal",
                outcome: {
                  status: "completed",
                  result: {
                    files: checkpoint.files,
                    ...(checkpoint.note === undefined ? {} : { note: checkpoint.note }),
                    failed: checkpoint.failed,
                  },
                },
              };
            },
            taskContext,
          );
        },
      },
      abort: async (_task, runtime, taskContext) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext);
      },
    });

    const registry = createRegistry();
    registry.install(defineExtension({ name: "gw.wishes", tasks: [WishRun] }));
    const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "gw.sqlite")), { models: createModels(), registry }, context);
    const ledger = new WishLedger(harness, (await harness.root(context)).id, WishRun);
    started.ledger = ledger;
    return ledger;
  }

  /** Re-run whatever the last process left mid-wish, landing its commits before new intake.
   *  A task parked in a retry sleep waits for the outside world, not for us: it is left on the
   *  journal, wakes on its backoff, and the channel chain still renders it in order — see
   *  `Ledger.ready`, which shares this rule for the same reason. */
  async ready(): Promise<void> {
    this.harness.resume();
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (!(await this.harness.inspect(context)).tasks.some((task) => task.state.kind !== "sleeping")) return;
      if (Date.now() >= deadline) {
        // A chain head parked in sleep leaves everything behind it `waiting`, and a dead outside
        // world can keep that shape forever — booting is worth more than waiting, so the chain
        // and the backoff finish the job while the server already serves.
        console.log("Durable recovery still in flight after 20s; serving anyway — the task chain keeps recovery ahead of new work.");
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  async close(): Promise<void> {
    await this.harness.close(context);
  }

  /** Committed state of one wisher conversation: claims, chain tail, and the live preview. */
  async channel(conversationId: ConversationId): Promise<WishChannel> {
    const conversation = await this.harness.conversation(this.root, context);
    return await conversation!.commit(async (tx) => wishPlain(await tx.doc(Wishes, conversationId)), context);
  }

  async roomId(key: string): Promise<ConversationId | undefined> {
    const conversation = await this.harness.conversation(this.root, context);
    const rooms = await conversation!.commit(async (tx) => ({ rooms: { ...(await tx.doc(Rooms, this.root)).rooms } }), context);
    return rooms.rooms[key];
  }

  /** Every wisher key the ledger has ever seen, with its conversation — for id-addressed reads. */
  async rooms(): Promise<Record<string, ConversationId>> {
    const conversation = await this.harness.conversation(this.root, context);
    const rooms = await conversation!.commit(async (tx) => ({ rooms: { ...(await tx.doc(Rooms, this.root)).rooms } }), context);
    return rooms.rooms;
  }

  private async read(key: string): Promise<WishChannel | undefined> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return undefined;
    return await this.channel(conversationId);
  }

  /**
   * Store one wisher's live preview, minting its code. Every press replaces through `replace`
   * with the code the last result printed, so a stale button — or a stale MCP call — refuses
   * against this document exactly as it refused against the queue's rev column.
   */
  async preview(key: string, body: WishBody): Promise<number> {
    const conversation = await this.harness.conversation(this.root, context);
    return (await conversation!.commit(
      async (tx) => {
        const conversationId = await roomFor(tx, this.root, key);
        const doc = await tx.doc(Wishes, conversationId);
        doc.preview = JSON.parse(JSON.stringify(body)) as WishBody; // store a plain copy, not the caller's object
        doc.rev++;
        return doc.rev;
      },
      context,
    ));
  }

  async replace(key: string, code: number, body: WishBody): Promise<number | undefined> {
    const conversation = await this.harness.conversation(this.root, context);
    return (await conversation!.commit(
      async (tx) => {
        const conversationId = await this.roomFor(tx, key);
        const doc = await tx.doc(Wishes, conversationId);
        if (!doc.preview || doc.rev !== code) return undefined; // that preview changed
        doc.preview = JSON.parse(JSON.stringify(body)) as WishBody;
        doc.rev++;
        return doc.rev;
      },
      context,
    ));
  }

  async peek(key: string): Promise<{ code: number; body: WishBody } | undefined> {
    const state = await this.read(key);
    return state?.preview === undefined ? undefined : { code: state.rev, body: state.preview };
  }

  /** Drop the live preview: cancel cleared it; confirm consumed it. */
  async drop(key: string): Promise<void> {
    const conversation = await this.harness.conversation(this.root, context);
    await conversation!.commit(
      async (tx) => {
        const conversationId = await this.roomFor(tx, key);
        const doc = await tx.doc(Wishes, conversationId);
        delete doc.preview;
        doc.rev++;
      },
      context,
    );
  }

  private roomFor(tx: Tx, key: string): Promise<ConversationId> {
    return roomFor(tx, this.root, key);
  }

  /**
   * Admit one submitted wish: the claim, the `gw.inbound` entry, the consumption of the preview
   * and the chained render task land in one commit. A replayed id files nothing twice.
   */
  async intake(key: string, externalId: string, body: WishBody): Promise<TaskId<WishResult> | null> {
    const conversation = await this.harness.conversation(this.root, context);
    return (await conversation!.commit(
      async (tx) => {
        const conversationId = await roomFor(tx, this.root, key);
        const doc = await tx.doc(Wishes, conversationId);
        if (doc.claimed[externalId]) return null;
        const previous = doc.last;
        await tx.appendEntry(conversationId, {
          kind: "gw.inbound",
          data: { externalId, at: Date.now(), body: JSON.parse(JSON.stringify(body)) as WishBody },
        });
        const task = await tx.createTask(
          this.wishRun,
          { externalId, body, ...(previous === undefined ? {} : { prev: previous }) },
          { ownership: { kind: "conversation" }, conversationId },
        );
        doc.claimed[externalId] = "t:" + task;
        doc.last = task;
        delete doc.preview;
        return task;
      },
      context,
    ));
  }

  /** Whether an id has been seen at all — the redelivery question the claims table answered. */
  async claimed(key: string, externalId: string): Promise<boolean> {
    return (await this.read(key))?.claimed[externalId] !== undefined;
  }

  /** Write one named claim — the door `/limits` (`:reset`) and other counters knock on. */
  async claim(key: string, tag: string, value: string): Promise<void> {
    const conversation = await this.harness.conversation(this.root, context);
    await conversation!.commit(
      async (tx) => {
        const conversationId = await roomFor(tx, this.root, key);
        const doc = await tx.doc(Wishes, conversationId);
        doc.claimed[tag] = value;
      },
      context,
    );
  }

  /** The committed result of one wish, once its render has landed. */
  async outcome(key: string, externalId: string): Promise<WishOutput | undefined> {
    const state = await this.read(key);
    const entry = state?.claimed[`${externalId}:rendered`];
    if (!entry) return undefined;
    return asWishOutput((await this.entryOf(key, Number(entry.slice(2))))?.data);
  }

  private async entryOf(key: string, id: number): Promise<{ kind: string; data: unknown } | undefined> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return undefined;
    const conversation = await this.harness.conversation(conversationId, context);
    for (let page = await conversation!.entries({ order: "ascending" }, 1000, undefined, context); ; ) {
      const hit = page.items.find((entry) => Number(entry.id) === id);
      if (hit) return { kind: hit.kind, data: hit.data };
      if (page.next === undefined) return undefined;
      page = await conversation!.entries({ order: "ascending" }, 1000, page.next, context);
    }
  }

  /**
   * Cancel one wish: abort its live task, claimed so a resume never reruns it. A finished render
   * is not un-rendered; cancel answers "not yet posted" the way the queue's cancel did.
   */
  async cancel(key: string, externalId: string): Promise<boolean> {
    const state = await this.read(key);
    const claim = state?.claimed[externalId];
    if (claim === undefined || state?.claimed[`${externalId}:delivered`] !== undefined) return false;
    if (claim.startsWith("t:")) {
      const graph = await this.harness.watchTaskGraph(context);
      try {
        const id = Number(claim.slice(2));
        for (const node of Object.values(graph.value.tasks)) if (Number(node.id) === id) await this.harness.abortTask(node.id, context);
      } finally {
        await graph.stop();
      }
    }
    const conversation = await this.harness.conversation(this.root, context);
    await conversation!.commit(
      async (tx) => {
        const conversationId = await this.roomFor(tx, key);
        const doc = await tx.doc(Wishes, conversationId);
        if (doc.claimed[externalId]) doc.claimed[`${externalId}:cancelled`] = "c";
      },
      context,
    );
    return true;
  }

  /** The committed transcript of one wisher, oldest first — every page, never a silent cap. */
  async history(key: string): Promise<ChannelEntry[]> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return [];
    return await allEntries(this.harness, conversationId);
  }

  /** The replay half of a live view: one wisher's transcript from an opaque cursor, oldest first. */
  async window(key: string, cursor?: Cursor, limit = 100): Promise<EntryWindow> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return { entries: [] };
    return await pageWindow(this.harness, conversationId, cursor, limit);
  }

  /**
   * Live wish runs with the scheduler's chain state: position is chain depth, exactly how the
   * queue computed it, now read off the graph. Failed and cancelled reads come from the claims.
   */
  async live(
    key: string,
  ): Promise<{ id: number; externalId: string; kind: LiveRun["kind"]; waitingOn: number[]; position: number }[]> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return [];
    const mine = (await this.harness.inspect(context)).tasks
      .filter((task) => task.record.conversationId === conversationId)
      .sort((a, b) => Number(a.record.id) - Number(b.record.id));
    return mine.map((task, index) => ({
      id: Number(task.record.id),
      externalId: String((task.record.input as WishInput | undefined)?.externalId ?? ""),
      kind: task.state.kind,
      waitingOn: task.state.kind === "waiting" ? task.state.on.map(Number) : [],
      position: index + 1,
    }));
  }

  /** Wait for one admitted wish to render and post; settles instantly for a finished run. */
  async waitFor(taskId: TaskId<WishResult>): Promise<WishResult | undefined> {
    const settled = await this.harness.waitForTask(taskId, context);
    const outcome = settled.state.outcome;
    return outcome && outcome.status === "completed" ? outcome.result : undefined;
  }
}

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
import type { ConversationId, Cursor, EntryId, Task, TaskId, Tx } from "@earendil-works/pi-durable";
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
    await this.harness.waitForIdle(context);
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
  private async roomFor(tx: Tx, key: string): Promise<ConversationId> {
    const rooms = await tx.doc(Rooms, this.root);
    const known = rooms.rooms[key];
    if (known !== undefined) return known;
    const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
    rooms.rooms[key] = created.id;
    return created.id;
  }

  /** The committed transcript of one channel, oldest first. */
  async history(key: string): Promise<ChannelEntry[]> {
    const conversationId = await this.roomId(key);
    if (conversationId === undefined) return [];
    const channel = await this.harness.conversation(conversationId, context);
    const page = await channel!.entries({ order: "ascending" }, 1000, undefined, context);
    return page.items.map((entry) => ({ kind: entry.kind, data: entry.data }));
  }

  /** One archive line derivable from a ledger entry: the tuple `state.file` claims and writes. */
  async rows(horizon = 0): Promise<ArchiveRow[]> {
    const out: ArchiveRow[] = [];
    for (const conversationId of await this.roomIndex()) {
      const conversation = await this.harness.conversation(conversationId, context);
      const asked = new Map<string, { room: string; id: string }>();
      let cursor: Cursor | undefined;
      for (;;) {
        const page = await conversation!.entries({ order: "ascending" }, 1000, cursor, context);
        for (const entry of page.items) {
          if (entry.kind === "gw.inbound") {
            const data = entry.data as InboundData;
            const where = data.message.thread ?? data.message.room;
            const id = Archive.test(data.message.id) ? data.message.id : data.externalId;
            asked.set(data.externalId, { room: where, id });
            if (data.at >= horizon)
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
            if (askedFor && data.at >= horizon && data.answer.trim())
              out.push({ room: askedFor.room, id: "a" + askedFor.id, at: data.at, author: "assistant", body: data.answer });
          }
        }
        cursor = page.next;
        if (cursor === undefined) break;
      }
    }
    return out;
  }

  /**
   * Bring the dated Markdown up to what the ledger has committed: every entry the archive has not
   * claimed yet lands through `state.file` — claim first, exactly as a live turn files it — so a
   * half-filled archive is only filled, never doubled. While intake dual-writes, a run of this
   * after `ready()` finds nothing to write; when that holds across restarts, the entries are the
   * source and the `logs` claim table can retire.
   */
  async project(state: State): Promise<{ written: number; present: number }> {
    if (!state.log || !state.ttl) return { written: 0, present: 0 };
    let written = 0;
    let present = 0;
    for (const row of await this.rows(Date.now() - state.ttl))
      if (state.file(row.room, row.id, row.at, row.author, row.body)) written++;
      else present++;
    return { written, present };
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

  /** Wait for one admitted message's answer; settles instantly for an already-finished run. */
  async waitFor(taskId: TaskId<RunResult>): Promise<RunResult | undefined> {
    const settled = await this.harness.waitForTask(taskId, context);
    const outcome = settled.state.outcome;
    return outcome && outcome.status === "completed" ? outcome.result : undefined;
  }
}

import type { Run } from "./agent.ts";
import { digest } from "./launch.ts";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Ledger, LedgerMessage, LedgerRunners, TurnResult } from "./dura.ts";
import { marker, transcriptRoute } from "./dura.ts";
import type { Steering } from "./rpc.ts";
import { session, visible } from "./sessions.ts";
import { commandAccess } from "./commands.ts";
import type { Pairing } from "./pairing.ts";
import { admitted, routed, conversation, needsGate, secret, type Agent } from "./config.ts";
import { classify } from "./gate.ts";
import type { Media, Message, Transport } from "./platform.ts";
import type { State } from "./state.ts";

export function* split(text: string) {
  for (let i = 0; i < text.length; ) {
    let end = Math.min(i + 1900, text.length);
    if (end < text.length) {
      if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
      const line = text.lastIndexOf("\n", end - 1);
      if (line > i + 900) end = line + 1;
    }
    const piece = text.slice(i, end);
    if (piece.trim()) yield piece;
    i = end;
  }
}

/** Housekeeping and mute-recording failures carry prose, never a credential, and the reason is what
 * an operator needs before deciding which of the two ways to fix it. */
function reason(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** Stable claim id for one message: room scope, transport id, sender — the shape `state.ts` uses. */
export function externalId(where: string, id: string, sender: string) {
  return digest(where, id, sender);
}

/** Drop the ephemeral interaction handle before a message enters the durable ledger. */
function ledgerize(m: Message): LedgerMessage {
  const { respond: _respond, ...stored } = m;
  return stored;
}

function unledgerize(stored: LedgerMessage): Message {
  return { ...stored };
}

type Answered = {
  m: Message;
  text: string;
  media?: Media;
  recovered?: boolean;
  session?: string;
};

export class Gateway {
  private queue: Message[] = [];
  private active = new Map<Promise<void>, {
    keys: string[];
    cancel: AbortController;
    sender: string;
    steering: Steering;
  }>();
  private stop = new AbortController();
  private count = 0;
  private ledger: Ledger | undefined;
  // Durable-mode bookkeeping: admitted messages waiting for their task, and the prepared copy
  // delivery should use. In-memory on purpose: a crash replays intake and re-prepares.
  private awaiting = new Map<string, { m: Message; sender: string }>();
  private prepared = new Map<string, { m: Message; sender: string }>();
  // Per-room projection watermarks: the newest journal entry already swept for filing. In
  // memory only on purpose — a restart re-walks the TTL window once, and the archive's own
  // claim makes the re-walk free. Sweeps themselves chain onto this promise, one per store.
  private filed = new Map<string, number>();
  private sweeping: Promise<void> = Promise.resolve();
  private pendingSenders = new Map<string, number>();
  private pendingTotal = 0;
  constructor(
    private p: Agent,
    private io: Transport,
    private state: State,
    private run: Run,
    private gate: typeof classify = classify,
    private pairing?: Pairing,
    // Whether another service on this machine currently holds the model this profile answers from.
    // Injected, because a connector that serves one box without a GPU handoff has no reason to ask.
    private renderHeld: () => boolean = () => false,
  ) {}

  /**
   * The live view's read door: GET /transcript over a private unix socket beside the store. A
   * reader pages any room from any cursor without opening a second harness on the journal — the
   * owning process answers for it — and `?room=` with no value lists what it can page. The
   * committed entries carry each answer's OMP session id, so a client that wants the model's own
   * live view follows that id into Tern rather than re-rendering the turn here. The socket is
   * recreated on every start: an unclean exit may leave the file behind, and a stale one would
   * refuse the bind — but `Ledger.open` already refused a second owner before we get here, so
   * nothing live can be holding the path.
   */
  async openView(): Promise<{ stop: () => void }> {
    const ledger = this.ledger;
    if (!ledger) throw new Error("No ledger attached");
    const socketPath = join(this.state.dir, "view.sock");
    if (existsSync(socketPath)) rmSync(socketPath); // a dead server's socket file would refuse the bind
    const server = Bun.serve({
      unix: socketPath,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/transcript") return await transcriptRoute(ledger, url);
        return new Response("not found", { status: 404 });
      },
    });
    return { stop: () => server.stop(true) };
  }

  /** Attach the durable ledger; from this point intake claims there, and runs are durable tasks. */
  attachLedger(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Where a message's durable conversation lives: the same key that serializes its turns. */
  private ledgerKey(m: Message) {
    return conversation(m, this.p);
  }

  private claimId(m: Message) {
    return externalId(digest(m.guild, m.room, m.thread), m.id, m.sender);
  }

  private keys(m: Message) {
    if (this.p.kind === "discord-public") return [m.sender];
    if (this.p.kind === "personal" && this.p.messaging && /^\/bg\s+\S/i.test(m.text.trimStart()))
      return [this.backgroundKey(m)];
    const keys = [conversation(m, this.p)];
    if (this.p.kind === "personal" && this.p.transport.type === "discord" && m.route?.startThread)
      keys.push(conversation({ ...m, thread: m.id }, this.p));
    return keys;
  }

  private backgroundKey(m: Message) {
    return JSON.stringify(["background", conversation(m, this.p), m.sender]);
  }

  private async note(m: Message, text: string) {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(10000)]);
    await this.io.send(m, text, signal).catch(() => {});
  }

  receive = async (m: Message) => {
    if (this.stop.signal.aborted || !routed(this.p, m) || this.state.blocked(m)) return;
    const policy = this.p.kind === "personal" && this.p.messaging;
    if (!admitted(this.p, m) && !(policy && m.direct && this.pairing?.allowed(m.sender))) {
      if (!policy || !m.direct || !this.pairing || policy.unauthorized_dm_behavior === "ignore") return;
      const code = this.pairing.request(m.sender, policy.unauthorized_dm_behavior);
      if (!code) return;
      return this.note(
        m,
        code === "decline"
          ? policy.unauthorized_dm_decline_message ||
              "This bot is private. Contact its owner to request access."
          : "Pairing code: " +
              code +
              ". Share it privately with the operator for approval. Expires in one hour.",
      );
    }
    if (++this.count % 64 === 0) this.state.prune();
    if (this.p.kind === "personal" && policy && !commandAccess(this.p, m).allows(m.text)) {
      if (!this.state.claim(m)) return;
      return this.note(m, "This command requires permission in this chat. See /help.");
    }
    if (policy && m.text.trim().toLowerCase() === "/stop") {
      if (!this.state.claim(m)) return;
      const key = conversation(m, this.p);
      const background = this.backgroundKey(m);
      let cancelled = false;
      for (const entry of this.active.values())
        if (entry.keys.includes(key) || entry.keys.includes(background)) {
          entry.cancel.abort();
          cancelled = true;
        }
      if (this.ledger) {
        // Durable mode: queued turns live as waiting tasks, not in this process's queue.
        cancelled = (await this.ledger.abortChannel(key)) > 0 || cancelled;
      }
      const before = this.queue.length;
      this.queue = this.queue.filter((q) => {
        const keys = this.keys(q);
        if (!keys.includes(key) && !keys.includes(background)) return true;
        if (q.respond) void this.note(q, "Stopped.");
        return false;
      });
      return this.note(m, cancelled || before !== this.queue.length ? "Stopped." : "Nothing running.");
    }
    if (this.ledger) {
      if (this.pendingTotal >= 64 || (this.pendingSenders.get(m.sender) ?? 0) >= 4) return;
      const taskId = await this.ledger.intake(this.ledgerKey(m), this.claimId(m), ledgerize(m));
      if (taskId === null) return; // replayed backlog: claimed, entered, and answered already
      // The journal is the only claim now, and the question files from its own entry — stamped
      // by the commit, not a second clock — before the task runs, so the room's history is
      // already whole when the next message asks about it. A lost filing lands on the next
      // projection; none of this may hold up admission.
      void this.projectRoom(this.ledgerKey(m));
      this.awaiting.set(this.claimId(m), { m, sender: m.sender });
      this.pendingTotal++;
      this.pendingSenders.set(m.sender, (this.pendingSenders.get(m.sender) ?? 0) + 1);
      return true;
    }
    if (this.queue.length >= 64 || this.queue.filter((q) => q.sender === m.sender).length >= 4) return;
    if (!this.state.claim(m)) return;
    if (policy && this.p.kind === "personal" && (!this.p.gate || !needsGate(this.p, m))) {
      const text = m.text.trim();
      const explicit = /^\/steer\s+([\s\S]+)$/i.exec(text);
      const mode = explicit ? "steer" : text.startsWith("/") ? "queue" : policy.busy_input_mode;
      if (mode !== "queue" && !m.route?.startThread) {
        const key = conversation(m, this.p);
        const running = [...this.active.values()].find((job) =>
          job.sender === m.sender && job.keys.includes(key) && !job.cancel.signal.aborted && job.steering.send);
        if (running && mode === "interrupt" && commandAccess(this.p, m).allows("/stop")) {
          running.cancel.abort();
        } else if (running && mode === "steer" && commandAccess(this.p, m).allows("/steer")) {
          const ack = running.steering.send?.(explicit?.[1] ?? text);
          if (ack) {
            const accepted = await ack;
            if (!accepted || explicit || m.respond)
              await this.note(m, accepted ? "Guidance sent." : "Couldn't confirm guidance. Check the reply before resending.");
            return true;
          }
        }
      }
    }
    this.queue.push(m);
    this.pump();
    return true;
  };

  private pump() {
    while (!this.stop.signal.aborted && this.active.size < this.p.concurrency) {
      const busy = new Set([...this.active.values()].flatMap((entry) => entry.keys));
      const index = this.queue.findIndex((m) => this.keys(m).every((key) => !busy.has(key)));
      if (index < 0) return;
      const m = this.queue.splice(index, 1)[0]!;
      const cancel = new AbortController();
      const steering: Steering = {};
      const task = this.turn(m, cancel.signal, steering)
        .catch(() => console.error("Turn failed; not replaying"))
        .finally(() => {
          this.active.delete(task);
          this.pump();
        });
      this.active.set(task, { keys: this.keys(m), cancel, sender: m.sender, steering });
    }
  }

  /**
   * Everything between the gate and an answer, shared by the in-process pump and the durable task:
   * render handoff, classification, limits, session config, the OMP turn. Returns the prepared
   * message and visible text, or undefined when the path stayed silent (declined, muted, held).
   */
  private async answered(
    m: Message,
    cancel: AbortSignal,
    steering: Steering,
    externalIdForTurn?: string,
    onPrepared?: () => void,
    scope?: AbortSignal,
  ): Promise<Answered | undefined> {
    const deadline = AbortSignal.timeout(this.p.timeout * 1000);
    // `scope` is the durable task's own abort: the ledger's close must be able to stop a turn even
    // though neither the gateway nor the user has stopped — `Harness.close` waits for it unconditionally.
    const signal = AbortSignal.any([deadline, cancel, this.stop.signal, ...(scope ? [scope] : [])]);
    let timedOut = false;
    const expire = () => {
      if (this.stop.signal.aborted || cancel.aborted) return;
      timedOut = true;
      this.queue = this.queue.filter((q) => q.sender !== m.sender);
      try {
        this.state.block(m, Date.now() + this.p.cooldown * 1000);
      } catch (e) {
        console.error("Cannot record the mute; stopping " + this.p.id + ": " + reason(e));
        this.stop.abort();
      }
    };
    deadline.addEventListener("abort", expire, { once: true });
    try {
      // A second service on this machine may have taken the model this profile answers from — the wish
      // bot stops it for the length of a render. Asking it anything in that window can only fail, so
      // the person is told, the request is kept, and the same words from the same person are not said
      // back twice. Nothing waits in a queue: a follow-up is the whole of what is asked of them. The
      // gate is behind this because it would ask that same absent model too.
      if (this.p.kind === "discord-public" && this.p.renderBusy && this.renderHeld()) {
        this.queue = this.queue.filter((q) => q.sender !== m.sender);
        if (this.state.keep(m)) await this.note(m, this.p.renderBusy);
        return;
      }
      const personal = this.p.kind === "personal" ? this.p : undefined;
      const gated = !personal || needsGate(personal, m);
      const decision = gated ? await this.gate(this.p.gate, m.text, secret, signal) : "";
      signal.throwIfAborted();
      if (decision === null) {
        // Keep a declined prompt out of a future restart's backlog, without saving its text.
        if (this.state.log) this.state.logged(m.thread ?? m.room, m.id, Date.now());
        if (m.respond) await this.note(m, "This request was declined.");
        return;
      }
      const nudge = typeof decision !== "string" && !!personal;
      const tone = typeof decision === "string" ? decision : decision.nudge;
      const effective = personal && {
        ...personal,
        access: nudge ? "chat" as const : (gated && personal.gatedAccess) || personal.access,
      };
      const limit = this.p.kind === "discord-public" ? this.p.limit : undefined;
      if (limit) {
        // A held sender is muted at intake, so the 🐢 lands once per window, never per message.
        if (this.state.hold(m, limit.minutes * 60000, limit.maxPerWindow)) {
          this.queue = this.queue.filter((q) => q.sender !== m.sender);
          const notify = AbortSignal.any([this.stop.signal, AbortSignal.timeout(5000)]);
          if (this.io.react) await this.io.react(m, "🐢", notify).catch(() => {});
          else await this.note(m, "🐢 One at a time. Please wait before asking again.");
          return;
        }
        this.state.turn(m);
      }
      const original = m.text;
      const controlled = this.p.kind === "personal" && this.p.messaging;
      if (personal?.gate && gated && m.route?.stopAtBot) {
        const { stopAtBot: _, ...route } = m.route;
        m = { ...m, route };
      }
      if (this.io.prepare && !(controlled && original.trimStart().startsWith("/"))) {
        m = await this.io.prepare(m, signal);
        signal.throwIfAborted();
        onPrepared?.();
      }
      const cfg = nudge
        ? { ephemeral: true, model: personal?.model, generation: 0, speaker: undefined, silence: false, command: undefined }
        : effective?.messaging
          ? session(this.state.db, effective, m, original)
          : undefined;
      // Backfill is prompt context, not part of the author's current archive entry. Durable mode
      // files the question from its ledger entry at intake; filing it here too would race the
      // journal's stamp, so this direct path is only the queue path's writer.
      if (!this.ledger) this.state.record({ ...m, text: original });
      const result: { text: string; media?: Media; recovered?: boolean; session?: string } = typeof cfg === "string"
        ? { text: cfg }
        : await this.run(
            m,
            tone,
            signal,
            cfg,
            effective,
            cfg && !cfg.ephemeral && !cfg.command && !m.route?.startThread ? steering : undefined,
            externalIdForTurn === undefined ? undefined : { marker: marker(externalIdForTurn) },
          );
      signal.throwIfAborted();
      deadline.removeEventListener("abort", expire);
      const text = cfg && typeof cfg !== "string" ? visible(result.text, cfg.silence) : result.text;
      return {
        m,
        text,
        ...(result.media ? { media: result.media } : {}),
        ...(result.recovered ? { recovered: true } : {}),
        ...(result.session ? { session: result.session } : {}),
      };
    } catch (e) {
      if (this.stop.signal.aborted) return;
      const aborted = signal.aborted;
      if (!aborted) {
        console.error("Gate, agent or delivery failed; not replaying");
        throw e;
      }
      const notify = AbortSignal.any([this.stop.signal, AbortSignal.timeout(5000)]);
      if (m.respond) await this.note(m, cancel.aborted ? "Stopped." : timedOut ? "🐢 Timed out." : "Command failed.");
      else if (cancel.aborted) return;
      else if (timedOut) {
        if (this.io.react) await this.io.react(m, "🐢", notify);
        else await this.io.send(m, "🐢 Timed out. Please wait before asking again.", notify);
      }
      return;
    } finally {
      deadline.removeEventListener("abort", expire);
    }
  }

  /** Send one committed answer: chunked, bounded, and the archive records it under a<id>. */
  private async send(m: Message, text: string, signal: AbortSignal) {
    let chunkIndex = 0;
    for (const chunk of split(text)) {
      signal.throwIfAborted();
      await this.io.send({ ...m, chunkIndex: chunkIndex++ }, chunk, signal);
    }
  }

  /** The in-process turn: answered, then delivered, with the interaction lifecycle closed. */
  private async turn(m: Message, cancel: AbortSignal, steering: Steering) {
    let ok = false;
    let prepared = false;
    try {
      const out = await this.answered(m, cancel, steering, undefined, () => (prepared = true));
      if (!out) return;
      const delivery = AbortSignal.any([this.stop.signal, cancel, AbortSignal.timeout(60000)]);
      await this.send(out.m, out.text, delivery);
      this.state.record(out.m, out.text);
      const media = out.media;
      if (media && (media.cards.length || media.images.size)) await this.io.publish?.(out.m, media, delivery);
      ok = true;
    } catch {
      if (this.stop.signal.aborted) return;
      const stopped = cancel.aborted;
      if (m.respond) return this.note(m, stopped ? "Stopped." : "Command failed.");
      if (stopped) return;
      console.error("Turn failed; not replaying");
    } finally {
      if (prepared && this.io.finish && !this.stop.signal.aborted)
        await this
          .io
          .finish(m, ok, AbortSignal.any([this.stop.signal, AbortSignal.timeout(5000)]))
          .catch(() => {});
    }
  }

  /** File one channel from its journal, advancing that room's watermark when the sweep lands. */
  private projectRoom(key: string): Promise<void> {
    const ledger = this.ledger;
    if (!ledger) return Promise.resolve();
    // One sweep at a time per store: a day file is fed by every conversation, and canonical
    // row order only means the rebuild matches the live bytes if appends cannot interleave —
    // B's intake sweep racing A's delivery sweep would not. Chaining also stops two sweeps of
    // one room from scanning the same journal twice and racing the claim table.
    const step = this.sweeping
      .then(async () => {
        const swept = await ledger.project(this.state, key, this.filed.get(key) ?? 0);
        if (swept.after > (this.filed.get(key) ?? 0)) this.filed.set(key, swept.after);
      })
      .catch(() => {}); // the archive may lag; the next sweep or the startup catch-up files it
    this.sweeping = step;
    return step;
  }

  /**
   * The durable task's work, wired to `Ledger.open`: `turn` answers once (a resumed task probes
   * OMP's transcript first), `deliver` posts the committed text and may run again after a crash.
   */
  runners(): LedgerRunners {
    return {
      turn: async (stored, external, signal) => {
        const waiting = this.awaiting.get(external) ?? this.prepared.get(external);
        this.awaiting.delete(external);
        const m = waiting?.m ?? unledgerize(stored);
        const sender = waiting?.sender ?? m.sender;
        const cancel = new AbortController();
        const steering: Steering = {};
        const job = this.answered(m, cancel.signal, steering, external, undefined, signal);
        // Register the live run under a promise handle so /stop and steering find it unchanged.
        const handle = job.then(() => {});
        this.active.set(handle, { keys: this.keys(m), cancel, sender, steering });
        let out: Answered | undefined;
        try {
          out = await job;
        } finally {
          this.active.delete(handle);
        }
        // A ledger close interrupts the turn without an answer; committing "nothing" then would
        // seal an empty reply. Leave the phase pending so the next process reruns (and probes).
        if (signal.aborted) throw signal.reason ?? new Error("Ledger stopped mid-turn");
        if (!out) return { text: "" };
        this.prepared.set(external, { m: out.m, sender });
        // Media is published inside the turn phase: publishing is not replayable, text delivery is.
        const media = out.media;
        if (media && (media.cards.length || media.images.size)) {
          const publish = AbortSignal.any([this.stop.signal, AbortSignal.timeout(60000)]);
          await this.io.publish?.(out.m, media, publish).catch(() => {});
        }
        const result: TurnResult = { text: out.text };
        if (out.recovered) result.recovered = true;
        if (out.session) result.session = out.session;
        return result;
      },
      deliver: async (stored, text, _media, external, signal) => {
        const ready = this.prepared.get(external);
        this.prepared.delete(external);
        const m = ready?.m ?? unledgerize(stored);
        const delivery = AbortSignal.any([this.stop.signal, signal, AbortSignal.timeout(60000)]);
        try {
          if (text) await this.send(m, text, delivery);
          // The answer files from its committed entry: same stamp a rebuild from the journal
          // would write, so catch-up is byte-identical, never an echo with a new clock.
          void this.projectRoom(this.ledgerKey(m));
        } finally {
          const left = (this.pendingSenders.get(ready?.sender ?? m.sender) ?? 1) - 1;
          this.pendingSenders.set(ready?.sender ?? m.sender, left > 0 ? left : 0);
          this.pendingTotal = Math.max(0, this.pendingTotal - 1);
          if (this.io.finish && !this.stop.signal.aborted)
            await this
              .io
              .finish(m, !!text, AbortSignal.any([this.stop.signal, AbortSignal.timeout(5000)]))
              .catch(() => {});
        }
      },
    };
  }

  async idle() {
    while (this.active.size) await Promise.allSettled(this.active.keys());
  }

  /**
   * A log can lag after downtime. Read each room's backlog from the connector once before listening,
   * newest page first, and stop at the first page with nothing new, at the retention horizon, or after
   * five pages. A failure leaves the log partial, never a connector that will not start.
   */
  private async catchUp(signal: AbortSignal) {
    if (!this.io.history || this.p.kind !== "discord-public" || !this.state.log) return;
    const horizon = Date.now() - this.state.ttl;
    for (const room of this.p.rooms) {
      let before: string | undefined;
      for (let page = 0; page < 5 && !signal.aborted; page++) {
        const batch = await this.io.history(room, before, signal).catch(() => undefined);
        if (!batch) break;
        const { rows } = batch;
        let fresh = 0;
        let eligible = 0;
        for (const row of rows) {
          if (this.p.allow && (!row.sender || !this.p.allow.includes(row.sender))) continue;
          eligible++;
          const at = row.at;
          const claim = this.ledger
            ? (await this.ledger.fileObserved(
                "history:" + digest(room),
                externalId(digest(undefined, room, undefined), row.id, row.sender ?? ""),
                {
                  id: row.id,
                  room,
                  sender: row.sender ?? "",
                  text: row.body,
                  direct: false,
                  addressed: false,
                  ...(row.author === undefined ? {} : { author: row.author }),
                },
                at,
              )) && this.state.file(room, row.id, at, row.author, row.body)
            : this.state.file(room, row.id, at, row.author, row.body);
          if (at > horizon && claim) fresh++;
        }
        if (!batch.before || batch.before === before || (eligible && !fresh) ||
            rows.some((row) => row.at <= horizon)) break;
        before = batch.before;
      }
    }
  }

  async listen(signal: AbortSignal) {
    const scope = AbortSignal.any([signal, this.stop.signal]);
    const halt = () => this.stop.abort();
    signal.addEventListener("abort", halt, { once: true });
    const prune = setInterval(() => {
      try {
        this.state.prune();
      } catch (e) {
        console.error("State housekeeping failed; stopping " + this.p.id + ": " + reason(e));
        halt();
      }
    }, 3600000);
    let view: { stop: () => void } | undefined;
    try {
      scope.throwIfAborted();
      if (this.ledger) {
        // Durable startup order: unfinished turns commit first, the archive projection fills what
        // a gap or a crash left unfiled, then the connector backlog catches up.
        await this.ledger.ready();
        const projected = await this.ledger.project(this.state);
        if (projected.written)
          console.error("Archive caught up " + projected.written + " entries from the ledger");
        // The view only opens once the journal is settled: a reader never sees a half-recovered room.
        view = await this.openView();
      }
      await this.catchUp(scope);
      const observe = this.p.kind === "discord-public" && this.p.discord.messageContent && this.state.log
        ? (m: Message) => {
            if (scope.aborted || m.direct || m.addressed || !admitted(this.p, { ...m, addressed: true })) return;
            if (this.state.blocked(m)) return;
            const key = this.ledgerKey(m);
            if (this.ledger)
              void this.ledger
                .fileObserved(key, this.claimId(m), ledgerize(m))
                .then(async (filed) => filed && (await this.projectRoom(key)));
            else this.state.record(m);
          }
        : undefined;
      await this.io.listen(this.receive, scope, observe);

      if (!signal.aborted) throw new Error("Unexpected connector stop");
    } finally {
      view?.stop(); // readers lose the door before the journal does
      clearInterval(prune);
      signal.removeEventListener("abort", halt);
      halt();
      this.queue = [];
      await this.idle();
      if (this.ledger) await this.ledger.close().catch(() => {});
      this.state.close();
      this.pairing?.close();
    }
  }
}

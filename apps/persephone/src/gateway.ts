import type { Run } from "./agent.ts";
import type { Steering } from "./rpc.ts";
import { session, visible } from "./sessions.ts";
import { commandAccess } from "./commands.ts";
import type { Pairing } from "./pairing.ts";
import { admitted, routed, conversation, needsGate, secret, type Agent } from "./config.ts";
import { classify } from "./gate.ts";
import type { Message, Transport } from "./platform.ts";
import type { State } from "./state.ts";
import {
  beginRequest,
  configureTelemetry,
  isTelemetryEnabled,
  markStopping,
  messageLabel,
  messageSummary,
  touchTelemetry,
  type FinishedStatus,
} from "./telemetry.ts";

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
    telemetryDir?: string,
  ) {
    configureTelemetry({ id: p.id, kind: p.kind, model: p.model }, telemetryDir);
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
      const before = this.queue.length;
      this.queue = this.queue.filter((q) => {
        const keys = this.keys(q);
        if (!keys.includes(key) && !keys.includes(background)) return true;
        if (q.respond) void this.note(q, "Stopped.");
        return false;
      });
      return this.note(m, cancelled || before !== this.queue.length ? "Stopped." : "Nothing running.");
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

  private async turn(m: Message, cancel: AbortSignal, steering: Steering) {
    const request = beginRequest({
      source: "message",
      label: messageLabel(m.text),
      sender: m.author,
      room: m.thread ?? m.room,
      summary: messageSummary(m.text),
    });
    let outcome: FinishedStatus = "failed";
    let outcomeDetail: string | undefined;
    const deadline = AbortSignal.timeout(this.p.timeout * 1000);
    const signal = AbortSignal.any([deadline, cancel, this.stop.signal]);
    let prepared = false;
    let ok = false;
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
        outcome = "deferred";
        return;
      }
      const personal = this.p.kind === "personal" ? this.p : undefined;
      const gated = !personal || needsGate(personal, m);
      const decision = gated ? await this.gate(this.p.gate, m.text, secret, signal) : "";
      signal.throwIfAborted();
      if (decision === null) {
        // Keep a declined prompt out of a future restart's backlog, without saving its text.
        if (this.state.log) this.state.logged(m.thread ?? m.room, m.id, Date.now());
        outcome = "declined";
        return m.respond ? this.note(m, "This request was declined.") : undefined;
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
          outcome = "rate_limited";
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
        prepared = true;
      }
      const cfg = nudge
        ? { ephemeral: true, model: personal?.model, generation: 0, speaker: undefined, silence: false, command: undefined }
        : effective?.messaging
          ? session(this.state.db, effective, m, original)
          : undefined;
      // Backfill is prompt context, not part of the author's current archive entry.
      this.state.record({ ...m, text: original });
      const result = typeof cfg === "string"
        ? { text: cfg, media: undefined }
        : await this.run(m, tone, signal, cfg, effective,
            cfg && !cfg.ephemeral && !cfg.command && !m.route?.startThread ? steering : undefined);
      signal.throwIfAborted();
      const text = cfg && typeof cfg !== "string" ? visible(result.text, cfg.silence) : result.text;
      deadline.removeEventListener("abort", expire);
      const delivery = AbortSignal.any([this.stop.signal, cancel, AbortSignal.timeout(60000)]);
      let chunkIndex = 0;
      for (const chunk of split(text)) {
        delivery.throwIfAborted();
        await this.io.send({ ...m, chunkIndex: chunkIndex++ }, chunk, delivery);
      }
      this.state.record(m, text);
      const media = result.media;
      if (media && (media.cards.length || media.images.size)) await this.io.publish?.(m, media, delivery);
      ok = true;
      outcome = "completed";
    } catch {
      outcome = this.stop.signal.aborted || cancel.aborted ? "stopped" : "failed";
      if (timedOut) outcomeDetail = "Timed out";
      if (this.stop.signal.aborted) return;
      if (m.respond)
        return this.note(m, cancel.aborted ? "Stopped." : timedOut ? "🐢 Timed out." : "Command failed.");
      if (cancel.aborted) return;
      if (!timedOut) {
        console.error("Gate, agent or delivery failed; not replaying");
        return;
      }
      const notify = AbortSignal.any([this.stop.signal, AbortSignal.timeout(5000)]);
      if (this.io.react) await this.io.react(m, "🐢", notify);
      else await this.io.send(m, "🐢 Timed out. Please wait before asking again.", notify);
    } finally {
      request.finish(outcome, outcomeDetail);
      deadline.removeEventListener("abort", expire);
      if (prepared && this.io.finish && !this.stop.signal.aborted)
        await this.io
          .finish(m, ok, AbortSignal.any([this.stop.signal, AbortSignal.timeout(5000)]))
          .catch(() => {});
    }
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
          if (row.at > horizon && this.state.file(room, row.id, row.at, row.author, row.body)) fresh++;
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
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    if (isTelemetryEnabled()) {
      touchTelemetry();
      heartbeat = setInterval(() => touchTelemetry(), 5000);
    }
    const prune = setInterval(() => {
      try {
        this.state.prune();
      } catch (e) {
        console.error("State housekeeping failed; stopping " + this.p.id + ": " + reason(e));
        halt();
      }
    }, 3600000);
    try {
      scope.throwIfAborted();
      await this.catchUp(scope);
      const observe = this.p.kind === "discord-public" && this.p.discord.messageContent && this.state.log
        ? (m: Message) => {
            if (scope.aborted || m.direct || m.addressed || !admitted(this.p, { ...m, addressed: true })) return;
            if (!this.state.blocked(m)) this.state.record(m);
          }
        : undefined;
      await this.io.listen(this.receive, scope, observe);

      if (!signal.aborted) throw new Error("Unexpected connector stop");
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      clearInterval(prune);
      signal.removeEventListener("abort", halt);
      halt();
      this.queue = [];
      await this.idle();
      markStopping();
      this.state.close();
      this.pairing?.close();
    }
  }
}

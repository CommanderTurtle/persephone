/**
 * The wish store on the durable spine, wearing the queue's face.
 *
 * `LedgerWish` answers exactly the questions `Queue` answered — create, edit, active, submit,
 * position, weekly, published — but every answer comes from the `WishLedger`: one claim, one
 * `gw.inbound` entry and one chained task per wish, with the live preview living in the same
 * document the claims live in. Nothing here imports the SDK; the seam stays `dura.ts`.
 *
 * `ledgerRunners` is the other half: the same GPU turn `run()` performed, split along the
 * ledger's phases — announce posts the queued line, render spends the GPU and leaves the shelf
 * files, deliver posts the picture (or the failure line). `say` is the one door to the room, so
 * a Discord render and a local `mcp:` render run the identical task with only that door changed.
 */
import { join } from "node:path";
import { readFileSync } from "node:fs";
import {
  code,
  Notice,
  tag,
  validatePrompt,
  type Draft,
  type Person,
  type Status,
  type Ticket,
  type WishStore,
} from "../shared/queue.ts";
import { outputOf, render as renderPrompt, shelfFile } from "./shelf.ts";
import { supervise } from "./supervisor/index.ts";
import { policyOf, type Settings } from "./config.ts";
import type { WishBody, WishLedger, WishRunners } from "../../persephone/src/dura.ts";

// The same sentence the queue's rev guard threw, so a stale press reads identically on either
// store while the migration runs.
const stale = () => new Notice("That preview changed. Use /status for the current version.");

/** One wisher's ledger room: the same person the queue keyed its draft lock by. */
export const wishKey = (p: { user: string; guild: string; channel: string }) =>
  "wish:" + p.guild + ":" + p.channel + ":" + p.user;

/**
 * The draft plus the envelope a task needs to post without a Discord interaction: whoever
 * pressed, where they pressed, and which shelf names the render must answer with.
 */
export type WishEnvelope = Draft & {
  id: string;
  user: string;
  guild: string;
  channel: string;
  code?: number;
};

const envelopeOf = (body: WishBody): WishEnvelope => body as WishEnvelope;

const draftOf = (env: WishEnvelope): Draft => {
  const { id: _id, user: _user, guild: _guild, channel: _channel, code: _code, ...draft } = env;
  return draft;
};

// `code` rides along so a submitted wish can still answer the queue's `id.rev` question: it is
// the preview document's revision at intake, the base every later stage counts up from.
const envelope = (p: Person, id: string, body: Draft & { code?: number }): WishBody =>
  ({ ...body, id, user: p.user, guild: p.guild, channel: p.channel }) as WishBody;

/** The one door to the room: a Discord publish, or the local front end's shelf statement. */
export type Say = (
  env: WishEnvelope,
  payload: { content: string; files?: { attachment: Buffer; name: string }[] },
) => Promise<void>;

export interface RenderDeps {
  // Injectable so the runners can be tested without a GPU or a supervisor pane, exactly like
  // `wish()`'s superviseJob parameter.
  render: typeof renderPrompt;
  supervise: typeof supervise;
}

/**
 * The wish's work split along the ledger's phase lines. A crash between the render commit and
 * the post re-posts from the shelf files on disk — nothing is held in memory across the commit,
 * and the GPU cost was already paid before the commit was attempted.
 */
export function ledgerRunners(
  c: Settings,
  dir: string,
  say: Say,
  deps: RenderDeps = { render: renderPrompt, supervise },
): WishRunners {
  const policy = policyOf(c);
  return {
    async announce(raw) {
      const env = envelopeOf(raw);
      const route = env.route ? c.workflows[env.route] : undefined;
      if (!route) return; // a deleted workflow fails at render, where the reason is stated
      await say(env, { content: "<@" + env.user + "> " + route.post.start });
    },
    async render(raw, _externalId, signal) {
      const env = envelopeOf(raw);
      const route = env.route ? c.workflows[env.route] : undefined;
      if (!route || env.policy !== policy) return { files: [], note: "Changed workflow", failed: true };
      const tish = {
        ...env,
        rev: 0,
        body: draftOf(env),
        route: env.route ?? "",
        status: "queued" as const,
        submitted: Date.now(),
        error: null,
      } as unknown as Ticket;
      try {
        outputOf(c);
        let warned = false;
        // The machine-wide handoff first, exactly as the worker took it: the GPU is one door,
        // and whoever pressed hears once — and only once — that the door is taken.
        await deps.supervise(
          c.supervisor,
          signal,
          async (deadline) => {
            deadline.throwIfAborted();
            await deps.render(c, dir, route, tish, deadline, async () => {});
          },
          c.comfy_dir,
          async (why) => {
            if (warned) return;
            warned = true;
            try {
              await say(env, {
                content:
                  "<@" + env.user + "> " + (why === "starting" ? c.busy_starting : c.busy) + " · `@" + env.id + "`",
              });
            } catch {
              console.error("Could not tell the person their wish is waiting.");
            }
          },
        );
      } catch (e) {
        // The reason belongs in the entry, not the room; `post` turns it into the configured
        // failure line, so a failed wish still answers the press that started it.
        return { files: [], note: (e as Error)?.message ?? String(e), failed: true };
      }
      const files = ["png", "jpg", "webp"]
        .map((ext) => "output/" + env.id + "." + ext)
        .filter((key) => {
          try {
            shelfFile(dir, key);
            return true;
          } catch {
            return false;
          }
        });
      if (!files.length) return { files: [], note: "Rendered nothing", failed: true };
      return { files, failed: false };
    },
    async post(raw, result, externalId, signal) {
      const env = envelopeOf(raw);
      const route = env.route ? c.workflows[env.route] : undefined;
      if (result.failed || !route) {
        if (route?.post.fail)
          await say(env, { content: "<@" + env.user + "> " + route.post.fail + " · `@" + env.id + "`" });
        return;
      }
      // The delivery copy is the non-webp name when a webp sibling exists — the same rule the
      // shelf collected by; after a crash it is re-derived from the shelf, never from memory.
      const delivery = result.files.find((key) => !key.endsWith(".webp")) ?? result.files[0];
      if (!delivery) return;
      signal.throwIfAborted();
      const data = readFileSync(join(dir, delivery));
      await say(env, {
        content: "<@" + env.user + "> " + route.post.end + "\n`@" + env.id + "`",
        files: [{ attachment: data, name: delivery.split("/").pop()! }],
      });
    },
  } as WishRunners;
}

/**
 * GET `/transcript` over a wish ledger — the live view's read door on the MCP socket. No room
 * parameter lists the rooms; a room answers one cursor-paged page, oldest first, and the
 * returned cursor (opaque base64url, round-tripped untouched) continues exactly where this page
 * stopped. A reader that polls, drifts, and re-reads from its last cursor gets the gap filled —
 * the journal is the buffer, and nothing per-viewer is kept anywhere. Rooms are append-only and
 * never fork, so a gap-filled replay is the whole story, not one branch of it. Only the cursor
 * decode answers 400: ledger or storage faults reject upward into a plain 500, never a falsely
 * accused client token.
 */
export async function transcriptRoute(ledger: WishLedger, url: URL): Promise<Response> {
  const room = url.searchParams.get("room");
  if (!room) return Response.json({ rooms: Object.keys(await ledger.rooms()) });
  const asked = Number(url.searchParams.get("limit") ?? "100");
  const limit = Number.isInteger(asked) && asked >= 1 ? Math.min(asked, 500) : 100;
  const raw = url.searchParams.get("cursor");
  let cursor: never | undefined;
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
    cursor = parsed as never;
  }
  const page = await ledger.window(room, cursor, limit);
  return Response.json({
    room,
    entries: page.entries,
    ...(page.cursor ? { cursor: Buffer.from(JSON.stringify(page.cursor)).toString("base64url") } : {}),
  });
}
// The queue's status ladder, re-derived from claims instead of a row: each stage of the task
// stands for the queue status the worker's `move` would have written at that moment.
type Stage = { status: Status; rev: number; error: string | null };

function stageOf(
  claimed: Record<string, string>,
  id: string,
  code: number,
  liveKind: "pending" | "running" | "waiting" | "sleeping" | "completing" | "blocked" | undefined,
  failed: boolean,
): Stage {
  if (claimed[`${id}:cancelled`]) return { status: "cancelled", rev: code + 3, error: null };
  // The failure sentence rides the committed entry (`outcome.note`), never a claim; the caller
  // reads it from there, so the ledger holds one copy of the reason.
  if (claimed[`${id}:delivered`]) return { status: failed ? "failed" : "sent", rev: code + 3, error: null };
  if (claimed[`${id}:rendered`]) return { status: "sending", rev: code + 2, error: null };
  if (liveKind === "running" || liveKind === "completing" || liveKind === "blocked")
    return { status: "running", rev: code + 2, error: null };
  return { status: "queued", rev: code + 1, error: null };
}

/**
 * One wish store, read and written through the durable spine: previews are the channel
 * document's `preview`, claims are its `claimed`, and every submitted wish is a task the
 * driver already runs. Methods mirror `Queue` but answer asynchronously, so callers `await`
 * them and either store satisfies `WishStore` while the migration window stays open.
 */
export class LedgerWish implements WishStore {
  onDiscard?: (body: Draft) => unknown;
  drive = false;

  constructor(
    private readonly ledger: WishLedger,
    private readonly dir: string,
  ) {}

  private async ticket(key: string, id: string): Promise<Ticket | undefined> {
    const conversation = await this.ledger.roomId(key);
    if (conversation === undefined) return undefined;
    const state = await this.ledger.channel(conversation);
    const claim = state.claimed[id];
    if (claim === undefined) return undefined;
    const inbound = (await this.ledger.history(key)).filter(
      (entry) => entry.kind === "gw.inbound" && (entry.data as WishBody & { externalId?: string }).externalId === id,
    );
    const data = inbound[inbound.length - 1]?.data as { body: WishEnvelope; at: number } | undefined;
    if (!data) return undefined;
    const env = envelopeOf(data.body);
    const code = Number(data.body.code ?? 0);
    const live = (await this.ledger.live(key)).find((run) => run.externalId === id);
    const outcome = (await this.ledger.outcome(key, id)) as { files: string[]; note?: string; failed: boolean } | undefined;
    const stage = stageOf(state.claimed, id, code, live?.kind, outcome?.failed ?? false);
    return {
      id,
      user: env.user,
      guild: env.guild,
      channel: env.channel,
      rev: stage.rev,
      body: draftOf(env),
      route: env.route ?? "",
      status: stage.status,
      submitted: data.at,
      error: outcome?.failed ? outcome.note ?? "Failed" : null,
    };
  }

  private async find(id: string): Promise<{ key: string; ticket: Ticket } | undefined> {
    for (const key of Object.keys(await this.ledger.rooms())) {
      const ticket = await this.ticket(key, id);
      if (ticket) return { key, ticket };
    }
    return undefined;
  }

  /** The draft row the queue kept: the channel document's preview, with its CAS code. */
  async active(p: Person, id?: string): Promise<Ticket | undefined> {
    const key = wishKey(p);
    const seen = await this.ledger.peek(key);
    if (seen) {
      const env = envelopeOf(seen.body);
      if (!id || env.id === id)
        return {
          id: env.id,
          ...p,
          rev: seen.code,
          body: draftOf(env),
          route: env.route ?? "",
          status: "draft",
          submitted: null,
          error: null,
        } as Ticket;
    }
    // Not the preview: the newest wish still on the board, matching the queue's
    // draft-first, newest-first pick among queued/running/sending/failed.
    let best: Ticket | undefined;
    for (const run of await this.ledger.live(key)) {
      const ticket = await this.ticket(key, run.externalId);
      if (ticket && ["queued", "running", "sending"].includes(ticket.status) && (!id || ticket.id === id))
        if (!best || (ticket.submitted ?? 0) > (best.submitted ?? 0)) best = ticket;
    }
    if (best) return best;
    for (const entry of await this.ledger.history(key)) {
      if (entry.kind !== "gw.inbound") continue;
      const env = envelopeOf((entry.data as { body: WishEnvelope }).body);
      if (id && env.id !== id) continue;
      const ticket = await this.ticket(key, env.id);
      if (ticket?.status === "failed" && (!best || (ticket.submitted ?? 0) > (best.submitted ?? 0))) best = ticket;
    }
    return best;
  }

  /** The button's binding: throws the same stale sentence the queue threw for a moved draft. */
  async owned(p: Person, ref: string): Promise<Ticket> {
    const [id, part] = ref.includes(".") ? ref.split(".") : [ref, ""];
    const ticket = await this.active(p, id);
    if (!ticket) throw stale();
    if (part && code(ticket) !== ref) throw stale();
    return ticket;
  }

  async get(id: string): Promise<Ticket> {
    const found = await this.find(id);
    if (!found) throw new Notice("No such request.");
    return found.ticket;
  }

  /** Open the preview document; the id is minted once and survives every edit. */
  async create(p: Person, body: Draft): Promise<Ticket> {
    validatePrompt(body.prompt);
    const key = wishKey(p);
    // The live preview *is* the draft lock: intake deletes it, so only one draft exists per
    // person without a unique index — and a redoubled /wish hears the queue's own sentence.
    if (await this.ledger.peek(key)) throw new Notice("You have a draft. Use /status, /append or /cancel first.");
    const id = tag();
    const code = await this.ledger.preview(key, envelope(p, id, { ...body, code: 1 }));
    return { id, ...p, rev: code, body, route: "", status: "draft", submitted: null, error: null } as Ticket;
  }

  /** Replace the preview, CAS-checked against the code the button carries; each edit rewinds nothing. */
  async edit(t: Ticket, body: Draft, queued = false): Promise<Ticket> {
    if (queued ? !["queued", "running", "sending"].includes(t.status) : t.status !== "draft") throw stale();
    if (queued) {
      // The queue bumped a column; the ledger re-previews under the same id is wrong once a task
      // owns the wish, so a queued edit keeps the claim and rewrites the entry the render reads.
      throw stale();
    }
    const key = wishKey(t);
    const code = await this.ledger.replace(key, t.rev, envelope(t, t.id, { ...body, code: t.rev + 1 }));
    if (code === undefined) throw stale();
    return { ...t, rev: code, body, status: "draft" };
  }

  /** Claim, entry, chained task — one commit, so a redelivery can never double-spend. */
  async submit(t: Ticket, route: string, weekly: number, now = Date.now()): Promise<Ticket> {
    if (t.status !== "draft") throw stale();
    const used = await this.weekly(t, route, now);
    if (used >= weekly)
      throw new Notice("Weekly limit reached for " + route + " (" + weekly + " per 7 days). Your draft is saved.");
    const key = wishKey(t);
    const body = await this.ledger.peek(key);
    const env = envelopeOf(body ? body.body : envelope(t, t.id, { ...t.body, code: t.rev }));
    const task = await this.ledger.intake(key, t.id, { ...env, route, code: t.rev + 1 } as WishBody);
    if (task === null) throw stale();
    // The queue answered every submit with the fresh `queued` row; the driver may already have
    // advanced by the time a re-read would land, so the accepted state is stated from the claim
    // itself. The code stays `code + 1` — what a later read shows while it holds, and stale once
    // the wish has moved on, exactly like the queue's rev ladder.
    return {
      ...t,
      route,
      body: { ...draftOf(env), route },
      status: "queued",
      submitted: Date.now(),
      error: null,
      rev: t.rev + 2,
    };
  }

  // The announce phase posts on admission, so the notifier's "was it announced" question is
  // answered by the task itself; the mark exists to keep the queue's call shape honest.
  async notified(_t: Ticket): Promise<void> {}

  /** The first wish still holding the board for a guild — the worker's hand-off question. */
  async next(guild: string): Promise<Ticket | undefined> {
    for (const key of Object.keys(await this.ledger.rooms())) {
      if (!key.startsWith("wish:" + guild + ":")) continue;
      for (const run of await this.ledger.live(key)) {
        const ticket = await this.ticket(key, run.externalId);
        if (ticket && ["queued", "running", "sending"].includes(ticket.status)) return ticket;
      }
    }
    return undefined;
  }

  async pending(status: Status, _unnotified = false, _limit = 20, guild?: string): Promise<Ticket[]> {
    const found: Ticket[] = [];
    for (const [key, conversation] of Object.entries(await this.ledger.rooms())) {
      if (guild && !key.startsWith("wish:" + guild + ":")) continue;
      const claimed = (await this.ledger.channel(conversation)).claimed;
      for (const id of Object.keys(claimed)) {
        if (id.includes(":") || id === ":reset") continue;
        const ticket = await this.ticket(key, id);
        if (ticket?.status === status) found.push(ticket);
      }
      const seen = await this.ledger.peek(key);
      if (status === "draft" && seen) {
        const env = envelopeOf(seen.body);
        found.push({ id: env.id, user: env.user, guild: env.guild, channel: env.channel, rev: seen.code, body: draftOf(env), route: env.route ?? "", status: "draft", submitted: null, error: null } as Ticket);
      }
    }
    return found;
  }

  /** Only cancellation is expressible as a ledger move; the driver owns every other transition. */
  async move(t: Ticket, next: Status, _why?: string): Promise<Ticket> {
    if (next === "cancelled" && t.status !== "sent" && t.status !== "cancelled") {
      const found = await this.find(t.id);
      if (found) await this.ledger.cancel(found.key, t.id);
      const draft = await this.ledger.peek(found?.key ?? wishKey(t));
      if (draft && envelopeOf(draft.body).id === t.id) {
        await this.ledger.drop(found?.key ?? wishKey(t));
        this.onDiscard?.(t.body);
      }
      return this.get(t.id).catch(() => ({ ...t, status: "cancelled" as const }));
    }
    if (next === t.status) return t;
    throw new Notice("The ledger drives that transition.");
  }

  // The driver's `resume()` is the whole recovery story; there is no worker table to clear.
  async abandon(): Promise<number> {
    return 0;
  }

  async prune(_now = Date.now()): Promise<void> {}

  private async since(p: Person): Promise<number> {
    const conversation = await this.ledger.roomId(wishKey(p));
    if (conversation === undefined) return 0;
    return Number((await this.ledger.channel(conversation)).claimed[":reset"] ?? 0);
  }

  async reset(p: Person, now = Date.now()): Promise<void> {
    await this.ledger.claim(wishKey(p), ":reset", String(now));
  }

  /**
   * Accepted wishes inside the window, read from the very entries that proved acceptance.
   * `skipFailed` is the `/limits` rule (`recent` never counts a wish that never rendered); the
   * weekly allowance counts every acceptance, failures included — a GPU that answered "no" still
   * answered, and the queue counted it that way.
   */
  private async accepted(p: Person, route: string | null, windowStart: number, skipFailed: boolean): Promise<number> {
    const key = wishKey(p);
    const since = await this.since(p);
    let n = 0;
    for (const entry of await this.ledger.history(key)) {
      if (entry.kind !== "gw.inbound") continue;
      const data = entry.data as { externalId: string; at: number; body: WishEnvelope };
      if (data.at <= Math.max(windowStart, since)) continue;
      if (route !== null && data.body.route !== route) continue;
      const conversation = await this.ledger.roomId(key);
      const outcome = conversation ? (await this.ledger.outcome(key, data.externalId)) : undefined;
      if (!skipFailed || !outcome?.failed) n++;
    }
    return n;
  }

  async weekly(p: Person, route: string, now = Date.now()): Promise<number> {
    return this.accepted(p, route, now - 7 * 24 * 60 * 60 * 1000, false);
  }

  async recent(p: Person, minutes: number, now = Date.now()): Promise<number> {
    return this.accepted(p, null, now - minutes * 60 * 1000, true);
  }

  /** The board's count, like the queue's: every live wish ahead of this one, whoever posted it.
   * Task ids issue in admission order, so the walk is a comparison, not a guess. */
  async position(t: Ticket): Promise<number> {
    const mine = wishKey(t);
    const own = (await this.ledger.live(mine)).find((run) => run.externalId === t.id);
    if (!own) return 0;
    let ahead = own.position - 1;
    for (const key of Object.keys(await this.ledger.rooms())) {
      if (key === mine) continue;
      ahead += (await this.ledger.live(key)).filter((run) => run.id < own.id).length;
    }
    return ahead + 1;
  }

  /** A wish this person saw answered *in this room* — the delivered claim plus its own envelope. */
  async published(id: string, p: Person): Promise<boolean> {
    const conversation = await this.ledger.roomId(wishKey(p));
    if (conversation === undefined) return false;
    const claimed = (await this.ledger.channel(conversation)).claimed;
    if (!claimed[`${id}:delivered`]) return false;
    const ticket = await this.ticket(wishKey(p), id);
    return ticket?.body.policy !== undefined && ticket.channel === p.channel;
  }

  async close(): Promise<void> {
    await this.ledger.close();
  }
}

// `WishStore` itself lives beside the queue it describes, in `../shared/queue.ts`.

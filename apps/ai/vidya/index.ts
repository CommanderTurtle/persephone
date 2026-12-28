import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "discord.js";
import { Advisor, adapter, readAdapter } from "../shared/advisor.ts";
import {
  command,
  common,
  connect,
  controls,
  current,
  download,
  draftCommands,
  edit,
  person,
  preview,
  privateText,
  publish,
  question,
  root,
  snowflake,
  tokenEnv,
  type Hit,
  type Reply,
} from "../shared/discord.ts";
import { code, Notice, validatePrompt, type Ticket, type WishStore } from "../shared/queue.ts";

export const config = z.strictObject({
  ...common,
  owner_id: snowflake,
  token_env: tokenEnv.default("VIDYA_TOKEN"),
  eta_minutes: z.int().min(1).max(43200).default(1440),
  max_video_mb: z.int().min(1).max(512).default(25),
  advisor: adapter.optional(),
  // The whole instruction set behind the Suggest button, used exactly as written. Required with an
  // `advisor:`, forbidden without one: there is no built-in wording to fall back on.
  suggest_text: z.string().trim().min(1).max(4000).optional(),
})
  .superRefine((c, ctx) => {
    if (c.advisor && !c.suggest_text)
      ctx.addIssue({ code: "custom", message: "suggest_text is required when advisor is configured", path: ["suggest_text"] });
    if (!c.advisor && c.suggest_text)
      ctx.addIssue({ code: "custom", message: "suggest_text needs an advisor to read it", path: ["suggest_text"] });
  });
type Config = z.output<typeof config>;
export function check(cfg: Config, dir: string) {
  if (cfg.advisor) readAdapter(cfg.advisor, dir, cfg.token_env);
}
function ownerCopy(t: Ticket) {
  const action = t.status === "cancelled" ? "Cancelled" : "Cinema request";
  const title = action + " · `" + code(t) + "` · <@" + t.user + "> · <#" + t.channel + ">";
  return {
    ...privateText(title, t.body.prompt ?? "Removed from the await queue."),
    allowedMentions: { parse: [] as never[] },
  };
}

export function vidya(c: Config, dir: string, client: Client, queue: WishStore, signal: AbortSignal) {
  let advisor: Advisor | undefined;
  const uploads = new Set<string>();
  async function view(t: Ticket): Promise<Reply> {
    if (t.status === "draft") return preview(t, !!c.advisor);
    if (t.status !== "queued") return { content: "Delivery pending owner verification · " + t.id };
    const pos = await queue.position(t);
    const eta = Math.ceil((t.submitted! + pos * c.eta_minutes * 60000) / 1000);
    return {
      ...privateText("Video in queue · " + t.id + " · #" + pos + " · ETA <t:" + eta + ":R>", t.body.prompt),
      components: controls(t, false),
    };
  }
  const commands = [
    command("vidya", "Request a HyperFrames video").addStringOption((o) =>
      o.setName("prompt").setDescription("Describe your video").setMaxLength(6000).setRequired(true),
    ),
    ...draftCommands(),
    command("queue", "Owner: view open requests or inspect one prompt").addStringOption((o) =>
      o.setName("id").setDescription("Request ID"),
    ),
    command("send", "Owner: deliver a finished video")
      .addStringOption((o) =>
        o.setName("request").setDescription("ID.revision from /queue").setRequired(true),
      )
      .addAttachmentOption((o) => o.setName("video").setDescription("Finished video").setRequired(true)),
    command("resolve", "Owner: reconcile an interrupted delivery after checking the channel")
      .addStringOption((o) =>
        o.setName("request").setDescription("ID.revision from /queue").setRequired(true),
      )
      .addBooleanOption((o) =>
        o.setName("delivered").setDescription("Was the video already posted?").setRequired(true),
      ),
  ];

  async function handle(i: Hit): Promise<Reply> {
    if (i.isChatInputCommand()) {
      if (i.commandName === "vidya") {
        if ((await queue.active(person(i)))?.status === "queued")
          throw new Notice("Use /append to update your queued video.");
        return view(await queue.create(person(i), { prompt: validatePrompt(i.options.getString("prompt", true)) }));
      }
      if (["send", "queue", "resolve"].includes(i.commandName)) {
        if (i.user.id !== c.owner_id) throw new Notice("Only the configured owner can do that.");
        if (i.commandName === "queue") {
          const id = i.options.getString("id");
          if (!id) {
            const list = [
              ...(await queue.pending("sending", false, 100, c.guild_id)),
              ...(await queue.pending("queued", false, 500, c.guild_id)),
            ];
            return list.length
              ? privateText(
                  "Cinema queue",
                  list.map((t) => code(t) + " · " + t.status + " · " + t.user).join("\n"),
                )
              : { content: "Queue empty." };
          }
          const item = await queue.get(id.split(".")[0]!);
          if (item.guild !== i.guildId || !["queued", "sending"].includes(item.status))
            throw new Notice("No matching queued video.");
          return ownerCopy(item);
        }
        const ref = i.options.getString("request", true);
        const t = await queue.get(ref.split(".")[0]!);
        if (t.guild !== i.guildId || code(t) !== ref)
          throw new Notice("Check /queue for the latest version.");
        if (i.commandName === "resolve") {
          if (t.status !== "sending" || uploads.has(t.id)) throw new Notice("No interrupted delivery.");
          await queue.move(t, i.options.getBoolean("delivered", true) ? "sent" : "queued");
          return { content: "Delivery reconciled." };
        }
        if (t.status !== "queued") throw new Notice("Not awaiting delivery.");
        const a = i.options.getAttachment("video", true);
        const ext = a.name.split(".").pop()?.toLowerCase();
        if (
          !a.contentType?.startsWith("video/") ||
          !ext ||
          !["mp4", "mov", "webm", "m4v", "mkv"].includes(ext)
        )
          throw new Notice("Attach a video file.");
        const data = await download(a, c.max_video_mb * 1024 * 1024, signal);
        const sending = await queue.move(t, "sending");
        uploads.add(t.id);
        try {
          await publish(client, t, c.channels, {
            content: "<@" + t.user + "> Your Cinema Request has arrived!",
            files: [{ attachment: data, name: "cinema-" + t.id + "." + ext }],
          });
        } catch {
          throw new Notice("Check the channel, then use /resolve with " + code(sending) + ".");
        } finally {
          uploads.delete(t.id);
        }
        await queue.move(sending, "sent");
        return { content: "Video delivered." };
      }
    }

    const { action, t } = await current(i, queue);
    if (action === "status") return view(t);
    if (action === "cancel") {
      await queue.move(t, "cancelled");
      return { content: "Video request cancelled." };
    }
    if (action === "append" || action === "use") return view(await edit(i, t, queue, true));
    if (t.status !== "draft") throw new Notice("Check /status.");
    if (action === "confirm") return view(await queue.submit(t, "video", 1));
    if (action === "suggest" && c.advisor) {
      advisor ??= new Advisor(readAdapter(c.advisor, dir, c.token_env), root(dir, c.state_dir, "vidya"));
      const { suggestion } = await advisor.review(question(i, t.body.prompt), c.suggest_text!, signal);
      if (suggestion) return view(await queue.edit(t, { ...t.body, suggestion }));
    }
    throw new Notice("No suggestion available.");
  }
  async function notify() {
    for (const status of ["queued", "cancelled"] as const) {
      for (const t of await queue.pending(status, true, 20, c.guild_id)) {
        if (signal.aborted) return;
        if (t.submitted) await client.users.send(c.owner_id, ownerCopy(t));
        await queue.notified(t);
      }
    }
  }
  async function worker() {
    while (!signal.aborted) {
      let delay = 4000;
      try {
        await notify();
      } catch {
        console.error("Owner DM unavailable. Requests retained in /queue.");
        delay = 60000;
      }
      await sleep(delay, undefined, { signal }).catch(() => {});
    }
  }
  return { commands, handle, worker, notify, close: () => advisor?.close() };
}

export async function start(c: Config, dir: string) {
  return connect(c, root(dir, c.state_dir, "vidya"), (client, q, s) => vidya(c, dir, client, q, s));
}

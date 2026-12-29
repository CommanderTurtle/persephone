/**
 * The Unserve MCP tools, as plain functions over the running wish server's own queue.
 *
 * There is no second wish engine here. `../index.ts` carries the one order of operations — gate
 * and router through Jev, the enhancer's checkpoint, the workflow's own questions, Done — and the
 * Discord buttons press exactly these functions. This module presses the same ones for a model:
 * a wish is typed like a channel wish, joins the same queue with the same priority, answers the
 * same steps, and lands on the same shelf under the same `@id`. The only difference is delivery:
 * a wish addressed to the synthetic `mcp:` channel is never posted publicly (see `publish` in
 * ../../shared/discord.ts), and its result is simply waiting in the shelf when the tool says so.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { YAML } from "bun";
import type { Advisor } from "../../shared/advisor.ts";
import type { Message } from "../../../persephone/src/platform.ts";
import { Notice, tag, validatePrompt, type Draft, type Person, type Ticket, type WishStore } from "../../shared/queue.ts";
import { adoptedBody, confirmReady, isOffered, openSteps, recordAnswer, roll, settleDraft, wording } from "../index.ts";
import { config as wishConfig, policyOf, type Settings, type Step, type Workflow } from "../config.ts";
import { discardUpload, imageType, lookup, shelve, shelfFile } from "../shelf.ts";

export type ToolResult = { text: string; isError?: boolean };

const codeOf = (t: Ticket) => t.id + "." + t.rev;

/** The stable identity of one MCP front end: same machine, same user, same wish directory — same wisher. */
// Derived from the machine and the OS user through node, not through the environment: an MCP
// server started by a daemon may not carry a login shell's `HOSTNAME`/`USER`, and an identity
// that drifts with the spawn environment is not the same wisher twice — so the hash takes only
// these three, and the wish server and the relay derive it from the same pointer.
export const mcpIdentity = (configDir: string) =>
  "mcp:" +
  createHash("sha256")
    .update([hostname(), userInfo().username, resolve(configDir)].join("\0"))
    .digest("hex")
    .slice(0, 12);

/**
 * Read and check a wish file the way its own server does: `apps.ts prepare()` peels the launcher's
 * `app:` selector off before the app's strict schema sees the rest, so the MCP must hand it the
 * same remainder — or a file that boots `serve wish` would be refused here for one extra key.
 */
export function openWishFile(yamlPath: string): Settings {
  const { app, ...fields } = YAML.parse(readFileSync(yamlPath, "utf8")) as Record<string, unknown>;
  if (app !== undefined && app !== "wish-upon-a-star")
    throw new Error(yamlPath + ' selects the app "' + String(app) + '", not wish-upon-a-star.');
  return wishConfig.parse(fields);
}

export function unserve(
  c: Settings,
  dir: string,
  q: WishStore,
  advisor: Pick<Advisor, "review" | "gate" | "enhance" | "close">,
  signal: AbortSignal,
  uid: string,
  yamlPath: string,
) {
  const who: Person = { user: uid, guild: c.guild_id, channel: uid };
  const policy = policyOf(c);

  // The same message a channel turn hands the advisor: same guild, a configured room, a sender the
  // profile admits, a wording that reads exactly like the wisher's own. The session machinery
  // (advisor sessions, rate ledger, per-sender locks) then keys this person like any other.
  const said = (t: Ticket, text = wording(t.body)): Message => ({
    room: c.channels[0]!,
    guild: c.guild_id,
    id: codeOf(t),
    sender: who.user,
    author: uid.replace(":", "-"),
    text,
    addressed: true,
    direct: false,
  });

  const routeOf = (t: Ticket): Workflow => {
    const route = t.body.route ? c.workflows[t.body.route] : undefined;
    if (!route) throw new Notice("This draft has no workflow yet.");
    return route;
  };

  const stepOf = (t: Ticket, name: string): Step => {
    const step = routeOf(t).steps.find((s) => s.name === name);
    if (!step) throw new Notice("That question is no longer configured.");
    return step;
  };

  const standing = async () => {
    const limits = await Promise.all(
      Object.entries(c.workflows).map(async ([name, route]) => {
        return (await q.weekly(who, name)) + " of " + route.weekly + " " + name + " wishes this week";
      }),
    );
    if (c.rate)
      limits.unshift(
        (await q.recent(who, c.rate.minutes)) +
          " of " +
          c.rate.max_per_window +
          " wishes in the last " +
          c.rate.minutes +
          " minutes",
      );
    return "Your usage: " + limits.join(", ") + ".";
  };

  /** The tool-result twin of the bot's dialog: same facts, same buttons, spelled in plain text. */
  async function view(t: Ticket): Promise<string> {
    const lines = ["Wish `@" + t.id + "`", ""];
    if (t.body.input) lines.push("Image: " + shelfFile(dir, t.body.input) + " (this is what the workflow is handed)");
    lines.push("Prompt:", t.body.prompt, "");
    const answered = Object.entries(t.body.options ?? {}).map(([name, value]) => name + ": " + value);
    if (t.body.done?.length) answered.push(...t.body.done.map((name) => name + ": left as-is"));
    if (answered.length) lines.push(...answered, "");
    if (t.status === "failed")
      return done(t, lines.concat("That wish did not render: " + (t.error ?? "no reason was given"), "", "Options: cancel").join("\n"));
    if (t.status !== "draft")
      return done(
        t,
        lines
          .concat(
            "Status: " + t.status + (t.status === "queued" ? " (queue position " + await q.position(t) + ")" : "") +
              " — the running wish server is rendering it; its result lands on the shelf.",
            "",
            "Options: cancel",
          )
          .join("\n"),
      );
    if (t.body.stage === "restatement") {
      const options = ["keep — render exactly this wording", "rewrite:<your new wording>"];
      if (t.body.suggestion)
        options.splice(1, 0, "use — adopt the suggestion below", "", "Suggested:", t.body.suggestion, "");
      return done(
        t,
        lines
          .concat("Choose the wording to render — or call wish again with it.", "", "Options:", ...options, "cancel")
          .join("\n"),
      );
    }
    const route = routeOf(t);
    const open = openSteps(t, route);
    if (!open.length)
      return done(
        t,
        lines.concat("Every question is answered.", "", "Options: done — queue this wish, cancel").join("\n"),
      );
    let step = open[0]!;
    let now = t;
    if (step.kind === "seed" && !(t.body.rolls?.length ?? 0)) {
      now = await q.edit(t, { ...t.body, rolls: Array.from({ length: step.rolls }, roll) });
      step = { ...step };
    }
    const asks = lines.concat("Answer the question below.", "", "Question: " + step.question, "", "Options:");
    if (step.kind === "choice")
      step.choices.forEach((choice, index) =>
        asks.push(
          "pick:" + step.name + ":" + index + " — " + choice.label + (isOffered(step, choice.label) ? " (what the workflow offers)" : ""),
        ));
    if (step.kind === "seed") {
      (now.body.rolls ?? []).forEach((value) => asks.push("seed:" + step.name + ":" + value));
      asks.push("default:" + step.name + " — " + step.default_label, "roll:" + step.name + " — fresh dice");
    }
    if (step.kind === "text") {
      asks.push("fill:" + step.name + ":<your answer>", "An empty answer leaves the workflow's own value in charge.");
      asks.push("You can also call wish with the answer as its words.");
    }
    asks.push("cancel");
    return done(now, asks.join("\n"));
  }
  const done = (t: Ticket, text: string) => text + "\n\nWish code: " + codeOf(t) + " — pass it to wish_step (or omit it to act on your open wish).";

  /** Follow one option exactly where the matching Discord button goes. */
  async function step(choose: string, code?: string): Promise<ToolResult> {
    try {
      return await stepTool(choose, code);
    } catch (e) {
      if (e instanceof Notice) return { text: e.message, isError: true };
      throw e;
    }
  }
  async function stepTool(choose: string, code?: string): Promise<ToolResult> {
    const t = code === undefined ? await q.active(who) : await q.active(who, code.split(".")[0]);
    if (!t) return { text: "No open wish. Call wish first.", isError: true };
    if (code !== undefined && codeOf(t) !== code)
      return { text: "That preview changed. Call wish_status for the current version.", isError: true };
    if (t.body.policy !== policy && t.status === "draft")
      return { text: "This draft is no longer current. The workflow file changed; send the wish again.", isError: true };
    if (choose.trim() === "cancel") {
      await q.move(t, "cancelled");
      return { text: "Wish cancelled." };
    }
    if (t.status !== "draft") return { text: "Your wish is already " + t.status + ". Options: cancel.", isError: true };
    const [action, ...rest] = choose.trim().split(":");
    const tail = rest.join(":");
    switch (action) {
      case "keep":
        return { text: await view(await q.edit(t, adoptedBody(t, t.body.prompt))) };
      case "use": {
        if (!t.body.suggestion) return { text: "There is no suggestion to use.", isError: true };
        return { text: await view(await q.edit(t, adoptedBody(t, t.body.suggestion))) };
      }
      case "rewrite":
        return { text: await view(await q.edit(t, adoptedBody(t, tail.trim() || t.body.prompt))) };
      case "pick":
      case "seed":
      case "fill": {
        const name = rest[0] ?? "";
        const value = action === "fill" ? rest.slice(1).join(":") : rest[1] ?? "";
        return { text: await view(await recordAnswer(c, q, t, stepOf(t, name), action === "fill" ? value.trim() : value)) };
      }
      case "default":
        return { text: await view(await recordAnswer(c, q, t, stepOf(t, rest[0] ?? ""), "")) };
      case "roll": {
        const rolled = stepOf(t, rest[0] ?? "");
        if (rolled.kind !== "seed") return { text: "That question is no longer configured.", isError: true };
        return { text: await view(await q.edit(t, { ...t.body, rolls: Array.from({ length: rolled.rolls }, roll) })) };
      }
      case "done": {
        const route = await confirmReady(c, q, who, advisor, said(t), t, signal);
        const submitted = await q.submit(t, t.body.route!, route.weekly);
        // The server drives an admitted wish through the same durable task whether it came from
        // a channel or from here; only the public posting is skipped for an `mcp:` wish, as it
        // always was — this result, the shelf path, and the `@id` are the whole delivery.
        await q.notified(submitted);
        return {
          text:
            "Wish submitted · `@" + submitted.id + "` — " + route.post.start + "\nQueue position " + await q.position(submitted) +
            ". The server drives this wish exactly like a channel wish — same task, same shelf, same @id. Nothing is posted publicly for an mcp: wish: this result, the shelf path, and the @id are the delivery. Watch with wish_status." +
            "\n\nWish code: " + codeOf(submitted),
        };
      }
      default:
        return { text: "Unknown option: " + choose + ". Follow the options in the last result.", isError: true };
    }
  }

  /** Type `/wish <words>` yourself: the same command a channel user types, with its options. */
  async function wish(text: string, image?: string, tagRef?: string): Promise<ToolResult> {
    try {
      return await wishTool(text, image, tagRef);
    } catch (e) {
      if (e instanceof Notice) return { text: e.message, isError: true };
      throw e;
    }
  }
  async function wishTool(text: string, image?: string, tagRef?: string): Promise<ToolResult> {
    const open = await q.active(who);
    if (open && open.status !== "draft")
      return { text: "Your wish is already queued. Use wish_status, or cancel to start over.", isError: true };
    const prompt = validatePrompt(text.trim().replace(/^\/wish\s+/i, ""));
    const upload = image !== undefined && image !== "";
    const named = (tagRef ?? prompt.match(/(?:^|\W)@([0-9a-f]{16})\b/)?.[1])?.replace(/[@`]/g, "");
    if (named && upload) return { text: "Choose an image or a tag, not both.", isError: true };
    // A draft waiting on a typed answer takes what is sent now as that answer, exactly as `/wish`
    // does in a channel; an image or a tag means a new wish instead — the one thing this shortcut
    // must never swallow.
    if (open && !upload && !named && open.body.route) {
      const waiting = openSteps(open, c.workflows[open.body.route]!)[0];
      if (waiting?.kind === "text") return { text: await view(await recordAnswer(c, q, open, waiting, prompt)) };
    }
    if (open?.body.route && open.body.stage !== "restatement")
      return { text: "Answer the open question, or cancel the draft first.", isError: true };
    let body: Draft;
    if (open) {
      const { suggestion, rolls, done: _skipped, ...rest } = open.body;
      body = { ...rest, prompt, options: {} };
    } else body = { prompt, policy, options: {}, stage: "restatement" };
    if (named) {
      if (!await q.published(named, who)) return { text: "Use an image tag published by this tool's own wishes.", isError: true };
      body.input = lookup(dir, named);
    }
    if (upload) {
      const file = resolve(image!);
      const size = statSync(file, { throwIfNoEntry: false })?.size;
      if (size === undefined) return { text: "No such file: " + file, isError: true };
      if (size > c.max_image_mb * 1024 * 1024) return { text: "Keep the image under " + c.max_image_mb + " MB.", isError: true };
      const data = readFileSync(file);
      imageType(data); // PNG, JPEG or WebP, checked before anything is stored
      const saved = await shelve(dir, "input", tag(), data);
      if (body.input?.startsWith("input/")) discardUpload(dir, body.input);
      body.input = saved;
    }
    const restated = open?.body.stage === "restatement";
    const t = open ? await q.edit(open, body) : await q.create(who, body);
    // Gate and router through Jev, the type gate, and — where the workflow offers prompt help —
    // the enhancer's turn. Sending the wording again is the checkpoint, exactly as in a channel.
    return { text: await view(await q.edit(t, await settleDraft(c, advisor, said(t), t, restated ?? false, signal))) };
  }

  /**
   * The instruction set, read live from the wish YAML at call time: workflow names, and beside
   * each one the Jev definitions that route to it — the very `criteria` strings the router is
   * offered, in the operator's own plain language. Nothing else, so nothing can drift.
   */
  function tutorial(): string {
    const live = openWishFile(yamlPath);
    const criteria = new Map(live.categories.map((entry) => [entry.id, entry.criteria]));
    const wishes = Object.entries(live.workflows)
      .map(([name, route]) => name + "\n" + route.success.map((id) => "  " + (criteria.get(id) ?? id)).join("\n"))
      .join("\n\n");
    return (
      "This tool allows you to run ComfyUI generations that have been configured.\n" +
      "Simply make a 'wish' with the single wish tool to continue. No overthinking needed. Call a wait() once it's sent.\n\n" +
      "The user's configurations are (types of wishes available):\n\n" +
      wishes
    );
  }

  /**
   * Status, limits and tags: what `/status` and `/limits` say, plus where the picture landed. A
   * finished wish leaves the active set the moment it is `sent`, so the code from the submit
   * result keeps it addressable — the shelf path and the `@id` are the local delivery.
   */
  async function status(code?: string): Promise<ToolResult> {
    // The first line names the wisher, because the operator may need exactly this string in the
    // advisor profile's sender list.
    const facts = "Wishing as " + who.user + ".\n" + (await standing());
    let t: Ticket | undefined;
    if (code !== undefined && code !== "") {
      const want = code.split(".")[0] ?? "";
      try {
        t = await q.active(who, want) ?? await q.get(want);
      } catch {
        return { text: "No such wish code: " + code, isError: true };
      }
      // A wish `@id` is public; its story is not. `/status` only ever speaks of your own wishes,
      // and following a code through here opens that door for yours alone.
      if (t && (t.user !== who.user || t.guild !== who.guild))
        return { text: "That wish belongs to someone else.", isError: true };
    } else t = await q.active(who);
    if (!t)
      return {
        text:
          facts +
          "\nNo open wish. Call wish with your wording to start one" +
          (code === undefined ? ", or pass a wish code to see where its last one landed." : "."),
      };
    let saidText = t.status === "sent" ? sentView(t) : await view(t);
    return { text: facts + "\n\n" + saidText };
  }

  function sentView(t: Ticket): string {
    const lines = ["Wish `@" + t.id + "`", "", "Status: sent — rendered and shelved, posted nowhere.", ""];
    try {
      // Every name the wish actually left on the shelf, stated literally: the delivery copy and,
      // where the workflow's webp plugin wrote one, its untouched sibling beside it.
      const files = ["png", "jpg", "webp"]
        .map((ext) => "output/" + t.id + "." + ext)
        .filter((key) => lstatSync(join(dir, key), { throwIfNoEntry: false }))
        .map((key) => shelfFile(dir, key));
      if (files.length) lines.push("Result:", ...files.map((p) => "  " + p));
      lines.push("Tag `@" + t.id + "` is a later img2img wish's `tag`.");
    } catch {
      // A graph that exported under another name is the file server's story to tell; the row and
      // its `@id` stand regardless.
    }
    return lines.join("\n") + "\n\nWish code: " + codeOf(t);
  }

  return { wish, step, tutorial, status };
}

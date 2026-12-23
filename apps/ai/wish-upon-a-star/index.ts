import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Attachment,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type ModalActionRowComponentBuilder,
} from "discord.js";
import { Advisor, readAdapter } from "../shared/advisor.ts";
import {
  command,
  connect,
  controls,
  current,
  download,
  draftCommands,
  edit,
  givingUp,
  person,
  publish,
  question,
  root,
  type Hit,
  type Reply,
} from "../shared/discord.ts";
import { Notice, Queue, tag, validatePrompt, type Draft, type Person, type Ticket } from "../shared/queue.ts";
import {
  config,
  patched,
  routerOf,
  stepsFor,
  stored,
  workflowOf,
  type Settings,
  type Step,
  type Workflow,
} from "./config.ts";
import { recoverSupervisor, supervise } from "./supervisor/index.ts";
import { discardUpload, initShelf, lookup, outputOf, render, shelfFile, shelve } from "./shelf.ts";

export { config };

// Nothing in this file names a question, a label or a value. The app YAML
// declares the steps and their meanings; these handlers only ever ask the next
// one that is still open, then confirm what was answered.
const roll = () => String(Math.floor(Math.random() * 2 ** 53));
const code = (t: Ticket) => t.id + "." + t.rev;
// Two kinds, and only two: a route that binds `input` is img2img, one that binds none is
// text2img. Nothing here knows what a graph does — an operator can wire any workflow they
// like, so the only distinction the app can see is whether the graph wants an image in.
const img2img = (route: Workflow) => route.fields.some((f) => f.from === "input");

export function check(c: Settings, dir: string) {
  readAdapter(c.advisor, dir, c.token_env);
  const comfy = resolve(dir, c.comfy_dir);
  if (!statSync(comfy).isDirectory()) throw new Error("Invalid Comfy directory");
  for (const route of Object.values(c.workflows)) {
    const here = { ...c, comfy_dir: comfy };
    outputOf(here, route);
    // Every step answered with a valid value, so doctor writes each declared
    // destination and not just the wording and the image: a widget renamed in the
    // graph fails here, before the panes have been handed over.
    const options = Object.fromEntries(
      route.steps.map((step) => [
        step.name,
        step.kind === "choice" ? step.choices[0]!.label : step.kind === "seed" ? "1" : "check",
      ]),
    );
    patched(here, route, { prompt: "check", options }, "test", img2img(route) ? "check.png" : undefined);
  }
}

export function wishCommand(c: Settings) {
  const cmd = command("wish", "Wish upon a star").addStringOption((o) =>
    o.setName("prompt").setDescription("Describe the image you want").setMaxLength(6000).setRequired(true),
  );
  if (Object.values(c.workflows).some(img2img))
    cmd
      .addAttachmentOption((o) => o.setName("image").setDescription("Upload an image for this wish"))
      .addStringOption((o) =>
        o
          .setName("tag")
          .setDescription("Or the @tag printed under a previous wish in this room")
          .setMaxLength(19),
      );
  return cmd;
}

// pick:<step>:<choice index>:<id.rev> · seed:<step>:<value>:<id.rev>
// roll:<step>:<id.rev> · ask|fill:<step>:<id.rev> · confirm|cancel:<id.rev>
function control(id: string) {
  const [action, ...rest] = id.split(":");
  const rev = rest.pop() ?? "";
  const value = action === "pick" || action === "seed" ? rest.pop() ?? "" : undefined;
  if (!action || !rev) throw new Notice("Expired control.");
  return { action, step: rest.join(":"), value };
}

// The answer a step presents as the one on offer: a choice names the label the
// workflow itself carries, and a seed offers the workflow's own seed. A default
// stated as a graph value (an aspect ratio) offers no label, so those buttons
// read the same. A wording step's buttons only open the modal or skip it, so it
// offers nothing; the confirm that renders is a control row, not an answer.
export function isOffered(step: Step, label: string) {
  return (step.kind === "choice" && step.default === label) || (step.kind === "seed" && label === step.default_label);
}

export function wish(
  c: Settings,
  dir: string,
  client: Client,
  q: Queue,
  signal: AbortSignal,
  advisor: Pick<Advisor, "review" | "gate" | "enhance" | "close">,
  superviseJob = supervise,
) {
  const policy = createHash("sha256").update(JSON.stringify(c.workflows)).digest("hex");
  // One workflow means nothing to choose: the wording goes straight to it, and the router's own
  // question is never asked.
  const only = Object.keys(c.workflows).length === 1 ? Object.keys(c.workflows)[0]! : undefined;
  const router = only ? undefined : routerOf(c);
  q.onDiscard = (body) => discardUpload(dir, body.input);
  // A wish that survived the last process has no worker now: it would answer every /wish with
  // "already queued" forever. Clear it, and say so, before anyone can press anything.
  const left = q.abandon();
  if (left) console.log("wish: cleared " + left + " wish" + (left === 1 ? "" : "es") + " left open by an earlier run.");
  let waiting: { id: string; cancel: AbortController } | undefined;

  const wording = (d: Draft) =>
    [d.prompt, d.route ? "workflow: " + d.route : "", ...Object.entries(d.options ?? {}).map(([n, v]) => n + ": " + v)]
      .filter(Boolean)
      .join("\n");

  // What is known so far, plus the image a workflow that takes one would really use, so a
  // wrong attachment is obvious before anything is spent on it.
  function shown(t: Ticket, note: string, extra = ""): Reply {
    const lines = [`Wish \`@${t.id}\``, note, "", "**Prompt**", "```", t.body.prompt, "```"];
    if (extra) lines.push(extra);
    const chosen = Object.entries(t.body.options ?? {}).map(([name, value]) => name + ": " + value);
    if (t.body.done?.length) chosen.push(...t.body.done.map((name) => name + ": left as-is"));
    if (chosen.length) lines.push("", chosen.join("\n"));
    const view: Reply = { content: lines.join("\n").slice(0, 1900) };
    if (t.body.input)
      view.files = [{ attachment: shelfFile(dir, t.body.input), name: t.body.input.split("/").pop()! }];
    return view;
  }

  const answered = (t: Ticket, route: Workflow) => {
    const options = t.body.options ?? {},
      done = new Set(t.body.done ?? []);
    return stepsFor(route, options).filter((s) => !(s.name in options) && !done.has(s.name));
  };

  // The first dialog, for a workflow that offers prompt help: the wisher's own wording and the
  // enhancer's rewrite, each in its own multiline block, above the instruction to send it again. One
  // message caps at 2000 characters and a rewritten prompt is routinely longer than the room left
  // beside the original, so when the pair will not fit the rewrite rides in a second hidden message
  // — the alternative is slicing it off the end of the first, which is how it went unseen.
  function restatement(t: Ticket): Reply {
    const said = t.body.prompt.length > 1700 ? t.body.prompt.slice(0, 1700) + "…" : t.body.prompt;
    const head =
      "Wish `@" + t.id + "`\nSend it again with what you've settled on.\n\n**Prompt**\n```\n" + said + "\n```";
    const suggestion = t.body.suggestion;
    if (!suggestion) return { content: head, components: givingUp(t) };
    const block = "**Suggested**\n```\n" + suggestion + "\n```";
    if (head.length + block.length + 2 <= 1900) return { content: head + "\n\n" + block, components: givingUp(t) };
    // Both blocks cannot share one message, so the rewrite keeps its own — attached outright when
    // even that message is too small to hold it.
    const second =
      block.length <= 1900 && !suggestion.includes("```")
        ? { content: block }
        : {
            content: "**Suggested** · attached, too long for a message.",
            files: [{ attachment: Buffer.from(suggestion), name: "suggestion.txt" }],
          };
    return { content: head, components: givingUp(t), more: [second] };
  }

  // The next open question, or the confirmation once every one of them is
  // answered. A seed question is rolled at the moment it is asked.
  async function ask(t: Ticket): Promise<Reply> {
    // A failed wish has no question left to answer, and the notice that said why is gone the moment it
    // is dismissed: the reason lives on the row, so /status can say it again.
    if (t.status === "failed") return shown(t, "That wish did not render: " + (t.error ?? "no reason was given"));
    if (t.body.stage === "restatement") return restatement(t);
    const route = t.body.route ? c.workflows[t.body.route] : undefined;
    if (!route) throw new Notice("This draft has no workflow yet.");
    const open = answered(t, route);
    if (!open.length)
      return { ...shown(t, "Every question is answered. Done to render."), components: controls(t, false, "Done") };
    let step = open[0]!;
    let now = t;
    if (step.kind === "seed" && !(t.body.rolls?.length ?? 0)) {
      now = q.edit(t, { ...t.body, rolls: Array.from({ length: step.rolls }, roll) });
      step = { ...step };
    }
    const view = shown(now, "Answer the question below.");
    view.content = (view.content + "\n\n**" + step.question + "**").slice(0, 1900);
    const rows: ActionRowBuilder<ButtonBuilder>[] = [];
    const add = (index: number, id: string, label: string) => {
      const row = Math.floor(index / 5);
      while (rows.length <= row) rows.push(new ActionRowBuilder<ButtonBuilder>());
      rows[row]!
        .addComponents(new ButtonBuilder().setCustomId(id).setLabel(label.slice(0, 100))
          .setStyle(isOffered(step, label) ? ButtonStyle.Primary : ButtonStyle.Secondary));
    };
    if (step.kind === "choice")
      step.choices.forEach((choice, index) => add(index, `pick:${step.name}:${index}:${code(now)}`, choice.label));
    if (step.kind === "seed") {
      (now.body.rolls ?? []).forEach((value, index) => add(index, `seed:${step.name}:${value}:${code(now)}`, value));
      add(now.body.rolls?.length ?? 0, `seed:${step.name}::${code(now)}`, step.default_label);
      add((now.body.rolls?.length ?? 0) + 1, `roll:${step.name}:${code(now)}`, "Roll again");
    }
    if (step.kind === "text") {
      // Discord puts a text field in a modal and nowhere on a message, and a modal can only be the
      // interaction's own response — so the control that names the operator's question opens it
      // (`modal`, before anything is deferred), and sending the field empty answers with the
      // workflow's own value. A second `/wish <words>` types the same answer from the keyboard.
      add(0, `ask:${step.name}:${code(now)}`, step.question);
    }
    return { ...view, components: [...rows, ...givingUp(now)] };
  }

  function chosen(t: Ticket, step: Step, value: string) {
    if (!value) return "";
    if (step.kind === "choice") {
      const picked = step.choices[Number(value)];
      if (!picked) throw new Notice("That option is no longer offered.");
      return picked.label;
    }
    if (step.kind === "seed") {
      const seed = Number(value);
      if (!Number.isSafeInteger(seed) || seed < 0) throw new Notice("That is not a seed.");
      return value;
    }
    // A typed answer is bounded by the `/wish` option's own cap, not by the modal's: Discord
    // refuses a text input longer than 4000, which is `modalOf`'s business alone.
    return value.slice(0, 6000);
  }

  // Record one answer. An answer that switches a conditional branch off also
  // drops whatever was answered inside it.
  function record(t: Ticket, step: Step, value: string) {
    const route = t.body.route ? c.workflows[t.body.route] : undefined;
    if (!route) throw new Notice("This draft has no workflow yet.");
    if (t.body.stage !== "wizard") throw new Notice("Nothing is open to answer yet. Send the wording again.");
    const options = { ...t.body.options };
    const answer = chosen(t, step, value);
    if (answer) options[step.name] = answer;
    else delete options[step.name];
    // Choosing the default answers the question without writing anything; an
    // answer that switches a conditional branch off also drops whatever was
    // answered, or defaulted, inside it.
    const done = new Set(t.body.done ?? []);
    done.delete(step.name);
    if (!answer) done.add(step.name);
    for (const other of route.steps) {
      if (other.when?.step !== step.name || options[step.name] === stored(other.when.is)) continue;
      delete options[other.name];
      done.delete(other.name);
    }
    return q.edit(t, { ...t.body, options, done: [...done], stage: "wizard" });
  }

  const stepOf = (t: Ticket, name: string) => {
    const step = c.workflows[t.body.route ?? ""]?.steps.find((s) => s.name === name);
    if (!step) throw new Notice("That question is no longer configured.");
    return step;
  };

  // Gate the wording and choose the workflow in one look. Where the workflow offers prompt help, the
  // enhancer then runs as its own turn on the plain route; the wisher sending the wording a second
  // time is the checkpoint before any question is asked.
  async function settle(i: ChatInputCommandInteraction, t: Ticket, restated: boolean) {
    const msg = question(i, wording(t.body));
    const { category } = await advisor.review(msg, undefined, signal, router);
    const route = category ? workflowOf(c, category) : only;
    // A category the operator wrote but no workflow claimed is a legitimate answer with nowhere to
    // go: say which one, and let the wisher rephrase or the operator add the key.
    if (!route) throw new Notice(`Nothing claims the “${category}” category, so no workflow answers it.`);
    // Settle both directions here, before a single question is asked. Either
    // mismatch would otherwise only fail after the GPU has been handed over.
    if (img2img(c.workflows[route]!) !== !!t.body.input)
      throw new Notice(
        t.body.input
          ? "That workflow is text2img: it takes no image of yours. Cancel, then send the wording without it."
          : "That workflow is img2img: attach an image or name a previous wish with @id.",
      );
    const { suggestion, ...body } = t.body;
    // Recording the prompt here is what lets the button later be answered at once:
    // answering a question or rolling a seed changes the wording, but nothing that
    // the gate did not already see. Only `/append` rewrites this field.
    const gated = t.body.prompt;
    // A workflow that offers no prompt help has no wording to settle: the gate and
    // the type gate were its whole first pass, so the menu opens now, with the image
    // the chosen workflow was handed already in view.
    if (restated || !c.workflows[route]!.suggest) return ask(q.edit(t, { ...body, route, stage: "wizard", gated }));
    // The enhancer's own turn: the advisor's plain route, no tools, and no second look at a gate
    // this wording already passed. An empty answer is the model having nothing to add — the dialog
    // then carries the wisher's wording alone, which is what they sent, and no sentence is invented
    // about it.
    const rewritten = (await advisor.enhance(msg, c.suggest_text!, signal)).trim();
    return ask(
      q.edit(t, {
        ...body,
        route,
        stage: "restatement",
        gated,
        ...(rewritten ? { suggestion: rewritten } : {}),
      }),
    );
  }

  async function opened(i: ChatInputCommandInteraction) {
    const p = person(i);
    const open = q.active(p);
    // The dead end is the complaint: name the way out beside the reason.
    if (open && open.status !== "draft") throw new Notice("Your wish is already queued. Use /status, or /cancel to start over.");
    const prompt = validatePrompt(i.options.getString("prompt", true));
    // A draft waiting on a typed answer takes what is sent now as that answer, because its wording
    // already passed the gate and has nothing to restate. An image, or the tag option, means a new
    // wish instead — that is the one thing this shortcut must never swallow.
    const waiting =
      open && !i.options.getAttachment("image") && !i.options.getString("tag") && open.body.route
        ? answered(open, c.workflows[open.body.route]!).at(0)
        : undefined;
    if (open && waiting?.kind === "text") return { t: record(open, waiting, prompt), restated: false, answered: true };
    if (open?.body.route && open.body.stage !== "restatement")
      throw new Notice("Answer the open question, or /cancel the draft first.");
    const upload = i.options.getAttachment("image");
    // A wish is posted with its own @id, written as code, and either the wording or
    // the tag option carries it. Copying it out of that post brings the backticks
    // along too, so both those wrappers are stripped; a value that is still not a
    // published id simply fails the lookup below.
    const named = (i.options.getString("tag") ?? prompt.match(/(?:^|\W)@([0-9a-f]{16})\b/)?.[1])?.replace(/[@`]/g, "");
    if (named && upload) throw new Notice("Choose an image or a tag, not both.");
    // A re-send restates the wording and starts the questions again; anything
    // answered or rolled for the old wording is dropped with it.
    let body: Draft;
    if (open) {
      const { suggestion, rolls, done: _skipped, ...rest } = open.body;
      body = { ...rest, prompt, options: {} };
    } else body = { prompt, policy, options: {}, stage: "restatement" };
    if (named) {
      if (!q.published(named, p)) throw new Notice("Use an image tag published in this channel.");
      body.input = lookup(dir, named);
    }
    if (upload) {
      const data = await download(upload, c.max_image_mb * 1024 * 1024, signal);
      const saved = await shelve(dir, "input", tag(), data);
      if (body.input?.startsWith("input/")) discardUpload(dir, body.input);
      body.input = saved;
    }
    return { t: open ? q.edit(open, body) : q.create(p, body), restated: open?.body.stage === "restatement", answered: false };
  }

  async function confirm(i: Hit, t: Ticket) {
    const route = t.body.route ? c.workflows[t.body.route] : undefined;
    if (!route) throw new Notice("This draft has no workflow yet.");
    if (answered(t, route).length) throw new Notice("Answer the open question first.");
    if (c.rate && q.recent(person(i), c.rate.minutes) >= c.rate.max_per_window)
      throw new Notice(`No more than ${c.rate.max_per_window} wishes per ${c.rate.minutes} minutes.`);
    // The wording was gated when it was settled, so pressing this is answered at
    // once. Only wording appended since that look needs the gate to read it again.
    // Wording appended since the last look needs the gate's judgement, and nothing else: no
    // suggestion was asked for, and no enhancer turn should be spent on one.
    if (t.body.gated !== t.body.prompt) await advisor.gate(question(i, wording(t.body)), signal);
    outputOf(c, route);
    const submitted = q.submit(t, t.body.route!, route.weekly);
    try {
      await publish(client, t, c.channels, { content: "<@" + t.user + "> wished upon a star! 🌠" });
    } catch {
      q.move(submitted, "failed", "the announcement could not be posted, so no render started");
      throw new Notice("Could not announce your wish. No render started.");
    }
    q.notified(submitted);
    // Whether Basalt is free right now is not known here, so nothing is promised:
    // the wish is in, and the result arrives as its own post.
    // The public post is the answer to this press, so the hidden dialog is deleted with it rather
    // than left under the wish to rot.
    return { content: "Wish submitted · `@" + t.id + "`", dismiss: true };
  }

  async function handle(i: Hit): Promise<Reply> {
    if (i.isChatInputCommand() && i.commandName === "wish") {
      const { t, restated, answered: filled } = await opened(i);
      // A question answered from the keyboard: the wording is one the gate already read, so the menu
      // continues from here rather than running the gate a second time over unchanged text.
      if (filled) return ask(t);
      return settle(i, t, restated);
    }
    const { action, t, text } = current(i, q);
    if (action === "status") return ask(t);
    if (action === "cancel") {
      q.move(t, "cancelled");
      if (waiting?.id === t.id) waiting.cancel.abort();
      return { content: "Wish cancelled." };
    }
    if (t.status !== "draft" || t.body.policy !== policy)
      throw new Notice("This draft is no longer current. Use /status or /cancel.");
    if (action === "append") return ask(edit(i, t, q));
    if (i.isChatInputCommand()) throw new Notice("Unknown action.");
    const { step, value } = control(i.customId);
    if (action === "confirm") return confirm(i, t);
    if (action === "roll") {
      const rolled = stepOf(t, step);
      if (rolled.kind !== "seed") throw new Notice("That question is no longer configured.");
      return ask(q.edit(t, { ...t.body, rolls: Array.from({ length: rolled.rolls }, roll) }));
    }
    if (action === "pick" || action === "seed" || action === "fill")
      return ask(record(t, stepOf(t, step), action === "fill" ? (text ?? "").trim() : (value ?? "")));
    throw new Notice("Unknown action.");
  }

  // The text field Discord only offers inside a modal, built one way for both doors: the menu opening
  // it as soon as the question is the open one, and the button reopening it after a dismissal. The
  // grey note is the operator's `placeholder:`, and submitting the field empty answers with the
  // workflow's own value. 4000 is Discord's ceiling for a text input, not a limit of ours.
  const modalOf = (field: Extract<Step, { kind: "text" }>, id: string) =>
    new ModalBuilder()
      .setCustomId(id)
      .setTitle(field.question.slice(0, 45))
      .addComponents(
        new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("text")
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(false)
            .setMaxLength(4000)
            .setPlaceholder((field.placeholder ?? "Optional").slice(0, 100)),
        ),
      );

  // A typed answer needs a modal, which replaces the reply instead of editing
  // it, so it is shown here and the interaction is never deferred.
  async function modal(i: Hit) {
    if (!i.isButton()) return false;
    const { action, step } = control(i.customId);
    if (action !== "ask") return false;
    const t = q.owned(person(i), i.customId.split(":").pop()!);
    const field = stepOf(t, step);
    if (field.kind !== "text") throw new Notice("That question is no longer configured.");
    await i.showModal(modalOf(field, `fill:${step}:${code(t)}`));
    return true;
  }

  async function run(t: Ticket) {
    const cancel = new AbortController();
    waiting = { id: t.id, cancel };
    let job = t;
    try {
      const route = c.workflows[t.route];
      if (!route || t.body.policy !== policy) throw new Error("Changed workflow");
      outputOf(c, route);
      await superviseJob(
        c.supervisor,
        AbortSignal.any([signal, cancel.signal]),
        async (deadline) => {
          deadline.throwIfAborted();
          job = q.move(t, "running");
          await render(c, dir, route, job, deadline, async (data, name) => {
            deadline.throwIfAborted();
            job = q.move(job, "sending");
            await publish(client, t, c.channels, {
              content: "<@" + t.user + ">'s wish came true! 💫\n`@" + t.id + "`",
              files: [{ attachment: data, name }],
            });
            job = q.move(job, "sent");
          });
        },
        c.comfy_dir,
        // Whoever pressed hears once that the machine is not free yet, addressed to
        // them with their own tag; the retries after this stay quiet. A failed notice
        // never costs the render.
        async (why) => {
          try {
            await publish(client, t, c.channels, {
              content:
                "<@" + t.user + "> " + (why === "starting" ? c.busy_starting : c.busy) + " · `@" + t.id + "`",
            });
          } catch {
            console.error("Could not tell the person their wish is waiting.");
          }
        },
      );
    } catch (e) {
      if (cancel.signal.aborted) return;
      const status = q.get(t.id);
      if (status.status === "sent") throw e;
      if (signal.aborted && status.status === "queued") return;
      const reason = (e as Error)?.message ?? String(e);
      q.move(status, "failed", reason);
      // The reason is the whole message here: a wish that failed because ComfyUI never answered,
      // one that rendered nothing and one that timed out mid-post all look identical without it.
      console.error(
        "Wish incomplete: " +
          ((e as Error)?.message ?? e) +
          " — check the service panes, Comfy output and the graph.",
      );
    } finally {
      waiting = undefined;
    }
  }

  async function worker() {
    for (const status of ["running", "sending", "queued"] as const)
      for (const job of q.pending(status, status === "queued", 10000, c.guild_id))
          q.move(job, "failed", "the bot stopped before this wish finished");
    while (!signal.aborted) {
      const job = q.next(c.guild_id);
      if (job) await run(job);
      else await sleep(1000, undefined, { signal }).catch(() => {});
    }
  }
  return {
    commands: [wishCommand(c), ...draftCommands()],
    handle,
    modal,
    worker,
    step: run,
    // Stopping is the other half of the same rule: an unfinished wish dies with this process, so it
    // is cancelled on the way out rather than left for the next one to trip over.
    close: () => {
      q.abandon();
      advisor.close();
    },
  };
}

export async function start(cfg: Settings, directory: string) {
  const c = { ...cfg, comfy_dir: resolve(directory, cfg.comfy_dir) };
  // A previous interruption may have left Comfy running. Repair a verified
  // handoff before depending on Discord, the advisor or a valid workflow.
  await recoverSupervisor(c.supervisor, c.comfy_dir);
  check(cfg, directory);
  const dir = root(directory, cfg.state_dir, "persephone-wish-shelf");
  initShelf(dir);
  return connect(c, dir, (client, q, signal) =>
    wish(c, dir, client, q, signal, new Advisor(readAdapter(c.advisor, directory, c.token_env), dir)),
  );
}


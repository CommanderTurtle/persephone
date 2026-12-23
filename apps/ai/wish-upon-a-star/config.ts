import { z } from "zod";
import { resolve } from "node:path";
import { readFileSync, statSync } from "node:fs";
import { adapter } from "../shared/advisor.ts";
import { common, tokenEnv } from "../shared/discord.ts";
import { Notice, type Draft } from "../shared/queue.ts";
import { supervisorSchema } from "./supervisor/config.ts";

// Everything the bot asks, and everything a changed answer means, is written in
// the app YAML. The repo carries no vocabulary of its own: no step is named
// "aspect" or "seed" here, no output folder is assumed, and no node id appears
// in code. Only the shapes below are fixed.

const label = z.string().trim().min(1).max(100); // Discord caps a button label at 100
// A wait is explained in chat, not on a button, so it is not bound by that cap.
const message = z.string().trim().min(1).max(500);
const question = z.string().trim().min(1).max(300);
const selector = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const value = z.union([z.string().max(4096), z.number(), z.boolean()]);
type Chosen = z.output<typeof value>;
const key = z.union([
  z.int().nonnegative(),
  z
    .string()
    .min(1)
    .max(256)
    .refine((k) => !["constructor", "__proto__", "prototype"].includes(k)),
]);

// A step is one question. Buttons, typed text, or a row of freshly rolled
// numbers (a seed). `when` makes a step conditional on an earlier answer, so a
// workflow can ask for a value only after its owner opted in.
const when = z.strictObject({ step: selector, is: value });
const step = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("choice"),
    name: selector,
    question,
    default: label.optional(),
    when: when.optional(),
    choices: z.array(z.strictObject({ label, value })).min(2).max(25),
  }),
  z.strictObject({
    kind: z.literal("text"),
    name: selector,
    question,
    placeholder: label.optional(),
    when: when.optional(),
  }),
  z.strictObject({
    kind: z.literal("seed"),
    name: selector,
    question,
    rolls: z.int().min(1).max(12),
    default_label: label.default("Default"),
    when: when.optional(),
  }),
]);

// A field writes one answer into the saved workflow. `node` plus `field` names
// an input on a node the operator knows by id; `path` walks any other location in
// the same document, from the node id in. Both must already exist in the file:
// nothing here grows a node, an input or a key that ComfyUI's own export left out.
const binding = z.union([
  z.strictObject({ from: selector, node: z.int().nonnegative(), field: z.string().min(1).max(120) }),
  z.strictObject({ from: selector, path: z.array(key).min(2).max(32) }),
]);
const id = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const plain = z.strictObject({
  workflow: z.string().min(1),
  weekly: z.int().min(1).max(1000),
  // Which categories mean "this tool": the ids from the top-level `categories` block this workflow
  // claims. A wish routed to a claimed id lands here. A name that matches no id simply never wins,
  // and an id two workflows both list goes to whichever was declared first — nothing is checked,
  // and there is no floor.
  success: z.array(id).min(1),
  // The prompt enhancer is one boolean per workflow, whatever its kind: a text2img graph usually
  // wants it, an upscale whose own question carries the description does not, and its first pass
  // then ends at the menu instead of asking for a resend. The instruction the enhancer runs on is
  // written once for the whole file, in `suggest_text` at the top level.
  suggest: z.boolean().default(true),
  // The directory the graph exports its delivery copy into — resolved from `comfy_dir`, so a
  // relative path stays inside ComfyUI's own tree. The untouched clone lands here too unless
  // `pair` names somewhere else.
  output: z.string().min(1),
  // …and leaves the untouched image of the same name here; it is shelved beside the
  // delivery copy, then removed from here once the wish has been posted. One directory is
  // enough: omit `pair` and the clone is looked for beside the delivery file itself. Only
  // name it when the graph writes the untouched image somewhere else.
  pair: z.string().min(1).optional(),
  steps: z.array(step).max(12).default([]),
  fields: z.array(binding).max(512),
});

// An answer is remembered as the label that was pressed, so a condition is
// resolved to that label here, once, at load. The YAML may state either the
// label or the value it maps to; anything else about a question that was never
// offered fails loudly instead of quietly never being asked.
function resolved(route: z.output<typeof plain>, bad: (message: string) => void) {
  for (const [index, s] of route.steps.entries()) {
    // A default may name the value the graph saves rather than the label that offers
    // it, exactly like a condition does; resolving it is what lets that button be
    // presented as the answer on offer. Anything neither label nor value fails below.
    if (s.kind === "choice" && s.default && !s.choices.some((c) => c.label === s.default)) {
      const wanted = stored(s.default);
      const match = s.choices.find((c) => stored(c.value) === wanted);
      if (match) s.default = match.label;
    }
    if (!s.when) continue;
    const prior = route.steps.find((o, at) => o.name === s.when!.step && at < index);
    if (!prior) bad(`Step ${s.name} depends on a question that is asked later`);
    else if (prior.kind !== "choice") bad(`Step ${s.name} cannot depend on ${prior.name}`);
    else {
      const wanted = stored(s.when.is);
      const match = prior.choices.find((c) => c.label === wanted || stored(c.value) === wanted);
      if (match) s.when = { step: prior.name, is: match.label };
      else bad(`Step ${s.name} depends on ${prior.name} answering something never offered`);
    }
  }
}
const route = plain;

export const config = z
  .strictObject({
    ...common,
    token_env: tokenEnv.default("WISH_TOKEN"),
    advisor: adapter,
    comfy_dir: z.string().min(1),
    comfy_url: z
      .string()
      .url()
      .default("http://127.0.0.1:8188")
      .refine(
        (u) => new URL(u).protocol === "http:" && ["127.0.0.1", "localhost"].includes(new URL(u).hostname),
        "Comfy must be reached over loopback",
      ),
    input_dir: z.string().min(1).default("input/persephone"),
    // Set when the graph's own last step clones the exported webp into an untouched image
    // under the same name — a webp clone of a png, say. That shared name is what makes one
    // published wish addressable as two files: the copy that was posted, and the original a
    // later img2img route is handed. With it off, the file the graph exported is the whole
    // picture, so no workflow may name a `pair` directory: nothing would be there to match.
    webp_plugin: z.boolean().default(false),
    supervisor: supervisorSchema,
    // The taxonomy, written once: as many categories as you like, each one a way somebody might
    // ask, and each a choice the router is offered. Twelve asks and six of them meaning "that
    // upscale" is the point. The workflow whose `success` group names the winning id gets the wish;
    // an id no workflow claims answers with nothing, and no wording about it is built in.
    categories: z.array(z.strictObject({ id, criteria: z.string().trim().min(1).max(512) })).min(1),
    workflows: z.record(id, route),
    // The whole instruction set behind the prompt enhancer, used exactly as written, for every
    // workflow that offers one — one key for the file, not one per graph, because the enhancer is a
    // feature and not a per-workflow dialect. The wisher's wording always follows it as the turn, so
    // this ends wherever the prompt is announced. Nothing is built in: a file whose workflows offer
    // help has to say what the help is, and a file that never offers any may leave the key out.
    suggest_text: z.string().trim().min(1).max(8000).optional(),
    rate: z
      .strictObject({ minutes: z.int().min(1).max(1440), max_per_window: z.int().min(1).max(100) })
      .optional(),
    busy: message.default(
      "I'm sorry, another user is generating. No worries, it'll try again in a minute or two — just bear with me.",
    ),
    // Said when the wish only met Basalt reloading after the last render, which is
    // the short wait: it answers again inside a minute.
    busy_starting: message.default(
      "Basalt is still starting back up. No worries, it'll try again in a minute — just bear with me.",
    ),
    max_image_mb: z.int().min(1).max(128).default(40),
  })
  .superRefine((c, ctx) => {
    const bad = (field: string, message: string) => ctx.addIssue({ code: "custom", message, path: [field] });
    const routes = Object.values(c.workflows);
    if (!routes.length || routes.length > 32) bad("workflows", "Expected 1 to 32 workflows");

    if (!c.webp_plugin)
      for (const [name, route] of Object.entries(c.workflows))
        if (route.pair) bad("workflows", "Workflow " + name + " names pair without webp_plugin");
    if (routes.some((route) => route.suggest) && !c.suggest_text)
      bad("suggest_text", "A workflow offers prompt help, so suggest_text must say what it does");
    const reserved = new Set(["prompt", "tag", "input"]);
    for (const r of routes) {
      resolved(r, (message) => bad("workflows", message));
      const asked = new Set<string>();
      for (const s of r.steps) {
        if (asked.has(s.name) || reserved.has(s.name)) bad("workflows", "Step " + s.name + " is reused");
        if (s.kind === "choice") {
          const shown = new Set<string>();
          for (const choice of s.choices) {
            if (shown.has(choice.label)) bad("workflows", "Step " + s.name + " repeats a label");
            shown.add(choice.label);
          }
          if (s.default && !shown.has(s.default)) bad("workflows", "Step " + s.name + " defaults to a hidden label");
        }
        asked.add(s.name);
      }
      const paths = new Set<string>();
      for (const f of r.fields) {
        const from = f.from;
        const target = "node" in f ? "node:" + f.node + "." + f.field : "path:" + f.path.join(".");
        if (paths.has(target)) bad("workflows", "Two fields write " + target);
        paths.add(target);
        if (!reserved.has(from) && !asked.has(from))
          bad("workflows", "Nothing asks for " + from + ", but a field writes it");
        if ("path" in f && !/^\d+$/.test(String(f.path[0])))
          bad("workflows", "Field path " + target + " must start at a node id");
      }
      for (const name of asked)
        if (!r.fields.some((f) => f.from === name))
          bad("workflows", "Step " + name + " changes nothing in " + r.workflow);
    }
  });

export type Settings = z.output<typeof config>;
export type Workflow = z.output<typeof route>;
export type Step = z.output<typeof step>;
type Field = z.output<typeof binding>;

// The question the router is offered: the whole taxonomy, claimed or not, because the operator
// wrote it to describe what people ask. Which workflow a winning id belongs to is resolved by
// `workflowOf`, not here — an unclaimed category is a real answer that happens to mean nothing.
export const routerOf = (c: Settings) => ({
  options: Object.fromEntries(c.categories.map(({ id, criteria }) => [id, { criteria }])),
});

// The first workflow whose `success` group names the id. Nothing claims an id twice on purpose, and
// nothing stops it either: declaration order decides, exactly as the file reads.
export const workflowOf = (c: Settings, category: string) =>
  Object.keys(c.workflows).find((name) => c.workflows[name]!.success.includes(category));

// The questions still worth asking, given what has already been answered. An
// answer is stored as the label the user pressed, so a condition compares
// labels too, and an unanswered step simply leaves the workflow alone.
export const stored = (answer: Chosen) => (typeof answer === "string" ? answer : JSON.stringify(answer));
export function stepsFor(route: Workflow, answers: Record<string, string>) {
  return route.steps.filter((s) => !s.when || answers[s.when.step] === stored(s.when.is));
}

// Answers arrive as the label the user pressed. Only the configured mapping
// turns one into a JSON value, and an unanswered step is simply absent, which
// leaves the workflow's own value in charge.
export function resolveInputs(route: Workflow, draft: Draft) {
  const given = draft.options ?? {};
  const selected: Record<string, string | number | boolean> = {};
  for (const s of route.steps) {
    const value = given[s.name];
    if (value === undefined || value === "") continue;
    if (s.kind === "choice") {
      const choice = s.choices.find((c) => c.label === value);
      if (!choice) throw new Notice("Unknown " + s.name + " selection.");
      selected[s.name] = choice.value;
    } else if (s.kind === "seed") {
      const rolled = Number(value);
      if (!Number.isSafeInteger(rolled) || rolled < 0) throw new Notice("That is not a seed.");
      selected[s.name] = rolled;
    } else selected[s.name] = value;
  }
  const asked = new Set(route.steps.map((s) => s.name));
  for (const name of Object.keys(given))
    if (!asked.has(name)) throw new Notice("An option changed. Start a new request.");
  return selected;
}

// Bindings are applied to the operator's saved document as data, never into a
// command line, a key name or a host path. Every destination must already be
// there, so a renamed input fails instead of quietly growing a new one: the file
// ComfyUI exported is the graph, and this only ever replaces values inside it.
export type ApiDocument = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

// The prompt form ComfyUI's own "Save (API Format)" writes: one entry per node id, each
// carrying its class and inputs. The editor document — a `nodes` array beside a link table
// and subgraph definitions — is not that, and ComfyUI's /prompt will not take it, so it is
// refused by name instead of being submitted and answered with a graph nobody ran.
function apiOf(data: unknown, file: string): ApiDocument {
  const doc = data as { nodes?: unknown };
  if (doc && typeof doc === "object" && Array.isArray(doc.nodes))
    throw new Error(
      file +
        " is the editor document, which ComfyUI does not accept. Export the same workflow as API format over " +
        "this file (Menu → Export → Save (API Format)), or write it from a started ComfyUI with " +
        "bun apps/ai/wish-upon-a-star/export.ts.",
    );
  if (!doc || typeof doc !== "object" || !Object.keys(doc).length) throw new Error(file + " is not a ComfyUI workflow");
  for (const [id, node] of Object.entries(doc)) {
    const at = node as { class_type?: unknown; inputs?: unknown };
    if (!at || typeof at !== "object" || typeof at.class_type !== "string" || !at.inputs || typeof at.inputs !== "object")
      throw new Error(file + " is not a ComfyUI workflow: node " + id + " carries no class and inputs");
  }
  return doc as ApiDocument;
}

function assign(data: unknown, path: (string | number)[], value: unknown) {
  let target: unknown = data;
  for (const [index, k] of path.entries()) {
    if (
      !target ||
      typeof target !== "object" ||
      !Object.hasOwn(target, k) ||
      (Array.isArray(target) && typeof k !== "number")
    )
      throw new Error("Invalid workflow field path");
    const node = target as Record<string, unknown>;
    if (index === path.length - 1) node[k] = value;
    target = node[k];
  }
}

export function load(c: Settings, route: Workflow) {
  const file = resolve(c.comfy_dir, route.workflow);
  if (statSync(file).size > 32 * 1024 * 1024) throw new Error("Workflow too large");
  return { file, data: apiOf(JSON.parse(readFileSync(file, "utf8")) as unknown, file) };
}

// The private per-request graph: the saved document with this wish's answers
// swapped into the places the operator pointed at.
export function patched(c: Settings, route: Workflow, draft: Draft, id: string, input?: string) {
  const hasInput = route.fields.some((f) => f.from === "input");
  if (hasInput !== !!input)
    throw new Notice(
      hasInput ? "This workflow needs an image or @tag." : "This workflow does not use an image.",
    );
  const values: Record<string, unknown> = { ...resolveInputs(route, draft), prompt: draft.prompt, tag: id, input };
  const { data } = load(c, route);
  for (const f of route.fields) {
    const value = values[f.from];
    if (value === undefined) continue;
    if ("node" in f) {
      const inputs = data[String(f.node)]?.inputs as Record<string, unknown> | undefined;
      if (!inputs || !Object.hasOwn(inputs, f.field))
        throw new Error(
          route.workflow + " has no " + f.field + " on node " + f.node + " — re-export it, or point the field at a node that has one",
        );
      inputs[f.field] = value;
      continue;
    }
    assign(data, f.path, value);
  }
  return data;
}

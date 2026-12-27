import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Queue, code, type Person, type Ticket } from "../shared/queue.ts";
import type { Hit } from "../shared/discord.ts";
import { ButtonStyle } from "discord.js";
import { fixture } from "../shared/fixture.ts";
import { config, patched, stepsFor, type Step } from "./config.ts";
import { initShelf, lookup, readWishes, render, runnable, shelfFile } from "./shelf.ts";
import { isOffered, wish, wishCommand } from "./index.ts";

const png = Buffer.from("89504e470d0a1a0a1234", "hex");
const webp = Buffer.concat([Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 "), Buffer.from("0123456789")]);

// Nothing here belongs to anyone's workflow. The values the saved document holds, and
// the wording a person sends, are named once at the top, so an expectation reads them
// from the fixture rather than repeating a fact about somebody's picture.
const savedDraft = "the saved draft";
const savedDescription = "the saved description";
const savedAspect = "1:1 (Square)";
const asking = "a lighthouse at dusk";
const settled = asking + " in fog";
const described = "storm light on the rocks";
// What the two workflows say out loud. None of these is a sentence the app could have built in by
// itself: they are configured here, so an expectation that sees them proves the words came from YAML.
const announced = "wished upon a wishing star 🌠";
const delivered = "'s wish turned real 💫";
const gaveUp = "ran out of luck this time";

// What ComfyUI's own "Save (API Format)" writes for that graph: one entry per node id, its class and
// the inputs its widgets carry, connections as `[id, slot]`. A wish replaces values inside this and
// posts it as it stands, so this is the shape the server is sent — including the shell node that
// exports the result, whose script nobody outside ComfyUI ever rewrites.
const doc = {
  "2256": { class_type: "ResolutionSelector", inputs: { aspect_ratio: savedAspect, megapixels: 1, multiple: 8 } },
  "4473": { class_type: "ComfySwitchNode", inputs: { switch: true } },
  "4496": { class_type: "PrimitiveStringMultiline", inputs: { value: savedDescription } },
  "4497": { class_type: "LoadImage", inputs: { image: "example.png", upload: "image" } },
  "4574": { class_type: "PrimitiveStringMultiline", inputs: { value: savedDraft } },
  "4575": { class_type: "PrimitiveBoolean", inputs: { value: false } },
  "4580": { class_type: "PrimitiveBoolean", inputs: { value: false } },
  "4587": { class_type: "PrimitiveInt", inputs: { value: 0 } },
  "4606": { class_type: "SeedNode", inputs: { seed: 422329154419145 } },
  "9": { class_type: "ComfyShell_RunBashPowerShell", inputs: { script: "pwsh -Command exit", image: ["4497", 0] } },
};

const raw = {
  token_env: "WISH_TOKEN",
  guild_id: "30",
  channels: ["40"],
  advisor: { config: "messaging-example.yaml", profile: "lounge" },
  supervisor: {
    basalt_pane: "basalt",
    comfy_pane: "comfy",
    basalt_command: ["bin/basalt", "serve", "--config", "basalt-config.json"],
    comfy_command: ["uv", "run", "main.py"],
  },
  comfy_dir: ".",
  comfy_url: "http://127.0.0.1:8188",
  input_dir: "input/persephone",
  // Both watch directories belong to the file: one shelf of wishes is watched in one place, and the
  // untouched clone a later img2img wish is handed sits in the second.
  output: "out",
  webp_plugin: true,
  pair: "pre",
  max_image_mb: 40,
  rate: { minutes: 20, max_per_window: 4 },
  // One instruction set for the file, the same shape an operator writes: the enhancer is a feature,
  // not a per-workflow dialect.
  suggest_text: "Polish this wording, then stop.",
  // One of the two ways an admin can be named: the wisher's own Discord id.
  admins: ["20"],

  categories: [
    { id: "imagine", criteria: "Make a new image from a description." },
    { id: "draw", criteria: "Draw or paint something that does not exist yet." },
    { id: "upscale", criteria: "Increase the size or quality of an existing image." },
  ],
  workflows: {
    create: {
      workflow: "gen.json",
      weekly: 14,
      success: ["imagine", "draw"],
      post: { start: announced, end: delivered, fail: gaveUp },
      steps: [
        {
          kind: "choice",
          name: "aspect",
          question: "Pick an aspect ratio.",
          choices: [
            { label: "16:9 (Wallpaper)", value: "16:9 (Widescreen)" },
            { label: "1:1 (Standard)", value: "1:1 (Square)" },
          ],
        },
        {
          kind: "choice",
          name: "extra",
          question: "Would you like to configure the extra pass?",
          choices: [
            { label: "Yes", value: true },
            { label: "No", value: false },
          ],
          default: "No",
        },
        {
          kind: "choice",
          name: "size",
          question: "Select an option.",
          // Stated as the graph value; the app resolves it to the label "Yes".
          when: { step: "extra", is: true },
          choices: [
            { label: "Default", value: 0 },
            { label: "Bigger", value: 2 },
          ],
          default: "Default",
        },
        { kind: "seed", name: "seed", question: "Choose a seed to roll.", rolls: 3, default_label: "Default" },
        {
          kind: "text",
          name: "describe",
          question: "Can you describe the image?",
          placeholder: "Leave blank for defaults",
        },
      ],
      fields: [
        { from: "prompt", node: 4574, field: "value" },
        { from: "aspect", node: 2256, field: "aspect_ratio" },
        { from: "extra", node: 4580, field: "value" },
        { from: "size", node: 4587, field: "value" },
        { from: "seed", node: 4606, field: "seed" },
        { from: "describe", node: 4496, field: "value" },
        { from: "tag", path: ["9", "inputs", "script"] },
      ],
    },
      upscale: {
        workflow: "gen.json",
        weekly: 7,
        success: ["upscale"],
        suggest: false,
        post: { start: announced, end: delivered, fail: gaveUp },
      steps: [
        {
          kind: "choice",
          name: "mode",
          question: "HDR or Standard?",
          choices: [
            { label: "HDR (Default)", value: true },
            { label: "Standard", value: false },
          ],
          default: "HDR (Default)",
        },
        {
          kind: "text",
          name: "describe",
          question: "Can you describe the image?",
          placeholder: "Leave blank for defaults",
        },
      ],
      fields: [
        { from: "input", node: 4497, field: "image" },
        { from: "mode", node: 4473, field: "switch" },
        { from: "describe", node: 4496, field: "value" },
      ],
    },
  },
};

const ids = (view: { components?: readonly unknown[] | undefined }) =>
  (view.components as { components: { data: { custom_id?: string } }[] }[])
    .flatMap((row) => row.components)
    .map((b) => b.data.custom_id);

const labels = (view: { components?: readonly unknown[] | undefined }) =>
  Object.fromEntries(
    (view.components as { components: { data: { custom_id?: string; label?: string } }[] }[])
      .flatMap((row) => row.components)
      .map((b) => [b.data.custom_id ?? "", b.data.label]),
  );

const styles = (view: { components?: readonly unknown[] | undefined }) =>
  Object.fromEntries(
    (view.components as { components: { data: { custom_id?: string; style?: number } }[] }[])
      .flatMap((row) => row.components)
      .map((b) => [b.data.custom_id ?? "", b.data.style]),
  );

const widget = (data: unknown, id: number | string, field: string) =>
  ((data as Record<string, { inputs: Record<string, unknown> }>)[String(id)]?.inputs ?? {})[field];

// A stand-in ComfyUI: it describes the classes the fixture document uses, takes the document with the
// wish's answers swapped in, "renders" by leaving a png in the directory it is told to (`cloneDir`) and cloning it
// into the posted webp in the catch directory, and reports what it was given to run. With
// `posted` false it exports that one png and nothing else — a graph with no clone.
function fakeComfy(comfyDir: string, stem: string, cloneDir = "pre", posted = true, stray?: string) {
  const classes = Object.fromEntries(
    Object.values(doc).map((n) => [
      n.class_type,
      { input: { required: Object.fromEntries(Object.keys(n.inputs).map((k) => [k, ["STRING", {}]])) } },
    ]),
  );
  const runs: { prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }> }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/object_info") return Response.json(classes);
      if (url.pathname === "/prompt" && req.method === "POST") {
        runs.push((await req.json()) as (typeof runs)[0]);
        writeFileSync(join(comfyDir, cloneDir, stem + ".png"), png);
        if (posted) writeFileSync(join(comfyDir, "out", stem + ".webp"), webp);
        if (stray) writeFileSync(join(comfyDir, "out", stray), png);
        return Response.json({ prompt_id: "p1" });
      }
      // A success record only means the run if something was executed: the app treats a graph that ran
      // no nodes as ComfyUI having ignored every output.
      if (url.pathname.startsWith("/history/"))
        return Response.json({ p1: { status: { status_str: "success" }, outputs: { "9": {} } } });
      return new Response("unexpected " + url.pathname, { status: 404 });
    },
  });
  return { url: "http://127.0.0.1:" + server.port, runs, stop: () => server.stop(true) };
}

// A clone is only looked for when the graph is known to make one, and one catch directory
// is enough when the clone sits beside the file that gets posted.
// A file that is neither the posted wish nor its clone has no business appearing in a catch
// directory: it is refused, not left behind for the next run to trip over.
test("a stray file in the delivery directory is refused, not shelved", async () => {
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  const dir = mkdtempSync(join(tmpdir(), "wish-"));
  for (const name of ["out", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  initShelf(dir);
  const comfy = fakeComfy(comfyDir, "single", "out", true, "unrelated.png");
  try {
    const c = config.parse({
      ...raw,
      comfy_dir: comfyDir,
      comfy_url: comfy.url,
      // One catch directory, both names in it: the second directory that would hold a clone is off.
      pair: undefined,
    });
    const t: Ticket = {
      guild: "30",
      channel: "40",
      user: "50",
      id: "0123456789abcdef",
      rev: 1,
      route: "create",
      status: "running",
      submitted: Date.now(),
      error: null,
      body: { prompt: "not mine", options: {}, route: "create" },
    };
    await expect(
      render(c, dir, c.workflows.create!, t, new AbortController().signal, async () => {}),
    ).rejects.toThrow("Unexpected file appeared in");
    expect(readdirSync(join(dir, "output"))).toEqual([]); // nothing half-claimed
    // The attempt is still in the ledger with its reason: a wish that refused to deliver is precisely
    // the history that has to outlive the notice the wisher dismissed.
    expect(readWishes(dir).map((w) => [w.status, w.delivery])).toEqual([["failed", ""]]);
  } finally {
    comfy.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(comfyDir, { recursive: true, force: true });
  }
});

test("a graph that clones nothing may not name a pair directory", () => {
  const one = { ...raw, workflows: { only: raw.workflows.create } };
  expect(() => config.parse({ ...one, webp_plugin: false })).toThrow("pair names a second directory");
});
test("a file whose workflows offer prompt help must say what the enhancer does", () => {
  const { suggest_text: _dropped, ...rest } = raw;
  expect(() => config.parse(rest)).toThrow("A workflow offers prompt help, so suggest_text must say what it does");
});
test("a file that offers no prompt help may leave the instruction set out", () => {
  const { suggest_text: _dropped, ...rest } = raw;
  const off = (route: typeof raw.workflows.create) => ({ ...route, suggest: false });
  expect(() =>
    config.parse({
      ...rest,
      workflows: Object.fromEntries(Object.entries(raw.workflows).map(([n, r]) => [n, off(r)])),
    }),
  ).not.toThrow();
});

test("a clone written beside the delivery file is shelved from one catch directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wish-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  for (const name of ["out", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  initShelf(dir);
  const comfy = fakeComfy(comfyDir, "single", "out");
  const id = "0123456789abcdef";
  try {
    const c = config.parse({
      ...raw,
      comfy_dir: comfyDir,
      comfy_url: comfy.url,
      // One catch directory, both names in it: the second directory that would hold a clone is off.
      pair: undefined,
    });
    const t: Ticket = {
      guild: "30",
      channel: "40",
      user: "50",
      id,
      rev: 1,
      route: "create",
      status: "running",
      submitted: Date.now(),
      error: null,
      body: { prompt: "one directory is enough", options: {}, route: "create" },
    };
    const sent: string[] = [];
    await render(c, dir, c.workflows.create!, t, new AbortController().signal, async (_data, name) => {
      sent.push(name);
    });
    expect(sent).toEqual([id + ".webp"]); // the webp clone is what gets posted
    // Both names the graph wrote stay in ComfyUI's tree: this app watches, copies and posts, and
    // never moves or removes what the graph's own step exported.
    expect(readdirSync(join(comfyDir, "out")).sort()).toEqual(["single.png", "single.webp"]);
    expect(readdirSync(join(dir, "output")).sort()).toEqual([id + ".png", id + ".webp"]);
    expect(readWishes(dir)[0]).toMatchObject({ id, exported: "single", output: "out", pair: null });
  } finally {
    comfy.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(comfyDir, { recursive: true, force: true });
  }
});

// The graph's own step reuses names and nothing here prunes the directories it writes, so a lookalike
// an earlier run left behind must not become the untouched original the next upscale is handed.
test("an earlier run's lookalike in the pair directory is not the clone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wish-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  for (const name of ["out", "pre", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  initShelf(dir);
  // The lookalike: the stem this run will export under, under a name the delivery copy does not claim,
  // left behind by a wish that has long since been posted. Name alone cannot tell the two apart.
  writeFileSync(join(comfyDir, "pre", "aged.jpg"), png);
  const comfy = fakeComfy(comfyDir, "aged", "pre");
  const id = "0123456789abcdef";
  try {
    const c = config.parse({ ...raw, comfy_dir: comfyDir, comfy_url: comfy.url });
    const t: Ticket = {
      guild: "30",
      channel: "40",
      user: "50",
      id,
      rev: 1,
      route: "create",
      status: "running",
      submitted: Date.now(),
      error: null,
      body: { prompt: "the name came round again", options: {}, route: "create" },
    };
    const sent: string[] = [];
    await render(c, dir, c.workflows.create!, t, new AbortController().signal, async (_data, name) => {
      sent.push(name);
    });
    expect(sent).toEqual([id + ".webp"]);
    // The fresh png is the untouched original; the jpg that was already sitting there never joins the
    // shelf, and the row says which of the two an upscale would be handed.
    expect(readdirSync(join(dir, "output")).sort()).toEqual([id + ".png", id + ".webp"]);
    expect(readWishes(dir)[0]).toMatchObject({
      id,
      exported: "aged",
      output: "out",
      pair: "pre",
      source: "output/" + id + ".png",
    });
    expect(readFileSync(join(dir, "output", id + ".png"))).toEqual(png);
    expect(readFileSync(join(comfyDir, "pre", "aged.jpg"))).toEqual(png);
  } finally {
    comfy.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(comfyDir, { recursive: true, force: true });
  }
});

// The plainest configuration there is: one exported file, nothing cloned, nothing beside it.
test("a graph with no clone posts the single file it exported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wish-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  for (const name of ["out", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  initShelf(dir);
    const comfy = fakeComfy(comfyDir, "plain", "out", false);
    const id = "f0f0f0f0f0f0f0f0";
    const second = "f0f0f0f0f0f0f0f1";
  try {
    const c = config.parse({
      ...raw,
      webp_plugin: false,
      comfy_dir: comfyDir,
      comfy_url: comfy.url,
      // Without the clone there is nothing to name: the second directory is switched off for the file.
      pair: undefined,
    });
    const t: Ticket = {
      guild: "30",
      channel: "40",
      user: "50",
      id,
      rev: 1,
      route: "create",
      status: "running",
      submitted: Date.now(),
      error: null,
      body: { prompt: "just one file", options: {}, route: "create" },
    };
    const sent: string[] = [];
    await render(c, dir, c.workflows.create!, t, new AbortController().signal, async (_data, name) => {
      sent.push(name);
    });
    expect(sent).toEqual([id + ".png"]);
    // Left exactly where the graph wrote it, which is the whole of the watcher's contract.
    expect(readdirSync(join(comfyDir, "out"))).toEqual(["plain.png"]);
    expect(readdirSync(join(dir, "output"))).toEqual([id + ".png"]);
    expect(readWishes(dir)[0]).toMatchObject({
      id,
      delivery: "output/" + id + ".png",
      source: null,
      exported: "plain",
    });
    // A second wish adds a row of its own: one per posted wish, oldest first, never a
    // history that holds only the newest.
    const again: Ticket = { ...t, id: second, submitted: Date.now() + 1 };
    await render(c, dir, c.workflows.create!, again, new AbortController().signal, async () => {});
    expect(readWishes(dir).map((w) => w.id)).toEqual([id, second]);
    expect(readdirSync(join(dir, "output")).sort()).toEqual([id + ".png", second + ".png"]);
  } finally {
    comfy.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(comfyDir, { recursive: true, force: true });
  }
});

test("the answer a step presents as the one on offer is the one the workflow carries", () => {
  const c = config.parse(raw);
  const steps = Object.fromEntries(c.workflows.create!.steps.map((step) => [step.name, step])) as Record<
    string,
    Step
  >;
  const mode = c.workflows.upscale!.steps[0]!;
  expect(isOffered(mode, "HDR (Default)")).toBe(true);
  expect(isOffered(mode, "Standard")).toBe(false);
  expect(isOffered(steps.extra!, "No")).toBe(true);
  expect(isOffered(steps.extra!, "Yes")).toBe(false);
  expect(isOffered(steps.seed!, "Default")).toBe(true);
  // An aspect ratio declares its default as a graph value, not a label, so no
  // button is offered and the seven read the same.
  expect(isOffered(steps.aspect!, "16:9 (Wallpaper)")).toBe(false);
});

test("a default stated as the value the graph saves is resolved to the label it offers", () => {
  const stated = (def: string) => ({
    ...raw,
    workflows: {
      ...raw.workflows,
      create: {
        ...raw.workflows.create,
        steps: raw.workflows.create.steps.map((s) => (s.name === "aspect" ? { ...s, default: def } : s)),
      },
    },
  });
  // The graph's own widget holds "1:1 (Square)", which is what the third button offers.
  const steps = config.parse(stated("1:1 (Square)")).workflows.create!.steps;
  const aspect = steps.find((s) => s.name === "aspect")!;
  expect(isOffered(aspect, "1:1 (Standard)")).toBe(true);
  expect(isOffered(aspect, "16:9 (Wallpaper)")).toBe(false);
  expect(config.safeParse(stated("tallest landscape")).success).toBe(false);
});

test("a condition stated as a graph value is resolved to the label an answer stores", () => {
  const c = config.parse(raw);
  expect(c.workflows.create!.steps[2]!.when).toEqual({ step: "extra", is: "Yes" });
  expect(stepsFor(c.workflows.create!, {}).map((s) => s.name)).toEqual([
    "aspect",
    "extra",
    "seed",
    "describe",
  ]);
  expect(stepsFor(c.workflows.create!, { extra: "Yes" }).map((s) => s.name)).toContain("size");
  // A condition on something the question never offers cannot ever match.
  const step = raw.workflows.create.steps[2]!;
  for (const change of [
    { ...step, when: { step: "extra", is: "Maybe" } },
    { ...step, when: { step: "seed", is: "Yes" } },
    { ...step, when: { step: "describe", is: "Yes" } },
  ])
    expect(config.safeParse({ ...raw, workflows: { ...raw.workflows, create: { ...raw.workflows.create, steps: [raw.workflows.create.steps[0]!, raw.workflows.create.steps[1]!, change] } } }).success).toBe(false);
});

test("the wizard, the answers and the workflow each stay inside what the app YAML declared", () => {
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  const c = config.parse({ ...raw, comfy_dir: comfyDir });
  const slash = wishCommand(c).toJSON();
  expect(slash.options?.map((o) => o.name)).toEqual(["prompt", "image", "tag"]);
  const answers = { aspect: "16:9 (Wallpaper)", extra: "Yes", size: "Bigger", seed: "1234", describe: described };
  const before = JSON.stringify(doc);
  const patchedDoc = patched(c, c.workflows.create!, { prompt: asking, options: answers }, "aabbccddeeff0011");
  expect(widget(patchedDoc, 4574, "value")).toBe(asking);
  expect(widget(patchedDoc, 2256, "aspect_ratio")).toBe("16:9 (Widescreen)");
  expect(widget(patchedDoc, 4580, "value")).toBe(true);
  expect(widget(patchedDoc, 4587, "value")).toBe(2);
  expect(widget(patchedDoc, 4606, "seed")).toBe(1234);
  expect(widget(patchedDoc, 4496, "value")).toBe(described);
  expect(widget(patchedDoc, 9, "script")).toBe("aabbccddeeff0011");
  expect(JSON.stringify(doc)).toBe(before); // the operator's file is never mutated
  // Unanswered steps leave the saved value alone, and a workflow with no image
  // field refuses one.
  const plain = patched(c, c.workflows.create!, { prompt: "only this" }, "aabbccddeeff0011");
  expect(widget(plain, 2256, "aspect_ratio")).toBe(savedAspect);
  expect(widget(plain, 4587, "value")).toBe(0);
  expect(() => patched(c, c.workflows.create!, { prompt: "x" }, "aabbccddeeff0011", "in/a.png")).toThrow("does not use an image");
  expect(() => patched(c, c.workflows.upscale!, { prompt: "x", options: { mode: "Standard" } }, "aabbccddeeff0011")).toThrow("needs an image");
  expect(
    widget(patched(c, c.workflows.upscale!, { prompt: "x", options: { mode: "Standard" } }, "id", "persephone/a.png"), 4473, "switch"),
  ).toBe(false);
  // An optional description works in both directions: filled in, it is the string
  // the graph is handed; left out, the document's own string runs untouched.
  expect(
    widget(
      patched(
        c,
        c.workflows.upscale!,
        { prompt: "x", options: { describe: described } },
        "id",
        "persephone/a.png",
      ),
      4496,
      "value",
    ),
  ).toBe(described);
  expect(widget(patched(c, c.workflows.upscale!, { prompt: "x", options: {} }, "id", "persephone/a.png"), 4496, "value")).toBe(
    savedDescription,
  );
  // Duplicate destinations, an absent widget and a step that changes nothing.
  const route = raw.workflows.create;
  expect(
    config.safeParse({
      ...raw,
      workflows: { ...raw.workflows, create: { ...route, fields: [...route.fields, { from: "input", node: 4574, field: "value" }] } },
    }).success,
  ).toBe(false);
  expect(
    config.safeParse({
      ...raw,
      workflows: { ...raw.workflows, create: { ...route, fields: route.fields.map((f) => (f.from === "seed" ? { ...f, field: "nope" } : f)) } },
    }).success,
  ).toBe(true); // an absent widget only fails when the wish is built
  expect(
    config.safeParse({
      ...raw,
      workflows: { ...raw.workflows, create: { ...route, fields: route.fields.filter((f) => f.from !== "aspect") } },
    }).success,
  ).toBe(false);
});

test("each /wish restates then asks only the open questions, and confirm sends one render", async () => {
  // Two separate roots: the app's private state, and ComfyUI's own tree.
  const dir = mkdtempSync(join(tmpdir(), "wish-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  for (const name of ["out", "pre", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  const q = new Queue(dir);
  initShelf(dir);
  const { client, posted, hit, modals, p } = fixture();
  const comfy = fakeComfy(comfyDir, "1122334455");
  const c = config.parse({ ...raw, comfy_dir: comfyDir, comfy_url: comfy.url });
  const signal = new AbortController().signal;
  const asks: string[] = [];
  const instructions: (string | undefined)[] = [];
  let suggested = "add the hour";
  const bot = wish(
    c,
    dir,
    client,
    q,
    signal,
    {
      close() {},
      // Appended wording is re-gated on confirm, not refined: record which path looked at it.
      async gate(m) {
        asks.push(m.text);
      },
      async review(m, _instruction, _signal, routes) {
        asks.push(m.text);
        // The router answers in categories; the keygroups in the fixture map them back to a workflow.
        const category = m.text.includes("edit!") ? "upscale" : "imagine";
        return routes ? { category } : {};
      },
      // The enhancer is its own turn: the configured instruction arrives verbatim, and an empty
      // answer is a real answer, not a failure.
      async enhance(_m, instruction) {
        instructions.push(instruction);
        return suggested;
      },
    },
    async (_, s, run) => run(s),
  );
  try {
    // First /wish: gated, routed, and handed back with the suggestion. Nothing
    // is asked until the wording is sent a second time.
    const first = await bot.handle(hit("wish", { prompt: asking }));
    const t = q.active(p)!;
    expect(t.body.stage).toBe("restatement");
    expect(t.body.route).toBe("create");
    expect(t.body.suggestion).toBe("add the hour");
    // The rewrite is on screen in the first dialog, not merely filed on the ticket: a suggestion
    // that never reached the wisher is the whole reason this flow exists.
    expect(String(first.content)).toContain("add the hour");
    // The configured instruction set reaches the enhancer verbatim.
    expect(instructions).toEqual(["Polish this wording, then stop."]);
    expect(posted).toHaveLength(0);
    // Answering a question that is not open yet is refused, on the ticket this wish opened.
    await expect(bot.handle(hit("pick:aspect:0:" + code(t)))).rejects.toThrow("Settle the wording above first");
    // The checkpoint has doors now, and the field opens holding the rewrite: adopting what the
    // enhancer offered used to mean retyping the whole wish under a slash command.
    expect(ids(first)).toEqual([`keep:${code(t)}`, `write:${code(t)}`, `use:${code(t)}`, `cancel:${code(t)}`]);
    expect(await bot.modal!(hit(`write:${code(t)}`))).toBe(true);
    expect(JSON.stringify((modals[0] as { toJSON(): unknown }).toJSON())).toContain("add the hour");
    // A rewrite too long to share one message with the original keeps its own hidden message
    // instead of being sliced off the end of the first.
    await bot.handle(hit("cancel:" + code(t)));
    suggested = "hold the hour and the tide, ".repeat(90);
    await bot.handle(hit("wish", { prompt: asking }));
    const split = await bot.handle(hit("status"));
    expect(String(split.content)).not.toContain("hold the hour");
    expect(split.more).toHaveLength(1);
    expect(String(split.more![0]!.content)).toContain("**Suggested**");
    // The same draft carries on: the re-send is the checkpoint, not a fresh wish.
    suggested = "add the hour";
    await bot.handle(hit("wish", { prompt: settled }));
    let now = q.active(p)!;
    expect(now.body.prompt).toBe(settled);
    expect(now.body.stage).toBe("wizard");
    // Aspect: the two configured buttons, and nothing else.
    let view = await bot.handle(hit("status"));
    expect(view.content).toContain("Pick an aspect ratio");
    expect(ids(view)).toEqual([`pick:aspect:0:${code(now)}`, `pick:aspect:1:${code(now)}`, `cancel:${code(now)}`]);    // An aspect ratio states its default as a graph value, so no button is offered
    // and all seven read the same.
    expect([styles(view)[`pick:aspect:0:${code(now)}`], styles(view)[`pick:aspect:1:${code(now)}`]]).toEqual([
      ButtonStyle.Secondary,
      ButtonStyle.Secondary,
    ]);
    await bot.handle(hit("pick:aspect:0:" + code(now)));
    now = q.active(p)!;
    expect(now.body.options).toEqual({ aspect: "16:9 (Wallpaper)" });
    await bot.handle(hit("pick:extra:1:" + code(now))); // No
    now = q.active(p)!;
    expect(now.body.options!.extra).toBe("No");
    expect(now.body.options!.size).toBeUndefined(); // the opted-out question was never asked
    view = await bot.handle(hit("status"));
    expect(view.content).toContain("Choose a seed to roll");
    now = q.active(p)!;
    expect(now.body.rolls).toHaveLength(3);
    // The workflow's own seed is presented as the answer on offer.
    expect(styles(view)[`seed:seed::${code(now)}`]).toBe(ButtonStyle.Primary);
    expect(styles(view)[`seed:seed:${now.body.rolls![0]!}:${code(now)}`]).toBe(ButtonStyle.Secondary);
    const seed = now.body.rolls![1]!;
    await bot.handle(hit(`seed:seed:${seed}:${code(now)}`));
    now = q.active(p)!;
    expect(now.body.options!.seed).toBe(seed);
    // A typed question keeps its own words in the body and puts a short affordance on the button: a
    // button is 80 characters wide and an operator's question is whatever they wrote, and the wish
    // that ran into that refused to offer any way to answer at all. The body names both doors, and
    // the field it opens is capped where Discord caps a text input — 6000 was refused outright, which
    // is how a wisher ended up with an error and nothing to type into. Skipping leaves the value alone.
    view = await bot.handle(hit("status"));
    expect(view.content).toContain("Can you describe the image");
    expect(view.content).toContain("/wish again with it");
    expect(labels(view)[`ask:describe:${code(now)}`]).toBe("Type an answer");
    expect(await bot.modal!(hit(`ask:describe:${code(now)}`))).toBe(true);
    expect(JSON.stringify((modals[0] as { toJSON(): unknown }).toJSON())).toContain('"max_length":4000');
    await bot.handle(hit(`pick:describe::${code(now)}`));
    now = q.active(p)!;
    expect(now.body.options!.describe).toBeUndefined();
    view = await bot.handle(hit("status"));
    expect(ids(view)).toEqual([`confirm:${code(now)}`, `cancel:${code(now)}`]);
    expect(labels(view)).toEqual({ [`confirm:${code(now)}`]: "Done", [`cancel:${code(now)}`]: "Cancel" });

    // The gate already read this exact prompt, so the button answers at once: the
    // announcement is not waiting on another look at the model.
    await bot.handle(hit("confirm:" + code(now)));
    expect(posted[0]?.content).toBe("<@20> " + announced);
    expect(asks).toHaveLength(3); // gate+route, the gate on the resend, then the suggestion
    const job = q.next("30")!;
    expect(job.route).toBe("create");
    await bot.step(job);
    expect(q.get(job.id).status).toBe("sent");
    expect(posted).toHaveLength(2);
    // The line that carries the picture is the workflow's own, mention first, wish id last — the id
    // is built in because it is how a later img2img wish names this one back.
    expect(posted[1]?.content).toBe("<@20> " + delivered + "\n`@" + job.id + "`");
    expect((posted[1]?.files?.[0] as { name?: string } | undefined)?.name).toBe(job.id + ".webp");
    // ComfyUI's two directories still hold what its step wrote; the shelf keeps its own copies.
    expect(readdirSync(join(comfyDir, "out"))).toEqual(["1122334455.webp"]);
    expect(readdirSync(join(comfyDir, "pre"))).toEqual(["1122334455.png"]);
    expect(readdirSync(join(dir, "output"))).toEqual([job.id + ".png", job.id + ".webp"]);
    expect(lookup(dir, job.id)).toBe("output/" + job.id + ".png"); // an upscale gets the untouched png
    expect(readFileSync(shelfFile(dir, lookup(dir, job.id)))).toEqual(png);
    // The durable history names what the graph exported under, where each copy went, who wished and
    // what they answered: the queue row is emptied when a wish ends, so this is the only copy of the
    // wording and the answers that outlives it.
    const postedRow = readWishes(dir).find((w) => w.id === job.id)!;
    expect(postedRow).toMatchObject({
      route: "create",
      delivery: "output/" + job.id + ".webp",
      source: "output/" + job.id + ".png",
      exported: "1122334455",
      output: "out",
      pair: "pre",
      status: "sent",
      usr: "20",
      prompt: settled,
    });
    expect(JSON.parse(postedRow.choices)).toMatchObject({ aspect: "16:9 (Wallpaper)", seed });
    expect(comfy.runs[0]!.prompt["4574"]!.inputs.value).toBe(settled);
    expect(comfy.runs[0]!.prompt["2256"]!.inputs.aspect_ratio).toBe("16:9 (Widescreen)");
    expect(comfy.runs[0]!.prompt["4580"]!.inputs.value).toBe(false);
    expect(comfy.runs[0]!.prompt["4587"]!.inputs.value).toBe(0); // never answered, so the saved value runs
    expect(comfy.runs[0]!.prompt["4606"]!.inputs.seed).toBe(Number(seed));
    expect(readFileSync(join(comfyDir, "gen.json"), "utf8")).toBe(JSON.stringify(doc));
    expect(readdirSync(join(dir, "runs"))).toEqual([]);

    // A later upscale names that wish and is handed the source image. This workflow
    // offers no prompt help, so its first pass is the menu: gate, type gate, questions,
    // with the image it will really use shown beside them. The target was named by
    // pasting the @id straight out of the post, where it sits between backticks.
    await bot.handle(hit("wish", { prompt: "edit! `@" + job.id + "`" }));
    const up = q.active(p)!;
    expect(up.body.route).toBe("upscale");
    expect(up.body.stage).toBe("wizard");
    expect(up.body.input).toBe(lookup(dir, job.id));
    expect(((await bot.handle(hit("status"))).files?.[0] as { name?: string } | undefined)?.name).toBe(job.id + ".png");
    view = await bot.handle(hit("status"));
    expect(view.content).toContain("HDR or Standard?");
    expect([styles(view)[`pick:mode:0:${code(up)}`], styles(view)[`pick:mode:1:${code(up)}`]]).toEqual([
      ButtonStyle.Primary,
      ButtonStyle.Secondary,
    ]);
    await bot.handle(hit(`pick:mode:0:${code(up)}`)); // HDR, the answer on offer
    now = q.active(p)!;
    await bot.handle(hit(`pick:describe::${code(now)}`)); // blank: the graph's own string runs
    now = q.active(p)!;
    const gated = asks.length;
    // Words appended after the gate read the prompt are gated again before the button
    // answers, and then the wish is announced and run like any other.
    await bot.handle(hit("append", { prompt: "smoother skin" }));
    now = q.active(p)!;
    await bot.handle(hit(`confirm:${code(now)}`));
    expect(asks.length).toBe(gated + 1);
    expect(posted[2]?.content).toContain("🌠");
    const upJob = q.next("30")!;
    expect(upJob.route).toBe("upscale");
    await bot.step(upJob);
    expect(q.get(upJob.id).status).toBe("sent");
    expect(posted).toHaveLength(4);
    expect(posted[3]?.content).toContain(delivered);
    expect((posted[3]?.files?.[0] as { name?: string } | undefined)?.name).toBe(upJob.id + ".webp");
    const second = comfy.runs.at(-1)!;
    // Staged again under this wish's own id, as the untouched png, never the posted webp.
    expect(second.prompt["4497"]!.inputs.image).toBe("persephone/" + upJob.id + ".png");
    expect(second.prompt["4473"]!.inputs.switch).toBe(true);
    expect(second.prompt["4496"]!.inputs.value).toBe(savedDescription);
    // A tag pasted straight out of the post, backticks and all, names the same wish.
    await bot.handle(hit("wish", { prompt: "edit! smoother", tag: "`@" + job.id + "`" }));
    expect(q.active(p)!.body.route).toBe("upscale");
    expect(q.active(p)!.body.input).toBe(lookup(dir, job.id));
    await bot.handle(hit("cancel"));
    expect(q.next("30")).toBeUndefined();
    // An image that the wording does not need is refused before any question,
    // not after the panes have been handed over.
    await expect(bot.handle(hit("wish", { prompt: "paint me a brand new queen", tag: job.id }))).rejects.toThrow(
      "That workflow is text2img",
    );
    await bot.handle(hit("cancel"));
  } finally {
    comfy.stop();
    bot.close();
    q.close();
    rmSync(comfyDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// A wish app with its own private state and its own ComfyUI tree, and a fake
// advisor that always routes to the workflow it is told about.
function standup(route = "create", deferral?: "starting" | "decoding", suggest = "", stray?: string) {
  const dir = mkdtempSync(join(tmpdir(), "wish-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  for (const name of ["out", "pre", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  const q = new Queue(dir);
  initShelf(dir);
  const { client, hit, posted, p, modals } = fixture();
  const comfy = fakeComfy(comfyDir, "2233445566", "pre", true, stray);
  const c = config.parse({ ...raw, comfy_dir: comfyDir, comfy_url: comfy.url });
  const bot = wish(
    c,
    dir,
    client,
    q,
    new AbortController().signal,
    {
      close() {},
      async gate() {},
      async review(_m, _i, _s, routes) {
        return routes ? { category: route === "create" ? "imagine" : "upscale" } : {};
      },
      async enhance() {
        return suggest;
      },
    },
    async (_, s, run, _dir, report) => {
      // The machine is not free yet: the app is told once, before the wait.
      if (deferral) await report?.(deferral);
      return run(s);
    },
  );
  return {
    comfy,
    dir,
    comfyDir,
    posted,
    modals,
    q,
    bot,
    hit,
    p,
    close: () => {
      comfy.stop();
      bot.close();
      q.close();
      rmSync(comfyDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// The wording sent twice, then every question create asks: two buttons, the
// saved seed, and a typed description. A wish is left at the confirm button.
async function asked(w: ReturnType<typeof standup>) {
  const { bot, hit, q, p } = w;
  for (let n = 0; n < 2; n++) await bot.handle(hit("wish", { prompt: asking }));
  let t = q.active(p)!;
  for (const id of ["pick:aspect:1", "pick:extra:1"]) {
    await bot.handle(hit(`${id}:${code(t)}`));
    t = q.active(p)!;
  }
  await bot.handle(hit(`seed:seed::${code(t)}`));
  t = q.active(p)!;
  await bot.handle(hit(`fill:describe:${code(t)}`, { text: described }));
  return q.active(p)!;
}

// Two people, one machine, both pressing the button while Basalt is still coming back
// after the last render: neither is turned away, both are announced at once, and each
// is told once, in their own words, that the machine is on its way.
test("a machine that is not free yet reassures instead of refusing", async () => {
  const w = standup("create", "starting");
  const { bot, hit, q, posted, p } = w;
  try {
    await asked(w); // one person parked at the Done button
    const mine = q.active(p)!;
    const theirs = { ...p, user: "90" };
    for (let n = 0; n < 2; n++) await bot.handle(hit("wish", { prompt: asking }, "90"));
    let t = q.active(theirs)!;
    // The last two answers choose the workflow's own value, so their value segment is empty.
    for (const id of ["pick:aspect:1", "pick:extra:1", "seed:seed:", "pick:describe:"]) {
      await bot.handle(hit(`${id}:${code(t)}`, {}, "90"));
      t = q.active(theirs)!;
    }
    expect((await bot.handle(hit(`confirm:${code(t)}`, {}, "90"))).content).toContain("Wish submitted");
    expect((await bot.handle(hit(`confirm:${code(mine)}`))).content).toContain("Wish submitted");
    // Nothing was refused and nothing was said about the machine: both wishes are in,
    // and both people heard the star.
    expect(posted.map((m) => String(m.content)).filter((m) => m.includes("🌠"))).toHaveLength(2);
    for (let n = 0; n < 2; n++) {
      // One at a time: the queue hands over the next wish only once this one is done.
      const job = q.next("30")!;
      await bot.step(job);
      expect(q.get(job.id).status).toBe("sent");
    }
    const texts = posted.map((m) => String(m.content));
    // Each person heard it exactly once, about their own wish, whatever order the two
    // renders happened to run in.
    const notices = texts.filter((m) => m.includes("still starting back up"));
    expect(new Set(notices.map((m) => m.match(/<@(\d+)>/)?.[1]))).toEqual(new Set(["20", "90"]));
    expect(notices).toHaveLength(2);
    expect(texts.filter((m) => m.includes(delivered))).toHaveLength(2);
  } finally {
    w.close();
  }
});

test("choosing a default answers a question without writing a value, and a typed answer is recorded", async () => {
  const w = standup();
  const { bot, hit, q, p } = w;
  try {
    for (let n = 0; n < 2; n++) await bot.handle(hit("wish", { prompt: asking }));
    let t = q.active(p)!;
    await bot.handle(hit(`pick:aspect:1:${code(t)}`));
    t = q.active(p)!;
    await bot.handle(hit(`pick:extra:1:${code(t)}`));
    t = q.active(p)!;
    const rolls = t.body.rolls!;
    expect(rolls).toHaveLength(3);
    await bot.handle(hit(`roll:seed:${code(t)}`)); // a fresh set of offered seeds
    t = q.active(p)!;
    expect(t.body.rolls).toHaveLength(3);
    expect(t.body.rolls).not.toEqual(rolls);
    t = q.active(p)!;
    await bot.handle(hit(`seed:seed::${code(t)}`)); // Default: the saved seed stays
    t = q.active(p)!;
    expect(t.body.options!.seed).toBeUndefined();
    expect(t.body.done).toEqual(["seed"]);
    await bot.handle(hit(`fill:describe:${code(t)}`, { text: "  " + described + "  " }));
    t = q.active(p)!;
    expect(t.body.options!.describe).toBe(described);
    expect(t.body.done).toEqual(["seed"]); // answering one question leaves another answered alone
    expect(ids(await bot.handle(hit("status")))).toEqual([`confirm:${code(t)}`, `cancel:${code(t)}`]);
  } finally {
    w.close();
  }
});

test("a file an earlier run left in the catch directory is never claimed by this one", async () => {
  const w = standup();
  const { bot, hit, q, p, comfyDir, dir } = w;
  try {
    writeFileSync(join(comfyDir, "out", "1122334455.webp"), webp);
    const t = await asked(w);
    await bot.handle(hit(`confirm:${code(t)}`));
    const job = q.next("30")!;
    await bot.step(job);
    expect(q.get(job.id).status).toBe("sent");
    // The earlier run's file is still there and so is this run's: nothing inside ComfyUI's tree moves,
    // and only what appeared after submission was ever claimed.
    expect(readdirSync(join(comfyDir, "out")).sort()).toEqual(["1122334455.webp", "2233445566.webp"]);
    expect(lookup(dir, job.id)).toBe("output/" + job.id + ".png");
  } finally {
    w.close();
  }
});

test("four wishes accepted inside the configured window refuse a fifth", async () => {
  const w = standup();
  const { bot, hit, q, p } = w;
  try {
    for (let n = 0; n < 4; n++) {
      const earlier = q.submit(q.create(p, { prompt: "earlier " + n, route: "create", options: {} }), "create", 14);
      q.move(q.move(q.move(earlier, "running"), "sending"), "sent");
    }
    const t = await asked(w);
    await expect(bot.handle(hit(`confirm:${code(t)}`))).rejects.toThrow("4 wishes per 20 minutes");
  } finally {
    w.close();
  }
});

test("cancelling while Basalt is being waited for never starts a render", async () => {
  // Two separate roots: the app's private state, and ComfyUI's own tree.
  const dir = mkdtempSync(join(tmpdir(), "wish-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  for (const name of ["out", "pre", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  const q = new Queue(dir);
  const { client, hit, p } = fixture();
  const c = config.parse({ ...raw, comfy_dir: comfyDir });
  const bot = wish(
    c,
    dir,
    client,
    q,
    new AbortController().signal,
    {
      close() {},
      async gate() {},
      async review(_m, _i, _s, routes) {
        return routes ? { category: "imagine" } : {};
      },
      async enhance() {
        return "";
      },
    },
    async (_, s) => new Promise((_, reject) => s.addEventListener("abort", () => reject(s.reason))),
  );
  try {
    await bot.handle(hit("wish", { prompt: "garden" }));
    let t = q.active(p)!;
    await bot.handle(hit("wish", { prompt: "garden" }));
    t = q.active(p)!;
    await bot.handle(hit("pick:aspect:0:" + code(t)));
    t = q.active(p)!;
    await bot.handle(hit("pick:extra:1:" + code(t)));
    t = q.active(p)!;
    await bot.handle(hit(`seed:seed::${code(t)}`));
    t = q.active(p)!;
    await bot.handle(hit(`pick:describe::${code(t)}`));
    t = q.active(p)!;
    await bot.handle(hit("confirm:" + code(t)));
    const job = q.next("30")!;
    const pending = bot.step(job);
    await bot.handle(hit("cancel"));
    await pending;
    expect(q.get(job.id).status).toBe("cancelled");
  } finally {
    bot.close();
    q.close();
    rmSync(comfyDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// The text field Discord builds lives in a modal, and a modal cannot follow a deferred reply — so a
// wisher who would rather type has the command itself: while a typed question is the open one, the
// words sent now are the answer, and the wording that already passed the gate is not restated.
test("the words sent while a typed question is open answer that question", async () => {
  const w = standup("create");
  const { bot, hit, q, p } = w;
  try {
    for (let n = 0; n < 2; n++) await bot.handle(hit("wish", { prompt: asking }));
    let t = q.active(p)!;
    for (const id of ["pick:aspect:1", "pick:extra:1"]) {
      await bot.handle(hit(`${id}:${code(t)}`));
      t = q.active(p)!;
    }
    await bot.handle(hit(`seed:seed::${code(t)}`));
    t = q.active(p)!;
    expect((await bot.handle(hit("status"))).content).toContain("Can you describe the image");
    // An image on that command means a new wish, so it is refused rather than typed into the field.
    let refused = "";
    try {
      await bot.handle(hit("wish", { prompt: described, image: { id: "7" } }));
    } catch (e) {
      refused = (e as Error).message;
    }
    expect(refused).toContain("Answer the open question");
    expect(q.active(p)!.body.options!.describe).toBeUndefined();
    const view = await bot.handle(hit("wish", { prompt: described }));
    t = q.active(p)!;
    expect(t.body.options!.describe).toBe(described);
    // Answering the last question lands on the confirm row, the same place a modal submit lands.
    expect(ids(view)).toEqual([`confirm:${code(t)}`, `cancel:${code(t)}`]);
  } finally {
    w.close();
  }
});

test("what reaches ComfyUI is the exported file with only the answered properties replaced", () => {
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  const c = config.parse({ ...raw, comfy_dir: comfyDir });
  const route = c.workflows.create!;
  const answers = { aspect: "16:9 (Wallpaper)", extra: "Yes", size: "Bigger", seed: "1234", describe: described };
  const before = structuredClone(doc) as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  const posted = patched(c, route, { prompt: asking, options: answers }, "aabbccddeeff0011") as Record<
    string,
    { class_type: string; inputs: Record<string, unknown> }
  >;
  // Nothing arrives, nothing leaves, no class is renamed: the graph the server runs is the operator's
  // own nodes. The only values that may differ are the ones the YAML declares as fields, and every
  // one of those has to differ here, or a question would be asking for nothing.
  expect(Object.keys(posted).sort()).toEqual(Object.keys(before).sort());
  const changed = new Set<string>();
  for (const [id, node] of Object.entries(before)) {
    expect(posted[id]!.class_type).toBe(node.class_type);
    expect(Object.keys(posted[id]!.inputs).sort()).toEqual(Object.keys(node.inputs).sort());
    // Compared as written, so a connection tuple (`["4497", 0]`) counts as unchanged even though it
    // is a fresh object in the parsed document.
    for (const [field, value] of Object.entries(node.inputs))
      if (JSON.stringify(posted[id]!.inputs[field]) !== JSON.stringify(value)) changed.add(id + "." + field);
  }
  // A `path:` binding names the node id first, so both sides of this compare say the same thing.
  const declared = new Set(route.fields.map((f) => ("node" in f ? f.node + "." + f.field : f.path[0] + "." + String(f.path.at(-1)))));
  expect([...changed].sort()).toEqual([...declared].sort());
});

// ComfyUI answers a graph naming a class it has not imported by dropping that output, executing the
// rest, calling it success and saying why on its own console — which is how a wish ends up waiting
// out its deadline over an empty catch directory while the custom nodes are still starting.
test("a class the server has not loaded is named before anything is posted", () => {
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  const c = config.parse({ ...raw, comfy_dir: comfyDir });
  const graph = patched(c, c.workflows.create!, { prompt: asking }, "aabbccddeeff0011") as Record<
    string,
    { class_type: string; inputs: Record<string, unknown> }
  >;
  const loaded = () => Object.fromEntries(Object.values(doc).map((n) => [n.class_type, []]));
  expect(() => runnable(graph, { accepted: loaded() })).not.toThrow();
  const starting = loaded();
  delete starting.SeedNode; // the custom-node import has not reached this one yet
  let reason = "";
  try {
    runnable(graph, { accepted: starting });
  } catch (e) {
    reason = (e as Error).message;
  }
  expect(reason).toContain("has not loaded SeedNode");
  expect(reason).toContain("custom nodes are still starting");
});

test("a saved editor document is refused by name, with the way to export it beside the reason", () => {
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify({ last_node_id: 9, nodes: [{ id: 4574, type: "PrimitiveStringMultiline" }], links: [] }));
  const c = config.parse({ ...raw, comfy_dir: comfyDir });
  expect(() => patched(c, c.workflows.create!, { prompt: asking }, "aabbccddeeff0011")).toThrow(/API format/);
  // A file that is neither form is refused too, rather than posted as a graph of nothing.
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify({ 4574: { value: savedDraft } }));
  expect(() => patched(c, c.workflows.create!, { prompt: asking }, "aabbccddeeff0011")).toThrow(/class and inputs/);
  rmSync(comfyDir, { recursive: true, force: true });
});

// A question is allowed to be as long as the operator wrote it, because it is read in the message body;
// only the button that opens the field is held to the width a button has. When that was not so, a wish
// whose description question ran long crashed on the way to asking — a perfectly good workflow, and a
// button that answered nothing.
test("a typed question is not asked to fit inside a button", () => {
  const long = "Help Describe the Image you're Upscaling (Optional) (Use /wish again with the text, and then some more)";
  // The same question an operator wrote, in the place it really sits: nothing about the workflow
  // changes except the length of what it asks for.
  const words = (step: Record<string, unknown>) => (step.name === "describe" ? { ...step, question: long } : step);
  const wide = (step: Record<string, unknown>) => (step.name === "describe" ? { ...step, button: long } : step);
  const c = config.parse({
    ...raw,
    workflows: { ...raw.workflows, upscale: { ...raw.workflows.upscale, steps: raw.workflows.upscale.steps.map(words) } },
  });
  const asked = c.workflows.upscale!.steps[1] as Extract<Step, { kind: "text" }>;
  expect(asked.question).toBe(long);
  expect(asked.button).toBe("Type an answer");
  // The button is the only part with a width, and the file says so at load instead of failing the
  // wisher at the button, which is where this one used to end up.
  const tooWide = config.safeParse({
    ...raw,
    workflows: {
      ...raw.workflows,
      upscale: { ...raw.workflows.upscale, steps: raw.workflows.upscale.steps.map(wide) },
    },
  });
  expect(tooWide.error?.issues[0]?.path).toEqual(["workflows", "upscale", "steps", 1, "button"]);
  expect(tooWide.success).toBe(false);
});

// What a workflow says out loud when its YAML says nothing about posts. An operator who writes none of
// the three lines gets exactly what every wish said before any of this could be configured.
test("a file that names no post texts gets the words every wish used to say", () => {
  const quiet = {
    ...raw,
    workflows: Object.fromEntries(
      Object.entries(raw.workflows).map(([name, route]) => [name, { ...route, post: undefined }]),
    ),
  };
  expect(config.parse(quiet).workflows.create!.post).toEqual({
    start: "wished upon a star! 🌠",
    end: "'s wish came true! 💫",
    fail: "wish did not render — send it again",
  });
});

// The checkpoint between the enhancer's rewrite and the first question used to have one door: retype
// the whole wish under the slash command. Now every way of settling it is a press, and the field opens
// holding the wording on offer, so taking the rewrite is editing a sentence instead of copying one.
test("the wording checkpoint settles on a press", async () => {
  const w = standup("create", undefined, "add the hour");
  const { bot, hit, q, p, modals } = w;
  try {
    const first = await bot.handle(hit("wish", { prompt: asking }));
    let t = q.active(p)!;
    expect(t.body.stage).toBe("restatement");
    expect(ids(first)).toEqual([`keep:${code(t)}`, `write:${code(t)}`, `use:${code(t)}`, `cancel:${code(t)}`]);
    // The field opens holding the rewrite, and an empty field is the wisher's own wording, which is
    // what the field says an empty one means.
    expect(await bot.modal!(hit(`write:${code(t)}`))).toBe(true);
    expect(JSON.stringify((modals[0] as { toJSON(): unknown }).toJSON())).toContain("add the hour");
    await bot.handle(hit(`wrote:${code(t)}`, { text: "" }));
    t = q.active(p)!;
    expect(t.body).toMatchObject({ prompt: asking, stage: "wizard" });
    expect(t.body.suggestion).toBeUndefined(); // the rewrite is spent once it has been settled
    // Take the rewrite as written.
    await bot.handle(hit("cancel:" + code(t)));
    await bot.handle(hit("wish", { prompt: asking }));
    t = q.active(p)!;
    await bot.handle(hit(`use:${code(t)}`));
    expect(q.active(p)!.body).toMatchObject({ prompt: "add the hour", stage: "wizard" });
    // Or keep the wording that was sent, without retyping a word of it.
    await bot.handle(hit("cancel:" + code(q.active(p)!)));
    await bot.handle(hit("wish", { prompt: asking }));
    t = q.active(p)!;
    await bot.handle(hit(`keep:${code(t)}`));
    expect(q.active(p)!.body).toMatchObject({ prompt: asking, stage: "wizard" });
    // Typing over the field is the fourth way, and the words win.
    await bot.handle(hit("cancel:" + code(q.active(p)!)));
    await bot.handle(hit("wish", { prompt: asking }));
    t = q.active(p)!;
    await bot.handle(hit(`wrote:${code(t)}`, { text: settled }));
    expect(q.active(p)!.body).toMatchObject({ prompt: settled, stage: "wizard" });
    // A question answered before the wording is settled is still refused: the checkpoint comes first.
    await bot.handle(hit("cancel:" + code(q.active(p)!)));
    await bot.handle(hit("wish", { prompt: asking }));
    t = q.active(p)!;
    await expect(bot.handle(hit(`pick:aspect:1:${code(t)}`))).rejects.toThrow("Settle the wording above first");
  } finally {
    w.close();
  }
});

// A render that gave up used to leave the room with nothing but the wisher's own announcement, which is
// how "it ran but nothing was posted" reads from the channel. The workflow's own line goes out
// addressed, and the reason stays where the operator reads it: the log, and the row /status reads back.
test("a wish that rendered nothing says so in the room", async () => {
  const w = standup("create", undefined, "", "unrelated.png");
  const { bot, hit, q, p, posted } = w;
  try {
    const t = await asked(w);
    await bot.handle(hit(`confirm:${code(t)}`));
    const job = q.next("30")!;
    await bot.step(job);
    expect(q.get(job.id).status).toBe("failed");
    expect(q.get(job.id).error).toContain("file appeared in");
    expect(posted.at(-1)?.content).toBe("<@20> " + gaveUp + " · `@" + job.id + "`");
  } finally {
    w.close();
  }
});

// A graph whose own step wrote no delivery copy is a failed wish, and it says which directory stayed
// empty. Waiting for a file that will never come is the operator's problem to read about, not the
// wisher's to guess at.
test("a graph that exports nothing names the directory that stayed empty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wish-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-comfy-"));
  for (const name of ["out", "pre", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  initShelf(dir);
  // A run that loads its models, writes its clone and never writes the posted copy: the shell step
  // failed on the way, and ComfyUI still called the prompt a success.
  const comfy = fakeComfy(comfyDir, "quiet", "pre", false);
  try {
    const c = config.parse({ ...raw, comfy_dir: comfyDir, comfy_url: comfy.url });
    const t: Ticket = {
      guild: "30",
      channel: "40",
      user: "50",
      id: "0123456789abcdef",
      rev: 1,
      route: "create",
      status: "running",
      submitted: Date.now(),
      error: null,
      body: { prompt: "quiet please", options: {}, route: "create" },
    };
    // The watcher polls ComfyUI over HTTP until the service deadline, and neither clock is injectable:
    // this is the one place the test runs a real one, ended after the wait has had a look or two.
    const cancel = new AbortController();
    const timer = setTimeout(() => cancel.abort(), 400);
    try {
      await expect(render(c, dir, c.workflows.create!, t, cancel.signal, async () => {})).rejects.toThrow(
        "Nothing new was exported into",
      );
    } finally {
      clearTimeout(timer);
    }
    expect(readdirSync(join(dir, "output"))).toEqual([]); // nothing claimed from the other directory
    expect(readWishes(dir)).toHaveLength(1); // and the attempt is in the ledger with its reason
    expect(readWishes(dir)[0]).toMatchObject({
      status: "failed",
      usr: "50",
      prompt: "quiet please",
      delivery: "",
    });
    expect(readWishes(dir)[0]!.error).toContain("Nothing new was exported into");
  } finally {
    comfy.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(comfyDir, { recursive: true, force: true });
  }
});

// `/limits` moves the line the counters count from, which is everything a reset has ever needed to be:
// the person starts from zero at once, and not one wish, picture or `@id` is touched to do it.
test("an admin clears somebody's usage without deleting a wish", async () => {
  const w = standup();
  const { bot, hit, q, p } = w;
  try {
    const used: string[] = [];
    for (let n = 0; n < 4; n++) {
      const earlier = q.submit(q.create(p, { prompt: "earlier " + n, route: "create", options: {} }), "create", 14);
      used.push(earlier.id);
      q.move(q.move(q.move(earlier, "running"), "sending"), "sent");
    }
    const t = await asked(w);
    await expect(bot.handle(hit(`confirm:${code(t)}`))).rejects.toThrow("4 wishes per 20 minutes");
    // Anyone may see where they stand; only the configured names may clear it.
    expect(String((await bot.handle(hit("limits", {}))).content)).toContain(
      "Your usage: 4 of 4 wishes in the last 20 minutes",
    );
    await expect(
      bot.handle(hit("limits", { user: { id: "20", username: "asker" } }, "90")),
    ).rejects.toThrow("configured admins");
    const cleared = await bot.handle(hit("limits", { user: { id: "20", username: "asker" } }));
    expect(String(cleared.content)).toContain("starts from zero");
    expect(String(cleared.content)).toContain("4 of 4 wishes in the last 20 minutes");
    // Nothing was deleted: every one of those wishes is still a row of its own, still sent.
    expect(used.map((id) => q.get(id).status)).toEqual(["sent", "sent", "sent", "sent"]);
    expect(q.recent(p, 20)).toBe(0);
    expect(q.weekly(p, "create")).toBe(0);
    // The wish that was refused a moment ago is accepted now, on the same draft.
    expect((await bot.handle(hit(`confirm:${code(t)}`))).content).toContain("Wish submitted");
  } finally {
    w.close();
  }
});

test("custom YAML command aliases register cleanly and reject duplicates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wish-alias-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-alias-comfy-"));
  for (const name of ["out", "pre", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  const q = new Queue(dir);
  initShelf(dir);
  const { client, hit, p } = fixture();
  const comfy = fakeComfy(comfyDir, "alias1", "pre", true);
  try {
    expect(() =>
      config.parse({
        ...raw,
        comfy_dir: comfyDir,
        comfy_url: comfy.url,
        commands: { wish: "imagine", status: "imagine" },
      }),
    ).toThrow("Command names must be unique");

    const c = config.parse({
      ...raw,
      comfy_dir: comfyDir,
      comfy_url: comfy.url,
      commands: { wish: "imagine", limits: "quota", status: "draft", append: "add", cancel: "abort" },
    });
    const bot = wish(c, dir, client, q, new AbortController().signal, {
      close() {},
      async gate() {},
      async review(_m, _i, _s, routes) {
        return routes ? { category: "imagine" } : {};
      },
      async enhance() {
        return "";
      },
    });
    try {
      expect(bot.commands.map((cmd) => cmd.toJSON().name)).toEqual(["imagine", "quota", "draft", "add", "abort"]);
      const first = await bot.handle(hit("imagine", { prompt: asking }));
      expect(String(first.content)).toContain("send /imagine again");
      expect(q.active(p)?.body.route).toBe("create");
      const statusView = await bot.handle(hit("draft", {}));
      expect(String(statusView.content)).toContain("Choose the wording");
      await bot.handle(hit("abort", {}));
      expect(q.active(p)).toBeUndefined();
    } finally {
      bot.close();
    }
  } finally {
    comfy.stop();
    q.close();
    rmSync(comfyDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-JEV wish config routes deterministically, accepts explicit workflow, and renders without supervisor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wish-nojev-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-nojev-comfy-"));
  for (const name of ["out", "pre", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  const q = new Queue(dir);
  initShelf(dir);
  const { client, hit, posted, p } = fixture();
  const comfy = fakeComfy(comfyDir, "nojev1", "pre", true);
  try {
    expect(() =>
      config.parse({
        ...raw,
        comfy_dir: comfyDir,
        comfy_url: comfy.url,
        workflows: {
          create: { ...raw.workflows.create, success: [] },
        },
      }),
    ).toThrow("success category");

    const { supervisor: _sup, categories: _cat, ...noJevRaw } = raw;
    const c = config.parse({
      ...noJevRaw,
      comfy_dir: comfyDir,
      comfy_url: comfy.url,
      workflows: {
        create: {
          ...raw.workflows.create,
          success: [],
          steps: [],
          fields: [
            { from: "prompt", node: 4574, field: "value" },
            { from: "tag", path: ["9", "inputs", "script"] },
          ],
          suggest: false,
        },
        upscale: {
          ...raw.workflows.upscale,
          success: [],
          steps: [],
          fields: [{ from: "input", node: 4497, field: "image" }],
          suggest: false,
        },
      },
    });
    const bot = wish(c, dir, client, q, new AbortController().signal, {
      close() {},
      async gate() {},
      async review() {
        throw new Error("review should not be called without categories");
      },
      async enhance() {
        return "";
      },
    });
    try {
      const wishJson = bot.commands[0]!.toJSON() as { options?: { name: string }[] };
      expect(wishJson.options?.some((o) => o.name === "workflow")).toBe(true);

      await bot.handle(hit("wish", { prompt: asking }));
      let t = q.active(p)!;
      expect(t.body.route).toBe("create");

      await bot.handle(hit(`confirm:${code(t)}`));
      const submitted = q.next(c.guild_id)!;
      await bot.step(submitted);
      expect(q.get(submitted.id).status).toBe("sent");
      expect(posted.length).toBeGreaterThanOrEqual(2);
      expect(comfy.runs).toHaveLength(1);

      await expect(
        bot.handle(hit("wish", { prompt: asking, workflow: "create", tag: submitted.id })),
      ).rejects.toThrow("text2img");
    } finally {
      bot.close();
    }
  } finally {
    comfy.stop();
    q.close();
    rmSync(comfyDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-workflow YAML command registers direct slash commands and validates uniqueness", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wish-wfcmd-"));
  const comfyDir = mkdtempSync(join(tmpdir(), "wish-wfcmd-comfy-"));
  for (const name of ["out", "pre", "input/persephone"]) mkdirSync(join(comfyDir, name), { recursive: true });
  writeFileSync(join(comfyDir, "gen.json"), JSON.stringify(doc));
  const q = new Queue(dir);
  initShelf(dir);
  const { client, hit, p } = fixture();
  const comfy = fakeComfy(comfyDir, "wfcmd1", "pre", true);
  try {
    const { supervisor: _sup, categories: _cat, ...noJevRaw } = raw;
    expect(() =>
      config.parse({
        ...noJevRaw,
        comfy_dir: comfyDir,
        comfy_url: comfy.url,
        commands: { wish: false },
        workflows: {
          create: {
            ...raw.workflows.create,
            command: "imagine",
            success: [],
            steps: [],
            fields: [{ from: "prompt", node: 4574, field: "value" }],
            suggest: false,
          },
          upscale: {
            ...raw.workflows.upscale,
            success: [],
            steps: [],
            fields: [{ from: "input", node: 4497, field: "image" }],
            suggest: false,
          },
        },
      }),
    ).toThrow("Set command on every workflow");

    expect(() =>
      config.parse({
        ...noJevRaw,
        comfy_dir: comfyDir,
        comfy_url: comfy.url,
        workflows: {
          create: {
            ...raw.workflows.create,
            command: "limits",
            success: [],
            steps: [],
            fields: [{ from: "prompt", node: 4574, field: "value" }],
            suggest: false,
          },
        },
      }),
    ).toThrow("Command names must be unique");

    const c = config.parse({
      ...noJevRaw,
      comfy_dir: comfyDir,
      comfy_url: comfy.url,
      commands: { wish: false },
      workflows: {
        create: {
          ...raw.workflows.create,
          command: "imagine",
          description: "Generate a new image",
          success: [],
          steps: [],
          fields: [{ from: "prompt", node: 4574, field: "value" }],
          suggest: true,
        },
        upscale: {
          ...raw.workflows.upscale,
          command: "upscale",
          description: "Upscale an image",
          success: [],
          steps: [],
          fields: [{ from: "input", node: 4497, field: "image" }],
          suggest: false,
        },
      },
    });
    const bot = wish(c, dir, client, q, new AbortController().signal, {
      close() {},
      async gate() {},
      async review() {
        throw new Error("review should not be called for direct workflow command");
      },
      async enhance() {
        return "enhanced";
      },
    });
    try {
      expect(bot.commands.map((cmd) => cmd.toJSON().name)).toEqual([
        "imagine",
        "upscale",
        "limits",
        "status",
        "append",
        "cancel",
      ]);
      const upscaleJson = bot.commands[1]!.toJSON() as { options?: { name: string; required?: boolean }[] };
      expect(upscaleJson.options?.find((o) => o.name === "prompt")?.required).toBe(false);

      const view = await bot.handle(hit("imagine", { prompt: asking }));
      expect(String(view.content)).toContain("send /imagine again");
      expect(q.active(p)?.body.route).toBe("create");

      await bot.handle(hit("imagine", { prompt: asking }));
      const drafted = q.active(p)!;
      await bot.handle(hit(`confirm:${code(drafted)}`));
      const published = q.next(c.guild_id)!;
      await bot.step(published);
      await bot.handle(hit("upscale", { tag: published.id }));
      expect(q.active(p)?.body.route).toBe("upscale");
    } finally {
      bot.close();
    }
  } finally {
    comfy.stop();
    q.close();
    rmSync(comfyDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

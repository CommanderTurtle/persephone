import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { YAML } from "bun";
import { Queue } from "../../shared/queue.ts";
import { config } from "../config.ts";
import { initShelf } from "../shelf.ts";
import { mcpIdentity, unserve } from "./core.ts";

// The unserve front end over the real queue and the real step rules, with only the Jev/OMP turns
// stood in for — the same stand-in shape wish.test.ts uses for the bot.
const raw = {
  guild_id: "7",
  channels: ["40"],
  token_env: "WISH_TEST_TOKEN",
  advisor: { config: "messaging-example.yaml", profile: "lounge" },
  comfy_dir: "comfy",
  output: "out",
  supervisor: {
    llm_pane: "basalt",
    comfy_pane: "comfy",
    llm_command: ["bin/basalt"],
    comfy_command: ["uv", "run", "main.py"],
  },
  categories: [{ id: "imagine", criteria: "a picture asked for in words" }],
  suggest_text: "Rewrite this wish more vividly.",
  workflows: {
    create: {
      workflow: "gen.json",
      weekly: 5,
      success: ["imagine"],
      suggest: true,
      steps: [
        {
          kind: "choice",
          name: "style",
          question: "Pick a style.",
          choices: [
            { label: "Painterly", value: "painterly" },
            { label: "Sketch", value: "sketch" },
          ],
          default: "Sketch",
        },
        { kind: "seed", name: "seed", question: "Choose a seed.", rolls: 2, default_label: "Default" },
        { kind: "text", name: "note", question: "Any final words?", button: "Add a note" },
      ],
      fields: [
        { node: 1, field: "text", from: "prompt" },
        { node: 1, field: "style", from: "style" },
        { node: 1, field: "seed", from: "seed" },
        { node: 1, field: "caption", from: "note" },
      ],
    },
  },
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "unserve-"));
  const yamlPath = join(dir, "wish.yaml");
  writeFileSync(yamlPath, YAML.stringify(raw));
  const c = config.parse({ ...raw, comfy_dir: dir });
  mkdirSync(join(dir, "out"), { recursive: true });
  const q = new Queue(dir);
  initShelf(dir);
  let gates = 0;
  const tools = unserve(
    { ...c, comfy_dir: dir },
    dir,
    q,
    {
      close() {},
      async gate() {
        gates++;
      },
      async review() {
        return { category: "imagine" };
      },
      async enhance() {
        return "a lighthouse at dusk, painted in storm light";
      },
    },
    new AbortController().signal,
    mcpIdentity(dirname(yamlPath)),
    yamlPath,
  );
  return { dir, q, c, tools, gated: () => gates };
}

test("a wish walks the channel flow end to end and queues without a post", async () => {
  const { q, tools, dir } = setup();
  const first = await tools.wish("/wish a lighthouse at dusk");
  // The checkpoint, exactly as the enhancer's first answer opens it in a channel.
  expect(first.text).toContain("Suggested:");
  expect(first.text).toContain("use — adopt the suggestion below");
  const code = /Wish code: (\S+)/.exec(first.text)![1]!;

  const checkpoint = await tools.step("use", code);
  expect(checkpoint.text).toContain("Question: Pick a style.");
  expect(checkpoint.text).toContain("pick:style:0 — Painterly");
  expect(checkpoint.text).toContain("pick:style:1 — Sketch (what the workflow offers)");

  const rolled = await tools.step("roll:style", checkpointCode(checkpoint)); // not a seed: refused
  expect(rolled.isError).toBe(true);

  const picked = await tools.step("pick:style:1", checkpointCode(checkpoint));
  expect(picked.text).toContain("Question: Choose a seed.");
  const dice = [...picked.text.matchAll(/seed:seed:(\d+)/g)].map((m) => m[1]);
  expect(dice.length).toBe(2);

  const seeded = await tools.step("seed:seed:" + dice[0], checkpointCode(picked));
  expect(seeded.text).toContain("Question: Any final words?");

  // The keyboard door: a wish string answers the open typed question, as `/wish <words>` does.
  const noted = await tools.wish("and keep the fog");
  expect(noted.text).toContain("note: and keep the fog");
  expect(noted.text).toContain("Options: done");

  const submitted = await tools.step("done", checkpointCode(noted));
  expect(submitted.text).toContain("Wish submitted ·");
  expect(submitted.text).toContain("same task, same shelf");
  expect(submitted.text).toContain("Nothing is posted publicly");
  const id = /@([0-9a-f]{16})/.exec(submitted.text)![1]!;

  // The queue row is the renderable one: announced (notified) and next for the running server.
  const row = q.get(id);
  expect(row.status).toBe("queued");
  expect(q.next(raw.guild_id)?.id).toBe(id);
  expect(q.published(id, row)).toBe(false); // nothing was posted

  const status = await tools.status(id);
  expect(status.text).toContain("Status: queued (queue position 1)");
  // The submitted wish already occupies its weekly slot, exactly as the bot counts it.
  expect(status.text).toContain("1 of 5 create wishes this week");

  // Nothing renders in this process, so cancel is the only press left, and it lands.
  const cancelled = await tools.step("cancel", row.id + "." + row.rev);
  expect(cancelled.text).toBe("Wish cancelled.");
  expect(q.get(id).status).toBe("cancelled");
  expect(dir).toBeTruthy();
});

test("keep, rewrite and a stale code follow the checkpoint rules", async () => {
  const { tools } = setup();
  const first = await tools.wish("a cat");
  const code = /Wish code: (\S+)/.exec(first.text)![1]!;
  const kept = await tools.step("keep", code);
  expect(kept.text).toContain("Question: Pick a style.");
  expect(kept.text).not.toContain("Suggested:");

  const stale = await tools.step("keep", code); // the first preview is gone
  expect(stale.isError).toBe(true);
  expect(stale.text).toContain("That preview changed");
  expect((await tools.step("cancel", checkpointCode(kept))).text).toBe("Wish cancelled.");
  const second = await tools.wish("a cat, but sharper settled");
  const rewrote = await tools.step("rewrite:a cat, but sharper", checkpointCode(second));
  expect(rewrote.text).toContain("a cat, but sharper");
});

test("cancel answers at every step, and defaults leave the graph in charge", async () => {
  const { q, tools } = setup();
  const first = await tools.wish("a boat");
  expect((await tools.step("cancel", checkpointCode(first))).text).toBe("Wish cancelled.");
  const fresh = await tools.wish("a boat again");
  const settled = await tools.step("keep", checkpointCode(fresh));
  const style = await tools.step("default:style", checkpointCode(settled)); // the workflow's own answer, unwritten
  expect(style.text).toContain("style: left as-is");
  const seed = await tools.step("default:seed", checkpointCode(style));
  expect(seed.text).toContain("seed: left as-is");
  const note = await tools.step("fill:note:", checkpointCode(seed));
  expect(note.text).toContain("Options: done");
  const done = await tools.step("done", checkpointCode(note));
  expect(done.text).toContain("Wish submitted");
  expect(q.pending("queued").length).toBe(1);
});

test("the tutorial is the YAML read live: names and their routing definitions", async () => {
  const { tools } = setup();
  const text = tools.tutorial();
  expect(text).toContain("This tool allows you to run ComfyUI generations that have been configured.");
  expect(text).toContain("The user's configurations are (types of wishes available):");
  expect(text.indexOf("create") > text.indexOf("The user's configurations")).toBe(true);
  expect(text).toContain("create");
  expect(text).toContain("a picture asked for in words");
  expect(text).not.toContain("Painterly"); // steps and buttons are not the instruction set
});

test("status with no wish open still says where the wisher stands", async () => {
  const { tools } = setup();
  const text = (await tools.status()).text;
  expect(text).toContain("Wishing as mcp:"); // the id an operator may need in the profile allow list
  expect(text).toContain("Your usage:");
  expect(text).toContain("No open wish");
});

test("a sent wish states the literal shelf paths it left, png and webp", async () => {
  const { q, dir, tools } = setup();
  const first = await tools.wish("a lighthouse at dusk");
  const kept = await tools.step("use", checkpointCode(first));
  const style = await tools.step("default:style", checkpointCode(kept));
  const seed = await tools.step("default:seed", checkpointCode(style));
  const note = await tools.step("fill:note:", checkpointCode(seed));
  const done = await tools.step("done", checkpointCode(note));
  const id = /@([0-9a-f]{16})/.exec(done.text)![1]!;
  // The running server's worker role, pressed by hand: nothing renders in this process.
  q.move(q.get(id), "running");
  q.move(q.get(id), "sending");
  writeFileSync(join(dir, "output", id + ".png"), "png");
  writeFileSync(join(dir, "output", id + ".webp"), "webp");
  q.move(q.get(id), "sent");
  const text = (await tools.status(id)).text;
  expect(text).toContain(join(dir, "output", id + ".png"));
  expect(text).toContain(join(dir, "output", id + ".webp"));
  expect(text).not.toContain(id + ".jpg"); // the extensions that did not land go unstated
});

test("a wish code only opens its owner's story", async () => {
  const { q, tools } = setup();
  const theirs = q.create({ user: "1000000000000000011", guild: raw.guild_id, channel: "40" }, { prompt: "a foreign boat" } as never);
  const foreign = await tools.status(theirs.id + ".1");
  expect(foreign.isError).toBe(true);
  expect(foreign.text).toBe("That wish belongs to someone else.");
});

const checkpointCode = (r: { text: string }) => /Wish code: (\S+)/.exec(r.text)![1]!;

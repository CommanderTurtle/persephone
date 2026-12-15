import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { startDashboardFixture } from "./fixture-server";
import { INITIAL_SESSIONS, installSyntheticProductFixture } from "./synthetic-product-fixture";

const diagrams = [
  "graph LR\n  A[Client] --> B[Host]",
  "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Ready",
  "sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi",
  "classDiagram\n  User --> Project",
  "erDiagram\n  USER ||--o{ PROJECT : owns",
  "xychart-beta\n  x-axis [A, B, C]\n  y-axis \"Count\" 0 --> 10\n  bar [2, 4, 6]",
];

function fence(language: string, source: string) {
  return ["```" + language, source, "```"].join("\n");
}

test("find a live session, browse loaded prompts, and leave without saving the query", async ({ page, context }) => {
  const key = randomBytes(32);
  const fixture = await startDashboardFixture([...INITIAL_SESSIONS], { roomKey: key });
  try {
    await installSyntheticProductFixture(context, key, { readOnly: true, manualSnapshot: true, historyEntryCount: 11 });
    await page.goto(fixture.origin);
    const find = page.getByRole("button", { name: "Find a session" });
    await expect(find).toBeVisible();
    await page.keyboard.press("Control+k");
    const input = page.getByRole("searchbox", { name: "Find a session" });
    await input.fill("unmatched-project");
    await expect(page.locator(".finder-results")).toHaveText("No matching live sessions");
    await input.fill("oh-my-pi opus");
    await expect(page.locator(".finder-results button")).toHaveCount(1);
    await input.press("Enter");
    await expect(page.locator(".shell-title")).toContainText("Upstream compatibility");
    await page.waitForFunction(() => "__ompSyntheticSocket" in window);
    await page.evaluate(async () => {
      const { __ompSyntheticSocket } = globalThis as typeof globalThis & {
        __ompSyntheticSocket: { sendHostFrame(frame: unknown): Promise<void> };
      };
      const entries = Array.from({ length: 12 }, (_, i) => ({
        id: "turn-" + i, parentId: null, timestamp: "2026-08-21T12:05:00.000Z", type: "message",
        message: { role: "user", content: ("Prompt " + i + ". ").repeat(32), timestamp: Date.now() },
      }));
      await __ompSyntheticSocket.sendHostFrame({ t: "snapshot-chunk", entries, final: true });
    });
    const turns = page.getByRole("navigation", { name: "Transcript navigation" });
    await expect(turns).toBeVisible();
    const log = page.locator(".sh-transcript .tr-root");
    const top = () => log.evaluate(node => node.scrollTop);
    await turns.getByRole("button", { name: "Jump to latest" }).evaluate(node => (node as HTMLButtonElement).click());
    const end = await top();
    await turns.getByRole("button", { name: "Previous prompt" }).click();
    await expect.poll(top).toBeLessThan(end);
    const previous = await top();
    await turns.getByRole("button", { name: "Next prompt" }).click();
    await expect.poll(top).toBeGreaterThan(previous);
    await page.locator(".shell-back").click();
    await find.click();
    await expect(input).toHaveValue("");
    await page.keyboard.press("Escape");
    fixture.assertNoCapabilityMaterial(await page.content());
  } finally {
    await fixture.stop();
  }
});

test("live transcript: math, escaped source, highlighting and local Mermaid controls", async ({ page, context }) => {
  const key = randomBytes(32);
  const fixture = await startDashboardFixture([...INITIAL_SESSIONS], { roomKey: key });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  page.on("console", message => { if (message.type() === "error") errors.push(message.type()); });
  try {
    const source = 'const title: string = "<img src=x>";';
    const transcript = [
      "$x^2$ and $\\frac{a}{b}$",
      "$$\\sum_{i=1}^n i$$",
      fence("ts", source), fence("mystery", "<script>no</script>"),
      ...diagrams.map(value => fence("mermaid", value)), fence("mermaid", "not a diagram {{{"),
    ].join("\n\n");
    await installSyntheticProductFixture(context, key, {
      readOnly: true, transcript, streamedTranscript: fence("python", 'print("hello")'),
    });
    await context.route("**/*", async route => {
      if (new URL(route.request().url()).origin === fixture.origin) await route.continue();
      else { errors.push("external request"); await route.abort(); }
    });
    await page.goto(fixture.origin);
    await page.locator(".working-row").first().click();
    const body = page.locator(".sh-transcript");
    await expect(body.locator("math")).toHaveCount(3);
    const ts = body.locator("code.language-ts");
    await ts.scrollIntoViewIfNeeded();
    await expect(ts.locator(".hljs-keyword")).toHaveText("const");
    expect(await ts.textContent()).toBe(source + "\n");
    await expect(ts.locator("img")).toHaveCount(0);
    await expect(body.locator(".language-mystery")).toHaveText("<script>no</script>");
    for (const [index, value] of diagrams.entries()) {
      const code = body.locator("code.language-mermaid").nth(index);
      await code.evaluate(el => el.closest(".tr-fence, pre")!.scrollIntoView({ block: "center" }));
      const frame = code.locator("xpath=../..");
      await expect(frame.locator(".diagram-thumbnail img"), value.split("\n")[0]).toBeVisible();
      await frame.getByRole("button", { name: "Source" }).click();
      await expect(code).toHaveText(value);
      await frame.getByRole("button", { name: "Diagram", exact: true }).click();
    }
    await expect(body.locator("code.language-mermaid").last()).toBeVisible();
    const python = body.locator("code.language-python");
    await python.scrollIntoViewIfNeeded();
    await expect(python.locator(".hljs-string")).toHaveText('"hello"');
    await body.getByRole("button", { name: "Expand", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Mermaid diagram" });
    await dialog.getByRole("button", { name: "Zoom in" }).click();
    await expect(dialog.getByRole("button", { name: "Fit diagram" })).toHaveText("125%");
    await page.keyboard.press("ArrowRight");
    await expect(dialog.locator("img")).toHaveCSS("transform", "matrix(1.25, 0, 0, 1.25, -40, 0)");
    const saving = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "Save diagram as PNG" }).click();
    const png = await readFile(await (await saving).path());
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    fixture.assertNoCapabilityMaterial(await page.content());
    expect(errors).toEqual([]);
  } finally {
    await fixture.stop();
  }
});

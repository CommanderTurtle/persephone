/**
 * Fails the build when a shipped example stops parsing under the loader that serves it.
 *
 * An example is documentation an operator pastes and runs. `check-identifier-leaks.ts` guards
 * what an example may contain; this guards that it still loads. Every example lives in
 * `docs/yamls`, and the loader is chosen by what the document declares — a `services:` map goes
 * through `readManifest`, an `app:` field through that application's own schema, anything else
 * through `parseSettings`, the same reader `serve` uses. So adding an example to the directory is
 * the whole registration. Every `${NAME}` a file names gets a placeholder, so a credential
 * reference never decides the result.
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSettings, readSettings } from "../apps/persephone/src/settings.ts";
import { readManifest } from "../apps/persephone/src/manifest.ts";
import { readAdapter } from "../apps/ai/shared/advisor.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

// Structural, so a zod major version or a narrower app schema cannot break this file.
type Checker = {
  safeParse: (v: unknown) => {
    success: boolean;
    error?: { issues: readonly { path: readonly PropertyKey[]; message?: string }[] } | undefined;
  };
};
const appModules: Record<string, () => Promise<{ config: Checker }>> = {
  countkusbot: () => import("../apps/programmatic/countkusbot/index.ts"),
  haikusbot: () => import("../apps/programmatic/haikusbot/index.ts"),
  vidya: () => import("../apps/ai/vidya/index.ts"),
  "wish-upon-a-star": () => import("../apps/ai/wish-upon-a-star/index.ts"),
};

async function listed(directory: string, extensions: string[]) {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await listed(path, extensions)));
    else if (extensions.some((ext) => entry.name.endsWith("." + ext))) found.push(path);
  }
  return found.sort();
}

// A credential reference only needs to resolve: its placeholder value is never compared.
function placeholders(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const match of raw.matchAll(/\$\{([A-Z_][A-Z0-9_]*)\}/g)) env[match[1]!] = "example-value";
  return env;
}

function reason(rel: string, e: unknown) {
  return `${rel}: ${e instanceof Error ? e.message : "unreadable"}`;
}

const failures: string[] = [];
const checked: string[] = [];

for (const file of await listed(join(root, "docs/yamls"), ["yaml", "yml", "json"])) {
  const rel = file.slice(root.length + 1);
  try {
    const raw = await readFile(file, "utf8");
    const document = readSettings(raw) as Record<string, unknown>;
    // The document says which loader serves it, so a new example needs no edit here.
    if (Object.hasOwn(document, "app")) {
      const app = document.app;
      const importer = typeof app === "string" ? appModules[app] : undefined;
      if (!importer) {
        failures.push(`${rel}: unknown app ${JSON.stringify(app ?? null)} (add it to appModules)`);
        continue;
      }
      const { config } = await importer();
      const fields = Object.fromEntries(Object.entries(document).filter(([key]) => key !== "app"));
      const result = config.safeParse(fields);
      if (!result.success) {
        failures.push(
          `${rel}: invalid ${app} fields: ${[
            ...new Set((result.error?.issues ?? []).map((i) => i.path.join(".") || i.message || app)),
          ].join(", ")}`,
        );
        continue;
      }
      // An application that borrows a profile from a messaging config is only useful if that
      // reference resolves, so the file and the profile id inside it are checked here too.
      const advisor = fields.advisor as { config: string; profile: string } | undefined;
      let borrowed = "";
      if (advisor) {
        try {
          readAdapter(advisor, dirname(file), "PERSEPHONE_EXAMPLE_ADVISOR_TOKEN");
          borrowed = `, advisor ${advisor.config}#${advisor.profile}`;
        } catch (e) {
          failures.push(
            `${rel}: advisor ${advisor.config}#${advisor.profile}: ${e instanceof Error ? e.message : "unreadable"}`,
          );
          continue;
        }
      }
      checked.push(`${rel} (${app}${borrowed})`);
      continue;
    }
    if (Object.hasOwn(document, "services")) {
      // Paths only resolve on disk when something loads them, so a manifest example that names
      // files no operator has would pass while lying about being runnable as written.
      const manifest = readManifest(document, file);
      const missing = manifest.services.filter((s) => !existsSync(s.path));
      if (missing.length)
        failures.push(`${rel}: no such configuration for ${missing.map((s) => `${s.name} (${s.config})`).join(", ")}`);
      else checked.push(`${rel} (manifest: ${manifest.services.map((s) => s.name).join(", ")})`);
      continue;
    }
    const settings = parseSettings(raw, placeholders(raw));
    if (!settings.profiles.length) failures.push(`${rel}: parsed no profile`);
    else checked.push(`${rel} (${settings.profiles.map((p) => p.kind).join(", ")})`);
  } catch (e) {
    failures.push(reason(rel, e));
  }
}

// One directory, so an operator has one place to look. An example left in an app folder stops
// being validated here without anything saying so, which is how `example.yml` drifted four times.
async function stray(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (!entry.isDirectory()) {
      if (/example.*\.(ya?ml|json)$/i.test(basename(path))) found.push(path);
      continue;
    }
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    found.push(...(await stray(path)));
  }
  return found;
}
for (const path of await stray(join(root, "apps")))
  failures.push(`${path.slice(root.length + 1)}: example configurations live in docs/yamls`);

if (failures.length) {
  console.error("example configuration check failed:");
  for (const failure of failures) console.error(`  ${failure}`);
  console.error("\nExamples are run by their real loader here: keep every key and shape current.");
  process.exit(1);
}
console.log(`example configuration check passed (${checked.length} files)`);
for (const file of checked) console.log(`  ${file}`);

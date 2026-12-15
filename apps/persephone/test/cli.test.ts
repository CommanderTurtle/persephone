import { HANG_DEADLINE_MS } from "../../gateway/test/test-support.ts";
import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test(
  "init never clobbers; plan needs no credential, capability or running OMP; activation is explicit",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "persephone-cli-"));
    const file = join(dir, "private.json");
    const cmd = (...args: string[]) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "../src/cli.ts"),
          "--config",
          file,
          ...args,
        ],
        { env: { ...process.env, PERSONAL_DISCORD_TOKEN: "FAKE-MUST-NOT-PRINT" } },
      );
    try {
      expect(cmd("init").exitCode).toBe(0);
      const original = readFileSync(file, "utf8");
      expect(original).not.toContain("FAKE-MUST-NOT-PRINT");
      expect(cmd("init").exitCode).toBe(1);
      expect(readFileSync(file, "utf8")).toBe(original);
      const plan = cmd("plan");
      expect(plan.exitCode).toBe(0);
      expect(plan.stdout.toString()).not.toContain("FAKE-MUST-NOT-PRINT");
      expect(JSON.parse(plan.stdout.toString())[0]).toMatchObject({ subagents: false, access: "chat" });
      expect(cmd("serve").exitCode).toBe(1);
      expect(cmd("serve", "unknown").exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  2 * HANG_DEADLINE_MS,
);

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HANG_DEADLINE_MS } from "../../gateway/test/test-support.ts";
import { webCommand } from "../src/web.ts";

test("web defaults to upstream serve, with loopback development only by request", () => {
  const flags = ["--dev-localhost", "--port", "4318", "--origin", "http://127.0.0.1:4318"];
  expect(webCommand([])).toEqual(["serve"]);
  expect(webCommand(["serve"])).toEqual(["serve"]);
  expect(webCommand(flags)).toEqual(["serve", ...flags]);
  expect(webCommand(["serve", ...flags])).toEqual(["serve", ...flags]);
  expect(webCommand(["serve-guidance"])).toEqual(["serve-guidance"]);
  for (const wrong of [
    ["discord"],
    ["install"],
    ["serve-guidance", "--dev-localhost"],
    ["--config", "agent.yaml"],
    ["--qualification-log-dir", "output"],
    ["--dev-localhost=false"],
    ["--port"],
  ]) {
    expect(() => webCommand(wrong)).toThrow("Invalid web arguments");
  }
});

test(
  "web help and guidance bypass connector configuration without exposing secrets or enabling dev mode",
  () => {
    const root = mkdtempSync(join(tmpdir(), "persephone-web-"));
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts"), ...args], {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: root,
          USERPROFILE: root,
          LOCALAPPDATA: root,
          XDG_CONFIG_HOME: root,
          DISCORD_BOT_TOKEN: "FAKE-PERSEPHONE-SECRET",
        },
      });
    try {
      const help = run("web", "--help");
      expect(help.exitCode).toBe(0);
      expect(help.stdout.toString()).toContain("persephone web");
      const guidance = run("web", "serve-guidance");
      expect(guidance.exitCode).toBe(1);
      expect(guidance.stderr.toString()).toContain("tailscale-serve mode requires");
      const profile = run("--config", join(root, "missing.yaml"), "serve", "web");
      expect(profile.exitCode).toBe(1);
      expect(profile.stderr.toString()).toContain("Cannot read configuration file");
      for (const result of [help, guidance, profile]) {
        expect(result.stdout.toString() + result.stderr.toString()).not.toContain("FAKE-PERSEPHONE-SECRET");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  2 * HANG_DEADLINE_MS,
);

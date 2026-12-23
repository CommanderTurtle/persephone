import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManifest } from "../src/manifest.ts";

const cli = join(import.meta.dir, "../src/cli.ts");

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "persephone-manifest-"));
  return {
    dir,
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function file(dir: string, name: string, body: string) {
  writeFileSync(join(dir, name), body, { mode: 0o600 });
  return join(dir, name);
}

async function persephone(config: string, ...args: string[]) {
  const child = Bun.spawn({
    cmd: [process.execPath, cli, "--config", config, ...args],
    env: { ...process.env, DEMO_DISCORD_TOKEN: "token-a", HAIKUSBOT_TOKEN: "token-b" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = [
    await new Response(child.stdout).text(),
    await new Response(child.stderr).text(),
    await child.exited,
  ];
  return { out, err, code };
}

const personal = (dir: string) => `profiles:
  - id: helper
    kind: personal
    allow: ["sender"]
    cwd: ${dir}
    transport:
      type: discord
      options: { tokenEnv: DEMO_DISCORD_TOKEN }
`;
const haikus = `app: haikusbot
token_env: HAIKUSBOT_TOKEN
allowed_channels: ["900000000000000001"]
`;

test("a manifest resolves each service from its own directory and reserves every name", () => {
  using t = temp();
  file(t.dir, "app.yml", haikus);
  const manifest = readManifest(
    { services: [{ name: "poet", config: "app.yml" }, { name: "idle", config: "app.yml", enabled: false }] },
    join(t.dir, "manifest.json"),
  );
  expect(manifest.services[0]!.path).toBe(join(t.dir, "app.yml"));
  expect(manifest.services[1]!.enabled).toBe(false);
  // Names stay reserved while disabled, and one file cannot back two services.
  expect(() =>
    readManifest({ services: [{ name: "a", config: "a.yml" }, { name: "a", config: "b.yml" }] }, join(t.dir, "manifest.json")),
  ).toThrow("duplicate service name");
});

test("one manifest serves messaging profiles and a Discord application together", async () => {
  using t = temp();
  file(t.dir, "chat.yml", personal(t.dir));
  file(t.dir, "poem.yml", haikus);
  const manifest = file(
    t.dir,
    "manifest.json",
    JSON.stringify({
      services: [
        { name: "chat", config: "chat.yml" },
        { name: "poet", config: "poem.yml" },
        { name: "idle", config: "poem.yml", enabled: false },
      ],
    }),
  );
  const listed = await persephone(manifest, "list");
  expect(listed.code).toBe(0);
  expect(listed.out).toContain("helper\tpersonal");
  expect(listed.out).toContain("poet\tapp:haikusbot");
  expect(listed.out).not.toContain("idle");
  // A name selects from either kind, and a disabled service is not selectable.
  expect((await persephone(manifest, "list", "poet")).out.trim()).toBe("poet\tapp:haikusbot");
  expect((await persephone(manifest, "list", "helper")).out.trim()).toBe("helper\tpersonal");
  expect((await persephone(manifest, "list", "idle")).err).toContain("Unknown profile");
  const planned = await persephone(manifest, "plan", "poet");
  expect(JSON.parse(planned.out)).toEqual([{ id: "poet", kind: "app", app: "haikusbot" }]);
});

test("a service may be named for the profile inside its own file, but not for one another owns", async () => {
  using t = temp();
  file(t.dir, "chat.yml", personal(t.dir));
  const same = file(t.dir, "m1.json", JSON.stringify({ services: [{ name: "helper", config: "chat.yml" }] }));
  expect((await persephone(same, "list", "helper")).out.trim()).toBe("helper\tpersonal");
  // One file cannot back two running services: its profiles would start twice.
  const twice = file(
    t.dir,
    "m2.json",
    JSON.stringify({
      services: [
        { name: "first", config: "chat.yml" },
        { name: "second", config: "chat.yml" },
      ],
    }),
  );
  expect((await persephone(twice, "list")).err).toContain("second reuses the configuration of another service");
  // Two files carrying the same profile id is the other collision: a name would pick one at random.
  file(t.dir, "other.yml", personal(t.dir).replace("cwd: " + t.dir, "cwd: " + t.dir + "/.."));
  const clash = file(
    t.dir,
    "m3.json",
    JSON.stringify({
      services: [
        { name: "first", config: "chat.yml" },
        { name: "second", config: "other.yml" },
      ],
    }),
  );
  const failed = await persephone(clash, "list");
  expect(failed.code).not.toBe(0);
  expect(failed.err).toContain("second: helper is already used by first");
});

test("a misspelled manifest key names the key instead of the generic hint", async () => {
  using t = temp();
  const manifest = file(t.dir, "manifest.json", JSON.stringify({ services: [{ name: "x", config: "a.yml", nmaed: true }] }));
  const failed = await persephone(manifest, "list");
  expect(failed.code).not.toBe(0);
  // The entry point, the position and the key, instead of the CLI's generic hint.
  expect(failed.err).toContain("Manifest " + manifest + ": services.0");
  expect(failed.err).toContain("nmaed");
});

test("a manifest entry that cannot be read names the service and the path", async () => {
  using t = temp();
  const manifest = file(t.dir, "manifest.json", JSON.stringify({ services: [{ name: "gone", config: "absent.yml" }] }));
  const failed = await persephone(manifest, "list");
  expect(failed.code).not.toBe(0);
  expect(failed.err).toContain("gone: cannot read " + join(t.dir, "absent.yml"));
});

import { expect, test } from "bun:test";
import { readSettings } from "../src/settings.ts";
import { runApp } from "../src/apps.ts";

test("standalone app settings preserve snowflakes and reject mixed profile authority before login", async () => {
  const raw = readSettings("app: vidya\nguild_id: 100000000000000002\nchannels: [100000000000000003]\nowner_id: 100000000000000004");
  expect(raw.guild_id).toBe("100000000000000002");
  await expect(runApp(raw, ".", "serve", ["personal"])).rejects.toThrow("without profile names");
  await expect(runApp({ ...raw, profiles: [] }, ".", "plan", [])).rejects.toThrow("Invalid app fields");
  await expect(runApp({ ...raw, app: "../web" }, ".", "serve", [])).rejects.toThrow("Unknown Discord app");
  await expect(runApp({ ...raw, token_env: "FAKE-MUST-NOT-PRINT" }, ".", "serve", [])).rejects.toThrow(
    "Invalid app fields: token_env",
  );
});

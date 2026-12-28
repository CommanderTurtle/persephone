import type { z } from "zod";
import { secret } from "./config.ts";

type Schema<T> = {
  config: z.ZodType<T>;
  // `file` is the config this app was validated from — the wish app hands its front end the very
  // YAML the launcher read, so nothing about the running server is guessed from the directory.
  start: (config: T, directory: string, file?: string) => Promise<() => Promise<void>>;
  check?: (config: T, directory: string) => void;
};

// A Discord application validated, its secrets resolved, and its start/stop pair held without
// connecting. Two entry points need that: `--config APP.yml serve`, which owns the process and
// its signals, and a manifest, which folds the application in beside messaging profiles so one
// `serve persephone wish` starts both and one Ctrl+C stops both.
export type AppHandle = {
  name: string;
  app: string;
  plan: () => void;
  doctor: () => void;
  start: () => Promise<() => Promise<void>>;
};

export async function prepare(
  { app, ...fields }: Record<string, unknown>,
  directory: string,
  name: string,
  file?: string,
): Promise<AppHandle> {
  const held = <T extends { token_env: string }>(mod: Schema<T>): AppHandle => {
    const result = mod.config.safeParse(fields);
    if (!result.success) {
      const invalid = new Set(result.error.issues.map((i) => i.path.join(".") || "settings"));
      throw new Error("Invalid app fields: " + [...invalid].join(", "));
    }
    const config = result.data;
    return {
      name,
      app: app as string,
      plan: () => console.log(app as string, "· standalone Discord bot"),
      doctor: () => {
        secret(config.token_env);
        mod.check?.(config, directory);
      },
      start: () => mod.start(config, directory, file),
    };
  };
  switch (app) {
    case "countkusbot":
      return held(await import("../../programmatic/countkusbot/index.ts"));
    case "haikusbot":
      return held(await import("../../programmatic/haikusbot/index.ts"));
    case "vidya":
      return held(await import("../../ai/vidya/index.ts"));
    case "wish-upon-a-star":
      return held(await import("../../ai/wish-upon-a-star/index.ts"));
    default:
      throw new Error("Unknown Discord app: choose countkusbot, haikusbot, vidya or wish-upon-a-star");
  }
}

export async function runApp(
  settings: Record<string, unknown>,
  directory: string,
  command: string,
  names: string[],
  file?: string,
) {
  if (names.length || !["list", "plan", "doctor", "serve"].includes(command))
    throw new Error("Use --config APP.yml list, plan, doctor or serve without profile names");
  const service = await prepare(settings, directory, String(settings.app), file);
  if (command === "list" || command === "plan") return service.plan();
  if (command === "doctor") {
    service.doctor();
    return console.log("Local app configuration OK. No connections attempted.");
  }

  const stopped = Promise.withResolvers<void>();
  const halt = () => stopped.resolve();
  process.once("SIGINT", halt);
  process.once("SIGTERM", halt);
  try {
    const close = await service.start();
    console.log(service.app, "ready. Ctrl+C to stop.");
    await stopped.promise;
    await close();
  } catch {
    throw new Error(
      "Discord app stopped unexpectedly. Check token, permissions, configuration and private state.",
    );
  } finally {
    process.off("SIGINT", halt);
    process.off("SIGTERM", halt);
  }
}

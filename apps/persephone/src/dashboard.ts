import { parseArgs } from "node:util";

const help = `Persephone · Operator Dashboard
  persephone dashboard [--port PORT] [--host HOST]

Starts the read-only operator dashboard without loading or starting messaging profiles.
Defaults to http://127.0.0.1:8092. Set TELEMETRY_DIR, OMP_SESSIONS_DIR, OMP_SESSIONS_URL,
and OMP_SESSIONS_PROBE_URL as needed. See apps/dashboard/README.md.`;

export interface DashboardCliOptions {
  help?: boolean;
  port?: number;
  host?: string;
}

export function parseDashboardArgs(args: string[]): DashboardCliOptions {
  try {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        port: { type: "string" },
        host: { type: "string" },
      },
    });
    if (values.help || (positionals.length === 1 && positionals[0] === "help")) {
      return { help: true };
    }
    if (positionals.length > 0) {
      throw new Error("unexpected positional");
    }
    let port: number | undefined;
    if (values.port !== undefined) {
      const parsed = Number(values.port);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error("invalid port");
      }
      port = parsed;
    }
    const host = values.host?.trim();
    return {
      ...(port !== undefined ? { port } : {}),
      ...(host ? { host } : {}),
    };
  } catch {
    throw new Error("Invalid dashboard arguments; see persephone dashboard --help");
  }
}

export async function dashboard(args: string[]): Promise<void> {
  const options = parseDashboardArgs(args);
  if (options.help) {
    console.log(help);
    return;
  }
  const { startDashboard } = await import("../../dashboard/src/server.ts");
  const server = startDashboard(options);
  await new Promise<void>((resolve) => {
    const stop = () => {
      server.stop(true);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

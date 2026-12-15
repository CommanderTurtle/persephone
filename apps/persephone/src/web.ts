import { parseArgs } from "node:util";

const help = `Persephone · OMP Sessions
  persephone web [serve] [--dev-localhost] [--port PORT] [--origin ORIGIN]
  persephone web serve-guidance

Build once from the checkout with bun run build. Start the foreground gateway
with its own configuration; no messaging profiles are read or started.
Use --dev-localhost for a same-machine preview only. Never forward that port.
For mobile access, configure Tailscale Serve and an allowlist first.
Stop with Ctrl+C. See docs/OPERATIONS.md for the gateway setup.`;

/** Only expose foreground serving and setup guidance, never service management. */
export function webCommand(args: string[]): string[] {
  if (args.length === 1 && args[0] === "serve-guidance") return args;
  const flags = args[0] === "serve" ? args.slice(1) : args;
  if (flags.length === 1 && ["-h", "--help", "help"].includes(flags[0]!)) return ["help"];
  try {
    parseArgs({
      args: flags,
      options: {
        "dev-localhost": { type: "boolean" },
        port: { type: "string" },
        origin: { type: "string" },
      },
    });
  } catch {
    throw new Error("Invalid web arguments; see persephone web --help");
  }
  return ["serve", ...flags];
}

export async function web(args: string[]): Promise<void> {
  const command = webCommand(args);
  if (command[0] === "help") return console.log(help);
  const index = new URL("../../web/dist/index.html", import.meta.url);
  if (command[0] === "serve" && !(await Bun.file(index).exists())) {
    throw new Error("OMP Sessions is not built. Run bun run build from the repository root first.");
  }
  const { main } = await import("../../gateway/src/cli.ts");
  await main(command);
}

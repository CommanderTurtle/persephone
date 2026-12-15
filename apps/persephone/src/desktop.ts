import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { Public } from "./config.ts";
import { environment } from "./launch.ts";

type Settings = NonNullable<Public["computer"]>;
type Worker = ChildProcessByStdio<Writable, Readable, null>;
type Reply = { stdout?: string; exit?: number; png?: string };

export function invocation(c: Settings, name: string) {
  if (c.driver === "omarchy") return [c.bridge] as const;
  return [
    "docker",
    "run",
    "--pull=never",
    "--rm",
    "--init",
    "-i",
    "--name",
    name,
    "--user=1000:1000",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=300",
    "--memory=3g",
    "--cpus=2",
    "--shm-size=512m",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=1g,mode=1777",
    "--tmpfs",
    "/home/ubuntu:rw,nosuid,nodev,size=1g,uid=1000,gid=1000,mode=0700", // Fixed Ubuntu image path. identifier-leak-allow
    "--network=" + c.network,
    ...(c.runtime === "runsc" ? ["--runtime=runsc"] : []),
    c.image,
  ] as const;
}

export interface Channel {
  exchange(job: object, signal: AbortSignal): Promise<Reply>;
}

// One lazy, private byte stream per turn. No model-supplied argv, host shell, mounts or published ports.
export class Desktop implements Channel {
  private child?: Worker;
  private readonly name = "persephone-" + crypto.randomUUID();
  private completion?: Promise<void>;
  private stopped = false;
  private queue = Promise.resolve();
  private pending:
    | { id: string; resolve: (value: Reply) => void; reject: (reason: Error) => void }
    | undefined;
  constructor(
    private c: Settings,
    private lifetime: AbortSignal,
    private command: (c: Settings, name: string) => readonly [string, ...string[]] = invocation,
  ) {}

  private abort = () => {
    this.stopped = true;
    this.pending?.reject(new Error("Desktop disconnected"));
    this.pending = undefined;
    this.child?.stdin.destroy();
    this.child?.kill("SIGKILL");
  };

  private start() {
    const [bin, ...args] = this.command(this.c, this.name);
    const worker = spawn(bin, args, {
      env: environment(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = worker;
    this.completion = new Promise((resolve) => {
      worker.once("close", () => {
        this.stopped = true;
        this.pending?.reject(new Error("Desktop closed"));
        resolve();
      });
      worker.once("error", () => {
        this.stopped = true;
        this.pending?.reject(new Error("Desktop unavailable"));
        resolve();
      });
    });
    worker.stdin.on("error", this.abort);
    worker.stdout.on("error", this.abort);
    let line = "";
    worker.stdout.setEncoding("utf8");
    worker.stdout.on("data", (s: string) => {
      line += s;
      if (line.length > 1_000_000 || !this.pending) return this.abort();
      if (!line.includes("\n")) return;
      try {
        const value = JSON.parse(line);
        if (value.id !== this.pending.id) throw new Error("Stale reply");
        if (value.ok === true) this.pending.resolve(value);
        else this.pending.reject(new Error("Guest action failed"));
        this.pending = undefined;
        line = "";
      } catch {
        this.abort();
      }
    });
    this.lifetime.addEventListener("abort", this.abort, { once: true });
    return worker;
  }

  exchange(job: object, signal: AbortSignal) {
    const work = this.queue.then(async () => {
      signal.throwIfAborted();
      this.lifetime.throwIfAborted();
      if (this.stopped) throw new Error("Desktop stopped");
      const timeout = AbortSignal.timeout(this.child ? 75000 : 135000);
      const scope = AbortSignal.any([signal, timeout]);
      const worker = this.child ?? this.start();
      scope.addEventListener("abort", this.abort, { once: true });
      try {
        const id = crypto.randomUUID();
        return await new Promise<Reply>((resolve, reject) => {
          this.pending = { id, resolve, reject };
          worker.stdin.write(JSON.stringify({ id, job }) + "\n");
        });
      } finally {
        scope.removeEventListener("abort", this.abort);
      }
    });
    this.queue = work.then(
      () => {},
      () => {},
    );
    return work;
  }

  async close() {
    if (!this.child) return;
    this.lifetime.removeEventListener("abort", this.abort);
    const force = this.stopped || !!this.pending;
    this.stopped = true;
    this.child.stdin.end();
    const deadline = setTimeout(this.abort, 3000);
    try {
      await this.completion;
    } finally {
      clearTimeout(deadline);
    }
    if (this.c.driver === "docker" && (force || this.child.exitCode !== 0)) {
      // Killing a Docker client is not the same as terminating its container.
      const cleanup = spawn("docker", ["rm", "--force", this.name], {
        stdio: "ignore",
        env: environment(),
        windowsHide: true,
        timeout: 10000,
      });
      await new Promise<void>((resolve) => {
        cleanup.once("close", () => resolve());
        cleanup.once("error", () => resolve());
      });
    }
  }
}

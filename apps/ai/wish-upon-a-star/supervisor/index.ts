// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as sleep } from "node:timers/promises";
import { idle } from "./basalt.ts";
import type { SupervisorConfig } from "./config.ts";
import { basaltHeld, exclusive, holdBasalt, stateRoot, type Checkpoint, type Journal } from "./state.ts";
import { panes, Unreadable, type Pane, type Role } from "./tmux.ts";

export { supervisorSchema, type SupervisorConfig } from "./config.ts";
export { basaltHeld, busy } from "./state.ts";

type Run<T> = (signal: AbortSignal) => Promise<T>;
type Host = ReturnType<typeof panes> & {
  idle(signal: AbortSignal): Promise<boolean>;
  wait(ms: number, signal?: AbortSignal): Promise<void>;
};

function host(config: SupervisorConfig, comfyDir: string): Host {
  return {
    ...panes(config, comfyDir),
    idle: (signal) => idle(config, signal),
    wait: (ms, signal) => sleep(ms, undefined, signal ? { signal } : {}),
  };
}

function requireSafe(ok: unknown, why = "what the panes show is not what the handoff recorded"): asserts ok {
  if (!ok) throw new Error("Wish handoff uncertain; " + why + "; verify dedicated service panes before retrying");
}

async function render<T>(run: Run<T>, deadline: AbortSignal, check: () => void) {
  const stopped = new AbortController();
  const signal = AbortSignal.any([deadline, stopped.signal]);
  signal.throwIfAborted();
      const monitor = setInterval(() => {
        try {
          check();
        } catch (e) {
          // A look that could not be taken says nothing about the render: the pane may be scrolled, a
          // /proc entry may have vanished an instant before the read, tmux may not have answered in
          // time. Killing the race here would throw away a picture that has already been exported,
          // posted or is a moment away, so an unreadable pane is simply no news; the deadline still
          // answers for it, so being unsure can never stretch the wish past its own timeout. Which
          // half of "exited or changed" it was stays the whole answer for the operator.
          if (e instanceof Unreadable) return;
          stopped.abort(new Error("Comfy service exited or changed during rendering: " + (e as Error).message));
        }
      }, 1000);
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  const task = run(signal);
  try {
    return await Promise.race([task, aborted]);
  } finally {
    clearInterval(monitor);
    signal.removeEventListener("abort", cancel);
    // Whoever lost the race is still in flight: the render that outlived its own deadline, or the abort
    // that arrived a breath after the picture posted. Nothing awaits the loser, so a late
    // `Messaging request failed` out of that continuation surfaces as an unhandled rejection and ends
    // the process on its own. The winner's outcome is already fixed; this only classifies the noise.
    task.catch(() => {});
    aborted.catch(() => {});
  }
}

export function handoff(
  config: SupervisorConfig,
  comfyDir: string,
  journal: Journal,
  io = host(config, comfyDir),
  state = stateRoot,
  // Tells whoever pressed that their wish is waiting, and why: Basalt is either
  // still coming back up after the last render, or decoding somebody else's. It is
  // called once per wish, before the first wait, never on the retries after it.
  deferred?: (why: "starting" | "decoding") => unknown,
) {
  const key = Bun.CryptoHasher.hash("sha256", JSON.stringify([config, comfyDir]), "hex");
  const ms = (seconds: number) => seconds * 1000;

  function current(role: Role, expected: Pane): Pane {
    const pane = shell(role, expected);
    if (expected.job && pane.job)
      requireSafe(
        pane.job === expected.job,
        role + " pane is running " + pane.job + ", not the " + expected.job + " this wish started",
      );
    return pane;
  }

  // The pane's own shell — and for Comfy its working directory — is what makes it the same service.
  function shell(role: Role, expected: Pane): Pane {
    const pane = io.inspect(role);
    requireSafe(pane.shell === expected.shell, role + " pane is a different shell than the one recorded");
    return pane;
  }

  // A foreground job that is not the recorded one is a service somebody restarted by hand: a pane
  // runs one job, so the process this record meant to interrupt or relaunch is gone, and the work it
  // still owed has already been done by whoever pressed the keys. Return that running service so
  // recovery can leave it alone and finish the record, rather than refusing to serve at all until an
  // operator deletes the file. A changed shell or configuration is still refused: that is a different
  // service, not a restarted one.
  function replaced(role: Role, expected: Pane): Pane | null {
    const now = shell(role, expected);
    return now.job && now.job !== expected.job ? now : null;
  }

  // Poll for an actual foreground transition. A delay alone is not proof
  // that a service has stopped or that an empty shell accepted a command.
  async function transition(role: Role, expected: Pane, started: boolean, signal?: AbortSignal) {
    // This is the string that ends up on the wish's row, so it has to say which pane, which direction,
    // and what was wrong the last time it was read — not just that a clock ran out.
    let last: unknown;
    for (let i = 0; i < (started ? 50 : 300); i++) {
      signal?.throwIfAborted();
      try {
        const pane = current(role, expected);
        if (Boolean(pane.job) === started) return pane;
      } catch (error) {
        // The old foreground job may vanish while reading its proc metadata.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        last = error;
      }
      await io.wait(100, signal);
    }
    throw new Error(
      "Wish timed out waiting for the " +
        (role === "basalt" ? config.basalt_pane : config.comfy_pane) +
        " pane to " +
        (started ? "start" : "stop") +
        (last ? "; it last read: " + ((last as Error).message ?? last) : "; it never changed"),
    );
  }

  // Recovery runs outside the generation deadline. Never repeat an interrupt,
  // restart over a running job, or adopt a changed shell/process/configuration.
  // `adopt` is for a record left by a process that is already gone: a service somebody
  // restarted by hand is then a fact about the world, not a mismatch to refuse. Inside our
  // own run the recorded jobs are the ones we started, so a changed one means our render
  // was disturbed and the wisher is told so instead.
  async function recover(adopt: boolean) {
    const pending = journal.load();
    if (!pending) return;
    requireSafe(pending.config === key, "the supervisor configuration changed since the handoff was recorded");
    const taken = (role: Role, expected: Pane) => (adopt ? replaced(role, expected) : null);
    const comfyTaken = pending.phase === "restart-basalt" ? null : taken("comfy", pending.comfy);
    const basaltTaken = taken("basalt", pending.basalt);
    if (pending.phase === "restart-basalt") {
      if (!basaltTaken) await transition("basalt", { ...pending.basalt, job: null }, true);
    } else {
      if (pending.phase === "stop-basalt") {
        if (!basaltTaken) await transition("basalt", pending.basalt, false);
      } else {
        if (!comfyTaken) {
          if (pending.phase === "start-comfy") await io.wait(500);
          const comfy = current("comfy", pending.comfy);
          if (pending.phase !== "stop-comfy") {
            // The result is already posted by now; Comfy keeps the VRAM until it
            // is interrupted, so let it settle first and then stop it once. If it
            // died during the render there is nothing to interrupt, and starting
            // it again would hold the GPU away from Basalt.
            await io.wait(ms(config.comfy_stop_seconds));
            if (comfy.job) {
              journal.save({ ...pending, phase: "stop-comfy", comfy });
              io.send("comfy", comfy);
            }
          }
          if (comfy.job) await transition("comfy", pending.comfy, false);
        }
      }
      if (basaltTaken) holdBasalt(config.basalt_ready_seconds, state);
      else {
        const basalt = current("basalt", pending.basalt);
        requireSafe(!basalt.job, "the basalt pane is serving " + basalt.job + " where the record expects it stopped");
        journal.save({ ...pending, phase: "restart-basalt" });
        io.send("basalt", basalt);
        await transition("basalt", basalt, true);
        holdBasalt(config.basalt_ready_seconds, state);
      }
    }
    journal.save(null);
  }

  async function execute<T>(signal: AbortSignal, run: Run<T>): Promise<T> {
    await recover(true);
    const held = basaltHeld(state);
    if (held) await io.wait(held - Date.now(), signal);
    let basalt: Pane;
    let comfy: Pane;
    // Basalt may be mid-decode for somebody else. A confirmed wish waits it
    // out a fixed number of times rather than queueing behind it forever.
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      comfy = io.inspect("comfy");
      requireSafe(!comfy.job, "the comfy pane is still serving " + comfy.job + " before the wish began");
      try {
        basalt = io.inspect("basalt", true);
      } catch {
        if (attempt >= config.retry_attempts) throw new Error("Basalt is not serving on its pane");
        // It is still coming back after the last render, which takes seconds, so this
        // is the short wait and the one the person is told about.
        if (attempt === 0) await deferred?.("starting");
        await io.wait(ms(config.starting_retry_seconds), signal);
        continue;
      }
      if (basalt.job && (await io.idle(signal))) break;
      if (attempt >= config.retry_attempts) throw new Error("Basalt is still answering another request");
      if (attempt === 0) await deferred?.("decoding");
      await io.wait(ms(config.retry_seconds), signal);
    }
    signal.throwIfAborted();
    requireSafe(!current("comfy", comfy).job, "the comfy pane started a job while Basalt was being checked");
    const pending: Checkpoint = { config: key, phase: "stop-basalt", basalt, comfy };
    journal.save(pending);
    try {
      io.send("basalt", basalt);
      await transition("basalt", basalt, false, signal);
      await io.wait(ms(config.basalt_stop_seconds), signal);
      signal.throwIfAborted();
      requireSafe(!current("comfy", comfy).job, "the comfy pane started on its own before the handoff could");
      journal.save({ ...pending, phase: "start-comfy", comfy });
      io.send("comfy", comfy);
      const running = await transition("comfy", comfy, true, signal);
      journal.save({ ...pending, phase: "render", comfy: running });
      // The failure catcher starts when Comfy is up: submission, the render,
      // the output watcher and the Discord post all live inside it.
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(ms(config.deadline_seconds))]);
      await io.wait(ms(config.comfy_start_seconds), deadline);
      const check = () =>
        requireSafe(
          current("comfy", running).job,
          "the comfy pane went back to an idle shell: ComfyUI exited and nothing rendered",
        );
      check();
      return await render(run, deadline, check);
    } finally {
      await recover(false);
    }
  }

  return { execute, recover: () => recover(true) };
}

export async function supervise<T>(
  config: SupervisorConfig,
  signal: AbortSignal,
  run: Run<T>,
  comfyDir: string,
  // Whoever pressed is told why the wish is waiting; the machine-wide state root
  // stays the last argument, because callers never override it.
  deferred?: (why: "starting" | "decoding") => unknown,
  state = stateRoot,
): Promise<T> {
  return exclusive(
    (journal) => handoff(config, comfyDir, journal, undefined, state, deferred).execute(signal, run),
    state,
  );
}

export async function recoverSupervisor(config: SupervisorConfig, comfyDir: string, state = stateRoot) {
  await exclusive((journal) => handoff(config, comfyDir, journal, undefined, state).recover(), state);
}

// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import type { SupervisorConfig } from "./config.ts";

export type Role = "basalt" | "comfy";
export type Pane = { shell: string; job: string | null };

// The guard protects a GPU handoff and somebody's running LLM, so it refuses on the slightest
// mismatch. It has to say which one: an operator staring at a failed wish cannot retrace ten
// conditions across two panes, and every mismatch names something they can look at and fix.
/** A service pane could not be read: tmux did not answer, the process identity is gone, the pane is
 *  not the one the handoff started on, it is being scrolled through. None of that is evidence about the
 *  render, and the monitor inside a running wish keeps waiting on it — only a pane that *was* read and
 *  shows the service standing down ends that wait. Every other caller still refuses. */
export class Unreadable extends Error {}

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Unreadable("Wish: cannot verify dedicated tmux service pane — " + why);
}

// Only numeric metadata for the exact two configured targets. Never read a
// terminal, list other panes or run a shell in the bot process.
const format = "#{pane_id}:#{pane_pid}:#{pane_dead}:#{pane_in_mode}:#{pane_input_off}:#{pane_synchronized}";
function tmux(...args: string[]) {
  const result = Bun.spawnSync(["tmux", "-N", ...args], {
    timeout: 2000,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  check(result.success, "tmux " + args.slice(0, 3).join(" ") + " … did not answer");
  return result.stdout.toString().trim();
}

// Live, unheld, and idle except that somebody is looking at its scrollback. Copy mode is tmux holding
// the screen, not the service holding anything, and a scroll wheel over the pane would otherwise stop a
// GPU handoff — and every later recovery with it, because recovery reads the same panes.
const watched = /^%\d+:[1-9]\d*:0:1:0:0$/;

// tmux's own way out of copy mode: a mode command, so it never reaches the shell or the service, and it
// sends no keystroke anywhere. A pane that left copy mode between the two looks answers "not in a mode"
// with a nonzero status; the state we wanted is already true, so that answer is not a failure.
function leaveMode(pane: string) {
  Bun.spawnSync(["tmux", "-N", "send-keys", "-t", pane, "-X", "cancel"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: 2000,
  });
}

export function shellPid(pane: string, metadata: string) {
  const match = /^(%\d+):([1-9]\d*):0:0:0:0$/.exec(metadata);
  // Only an idle, unheld pane can be steered: dead, copy-mode, muted or frozen panes are refused by
  // the shape of this record itself.
  check(match && match[1] === pane, "pane " + pane + " is not a plain live pane (" + metadata + ")");
  return Number(match[2]);
}

function proc(pid: number) {
  check(Number.isSafeInteger(pid) && pid > 1, "no such process " + pid);
  const root = "/proc/" + pid;
  const stat = readFileSync(root + "/stat", "utf8");
  // Linux fields after the parenthesized comm: state, ppid, pgrp, session, tty_nr, tpgid, ... starttime.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  check(
    fields[2] === String(pid) && Number(fields[4]) > 0 && Number(fields[19]) > 0,
    "process " + pid + " is gone or has no controlling terminal",
  );
  return {
    id: pid + ":" + fields[19],
    parent: Number(fields[1]),
    session: Number(fields[3]),
    tty: fields[4],
    foreground: Number(fields[5]),
    executable: basename(readlinkSync(root + "/exe")),
    cwd: readlinkSync(root + "/cwd"),
  };
}

// Match the exact API listener, not just a pane whose title says "python".
// Linux /proc/net/tcp holds local addresses in host byte order: a loopback bind is 0100007F and a
// bind to every address is 00000000; /proc/net/tcp6 carries ::1 as 00000000000000000000000001000000
// and :: as all zeros, and a service bound to only one family is still the service. Both families
// and both addresses are accepted, because an operator may serve Basalt on any of them. One service
// may also hold more than one socket for the same port — loopback and public binds side by side, or
// a router with replicas — so the rule is not "exactly one listener exists" but "the pane's own
// process holds one of them", which is the only part that says this pane is the one serving.
const hex = (port: number) => port.toString(16).padStart(4, "0").toUpperCase();
const servedLocally = /^(?:0100007F|00000000|0{32}|0{24}01000000):/;
export function ownsListener(pid: number, port: number) {
  const listening = new Set<string>();
  for (const family of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let table: string;
    try {
      table = readFileSync(family, "utf8");
    } catch {
      continue; // this host carries no such socket table
    }
    for (const row of table
      .trim()
      .split("\n")
      .map((row) => row.trim().split(/\s+/))
      .filter((row) => row[3] === "0A" && servedLocally.test(row[1]!) && row[1]!.endsWith(":" + hex(port))))
      if (row[9]) listening.add(row[9]);
  }
  if (!listening.size) return false;
  const root = "/proc/" + pid + "/fd/";
  let descriptors: string[];
  try {
    descriptors = readdirSync(root);
  } catch {
    // The process vanished between looking at the pane and looking at the port, or its descriptors
    // are not ours to read. Either way this pane has not proven it is the one serving.
    return false;
  }
  return descriptors.some((fd) => {
    try {
      const socket = /^socket:\[(\d+)\]$/.exec(readlinkSync(root + fd));
      return socket ? listening.has(socket[1]!) : false;
    } catch {
      return false;
    } // A descriptor may have closed.
  });
}

function literalCommand(argv: string[]) {
  return argv.map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
}

export function keys(config: SupervisorConfig, role: Role, pane: string, interrupt: boolean) {
  if (interrupt) return ["send-keys", "-t", pane, "C-c"];
  const command = role === "basalt" ? config.basalt_command : config.comfy_command;
  return ["send-keys", "-t", pane, "-l", literalCommand(command), ";", "send-keys", "-t", pane, "Enter"];
}

// Validate the concrete foreground command, including the common case where
// uv has replaced itself with the venv Python. Never log or persist argv.
export function matchesComfy(command: string[], argv: string[]) {
  const args =
    basename(command[0]!) === "uv" &&
    command[1] === "run" &&
    /^python(?:\d+(?:\.\d+)*)?$/.test(basename(argv[0] ?? ""))
      ? command.slice(2)
      : command.slice(1);
  return args.length === argv.length - 1 && args.every((arg, i) => arg === argv[i + 1]);
}

export function panes(config: SupervisorConfig, comfyDir: string) {
  // A service pane is named, not numbered: resolve it afresh for every action,
  // so a restarted tmux server or a moved window cannot pin a dead id.
  function resolve(name: string) {
    if (name.startsWith("%")) return name;
    const id = tmux("display-message", "-p", "-t", name, "#{pane_id}");
    check(/^%\d+$/.test(id), "No pane named " + name + " — start the service pane the config names");
    return id;
  }
  const paneTarget = (role: Role) => resolve(role === "basalt" ? config.basalt_pane : config.comfy_pane);
  function inspect(role: Role, verifyPort = false): Pane {
    const pane = paneTarget(role);
    let metadata = tmux("display-message", "-p", "-t", pane, format);
    if (watched.test(metadata)) {
      leaveMode(pane);
      metadata = tmux("display-message", "-p", "-t", pane, format);
    }
    const pid = shellPid(pane, metadata);
    const shell = proc(pid);
    check(
      ["bash", "zsh"].includes(shell.executable) && shell.session === pid,
      "pane " + pane + " does not own a plain shell (found " + shell.executable + ", pid " + pid + ", session " + shell.session + ")",
    );
    if (role === "comfy")
      check(
        realpathSync(comfyDir) === shell.cwd,
        "pane " + pane + " is sitting in " + shell.cwd + ", not the configured comfy_dir",
      );
    const id = shell.id + ":" + Bun.hash(shell.cwd).toString(16);
    if (shell.foreground === pid) {
      check(!verifyPort, "pane " + pane + " is idle at a shell, so it cannot be serving port " + config.basalt_port);
      return { shell: id, job: null };
    }
    // Between one look and the next the job can die: ComfyUI interrupted during its imports exits
    // immediately, and for a moment the terminal still names it as its foreground process. Its
    // executable and directory are already gone, so there is nothing to identify — but a process that
    // is gone holds neither the port nor the GPU, and there is nothing left to interrupt, so the pane
    // is idle for the handoff's purposes and the wish that started it says so plainly.
    let child: ReturnType<typeof proc>;
    try {
      child = proc(shell.foreground);
    } catch {
      check(!verifyPort, "pane " + pane + "'s job has exited without serving port " + config.basalt_port);
      return { shell: id, job: null };
    }
    const command = role === "basalt" ? config.basalt_command : config.comfy_command;
    const executable = basename(command[0]!);
    const python = /^python(?:\d+(?:\.\d+)*)?$/.test(child.executable);
    check(
      child.parent === pid &&
        child.session === pid &&
        child.tty === shell.tty &&
        child.foreground === shell.foreground &&
        child.executable !== "omp",
      "pane " +
        pane +
        "'s foreground is " +
        child.executable +
        ", which the pane did not start itself (parent " +
        child.parent +
        ", expected " +
        pid +
        ")",
    );
    // bin/basalt serve execs Python; uv run can similarly exec the venv Python.
    check(
      child.executable === executable ||
        (python && (["basalt", "uv"].includes(executable) || executable.startsWith("python"))),
      "pane " + pane + " is running " + child.executable + ", not the configured " + executable,
    );
    if (role === "comfy") {
      const argv = readFileSync("/proc/" + shell.foreground + "/cmdline", "utf8")
        .split("\0")
        .slice(0, -1);
      // A command line reads empty for the instant an execve is in flight — which is exactly when the
      // handoff first looks at the job it started a moment ago, `uv run` handing off to the venv
      // Python. There is nothing to conclude from a blank line, and calling it the wrong command
      // refused the wish outright. The process was already identified by pid and start time; the next
      // look at it, a second later, either matches or names the command it turned out to be.
      if (argv.length)
        check(
          matchesComfy(command, argv),
          "pane " +
            pane +
            " is running " +
            basename(argv[0]!) +
            " with " +
            (argv.length - 1) +
            " arguments, not the configured command",
        );
    }
    if (verifyPort)
      check(
        ownsListener(shell.foreground, config.basalt_port),
        "basalt_port " + config.basalt_port + " is not held by pane " + pane + "'s own process",
      );
    return { shell: id, job: child.id };
  }

  function send(role: Role, expected: Pane) {
    const now = inspect(role, role === "basalt" && !!expected.job);
    check(
      now.shell === expected.shell && now.job === expected.job,
      "pane " +
        role +
        " is not the service the handoff recorded (shell " +
        (now.shell === expected.shell ? "same" : "changed") +
        ", job " +
        (now.job ?? "idle") +
        " where " +
        (expected.job ?? "idle") +
        " was expected)",
    );
    tmux(...keys(config, role, paneTarget(role), !!expected.job));
  }

  return { inspect, send, paneTarget };
}

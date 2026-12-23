// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";

// A pane is addressed the way an operator addresses it by hand: its own id or
// any tmux target name (session, session:window, session:window.pane) that
// resolves to exactly one pane when the handoff runs.
const target = z.string().regex(/^(?:%[0-9]{1,10}|[A-Za-z0-9_.:-]{1,64})$/);
const command = z
  .array(
    z
      .string()
      .min(1)
      .max(2048)
      .regex(/^[^\x00-\x1f\x7f-\x9f]+$/),
  )
  .min(1)
  .max(128)
  .refine(
    (args) =>
      !args[0]?.startsWith("-") &&
      !/(?:^|\/)omp$/.test(args[0] ?? "") &&
      Buffer.byteLength(args.join(" ")) < 8192,
    "Expected a fixed service command",
  );
const seconds = (max: number) => z.int().min(0).max(max);

export const supervisorSchema = z
  .strictObject({
    basalt_pane: target,
    comfy_pane: target,
    basalt_command: command,
    comfy_command: command,
    basalt_port: z.int().min(1).max(65535).default(8080),
    basalt_api_key_env: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .optional(),
    // Each wait belongs to one service, because each service takes its own
    // time: Comfy answers in seconds, Basalt reloads its model slowly.
    basalt_stop_seconds: seconds(120).default(5), // after interrupting Basalt, before Comfy starts
    comfy_start_seconds: seconds(120).default(5), // after starting Comfy, before the graph is submitted
    comfy_stop_seconds: seconds(60).default(2), // after the result is posted, before Comfy is interrupted
    basalt_ready_seconds: seconds(600).default(25), // held in state after Basalt is relaunched
    deadline_seconds: z.int().min(1).max(3600).default(150), // submission, render, watcher and post
    retry_seconds: z.int().min(1).max(3600).default(120), // Basalt mid-decode: a wish waits it out
    starting_retry_seconds: seconds(600).default(60), // Basalt not answering yet: it reloads in seconds
    retry_attempts: z.int().min(1).max(10).default(5),
  })
  .refine((c) => c.basalt_pane !== c.comfy_pane, "Use two distinct dedicated service panes");

export type SupervisorConfig = z.output<typeof supervisorSchema>;

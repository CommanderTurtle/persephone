// Use the same pure compiler as Macrohelp's Wayland dispatch tests.
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const source = readFileSync(process.env.MACROHELP_WORKFLOW || "/opt/persephone/Workflow.js", "utf8");
const registry = runInNewContext(source + "\n({compile, drag})");
const { job, id } = JSON.parse(readFileSync(0, "utf8"));
if (!/^[0-9a-f-]{36}$/.test(id)) throw Error("Invalid turn");
const env = {
  vars: { A: "", S: "", D: "", F: "" },
  points: Array(16).fill(null),
  zones: {},
  shells: {},
  buffers: { Z: job.buffers?.Z ?? "", X: "", C: "", V: "" },
};
const actions = [];
if (job.script) {
  const result = registry.compile(job.script, env, {});
  if (result.next || result.steps.some((step) => step.kind !== "input"))
    throw Error("Unexpected registry operation");
  for (const step of result.steps) actions.push(...step.actions);
}
if (job.drag) actions.push(registry.drag(job.drag));
if (job.horizontal) actions.push({ type: "scroll", horizontal: job.horizontal, vertical: 0 });
if (job.command) {
  // Macrohelp rejects {exec}. A permitted temporary system task launches the guest-local capture helper.
  const encoded = Buffer.from(job.command, "utf8").toString("base64");
  actions.push({
    type: "systemcommand",
    sysCommandType: "executeprogram",
    sysCommandParam1: "/usr/bin/python3",
    sysCommandParam2: "-I /opt/persephone/shell.py " + id + " " + encoded,
  });
}
process.stdout.write(
  JSON.stringify({
    name: "desktop-" + id,
    delay: 0,
    loop: 1,
    run: true,
    cleanup: true,
    task: { docType: "ScheduleTask File", actions },
  }),
);

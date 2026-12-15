import { createInterface } from "node:readline";
let n = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { job, id } = JSON.parse(line);
  if (job.stall) await Bun.sleep(1000000);
  const json = JSON.stringify({ id: job.wrong ? "stale" : id, ok: true, exit: 0, stdout: String(++n) });
  process.stdout.write(json.slice(0, 6));
  await Bun.sleep(2);
  console.log(json.slice(6));
}

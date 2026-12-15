import { z } from "zod";

const model = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9._:/@+-]{0,199}$/i);
const pool = z.array(model).min(1).max(32);
export function modelPool(value: unknown) {
  const parsed = pool.safeParse(typeof value === "string" ? value.split(",") : value);
  if (!parsed.success) throw new Error("Invalid RoboOMP model");
  return parsed.data.join(",");
}

const seconds = z.int().min(1).max(86400);
const rate = z.int().min(0).max(100000);
const account = z
  .string()
  .regex(/^@?[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?(?:\[bot\])?$/i)
  .transform((s) => s.replace(/^@/, "").toLowerCase());
const accounts = z.array(account).max(100);
const bare = (s: string) => s.replace(/\[bot\]$/, "");

// Only these worker settings are operator-configurable. Unset keys stay out of
// the deployment: existing setups and the image's own defaults still apply.
const fields = {
  provider: ["ROBOMP_PROVIDER", z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/i)],
  reviewerBots: ["ROBOMP_REVIEWER_BOTS", accounts],
  prReviewSkipBots: ["ROBOMP_PR_REVIEW_SKIP_BOTS", accounts.transform((names) => names.map(bare))],
  rateLimitWindowSeconds: ["ROBOMP_RATE_LIMIT_WINDOW_SECONDS", seconds],
  rateLimitDefault: ["ROBOMP_RATE_LIMIT_DEFAULT", rate],
  rateLimitContributor: ["ROBOMP_RATE_LIMIT_CONTRIBUTOR", rate],
  rateLimitUnlimited: ["ROBOMP_RATE_LIMIT_UNLIMITED", accounts],
  questionAutocloseHours: ["ROBOMP_QUESTION_AUTOCLOSE_HOURS", z.number().positive().max(8760)],
  questionAutocloseScanSeconds: ["ROBOMP_QUESTION_AUTOCLOSE_SCAN_SECONDS", seconds],
  taskTimeoutSeconds: ["ROBOMP_TASK_TIMEOUT_SECONDS", seconds],
  taskTimeoutHardGraceSeconds: ["ROBOMP_TASK_TIMEOUT_HARD_GRACE_SECONDS", seconds],
  taskCompletionMaxReminders: ["ROBOMP_TASK_COMPLETION_MAX_REMINDERS", z.int().min(0).max(32)],
  requestTimeoutSeconds: ["ROBOMP_REQUEST_TIMEOUT_SECONDS", seconds],
  maxEventHistory: ["ROBOMP_MAX_EVENT_HISTORY", z.int().min(1000).max(1000000)],
  eventMaxRetries: ["ROBOMP_EVENT_MAX_RETRIES", z.int().min(0).max(32)],
  eventRetryDelaysSeconds: ["ROBOMP_EVENT_RETRY_DELAYS_SECONDS", z.array(seconds).min(1).max(32)],
  issueIndexSyncSeconds: ["ROBOMP_ISSUE_INDEX_SYNC_SECONDS", z.int().min(0).max(86400)],
  nativesCacheEnabled: ["ROBOMP_NATIVES_CACHE_ENABLED", z.boolean()],
  nativesCacheMaxEntriesPerRepo: ["ROBOMP_NATIVES_CACHE_MAX_ENTRIES_PER_REPO", z.int().positive()],
  nativesCacheMaxBytes: ["ROBOMP_NATIVES_CACHE_MAX_BYTES", z.int().positive()],
  nativesCacheGcIntervalSeconds: ["ROBOMP_NATIVES_CACHE_GC_INTERVAL_SECONDS", seconds],
  reclaimWorkspaceCaches: ["ROBOMP_RECLAIM_WORKSPACE_CACHES", z.boolean()],
} as const;

type Field = keyof typeof fields;
export const policyKeys = Object.keys(fields) as Field[];
type Policy = { [K in Field]?: z.output<(typeof fields)[K][1]> };

export function workerPolicy(options: Record<string, unknown>, botLogin: string): Policy {
  const policy: Policy = {};
  for (const key of policyKeys) {
    if (options[key] === undefined) continue;
    const parsed = fields[key][1].safeParse(options[key]);
    if (!parsed.success) throw new Error("Invalid RoboOMP " + key);
    Object.assign(policy, { [key]: parsed.data });
  }
  // A trusted reviewer bypasses upstream's ordinary self-comment filter.
  if (policy.reviewerBots?.some((name) => bare(name) === botLogin))
    throw new Error("RoboOMP cannot trust itself as a reviewer");
  return policy;
}

export function workerEnvironment(policy: Policy) {
  const env: Record<string, string> = {};
  for (const key of policyKeys) {
    const value = policy[key];
    if (value !== undefined) env[fields[key][0]] = String(value);
  }
  return env;
}

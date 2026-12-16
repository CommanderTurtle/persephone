import { listed, type Personal } from "./config.ts";
import type { Message } from "./platform.ts";

export const controls: [string, string, string?][] = [
  ["help", "Show conversation commands"],
  ["status", "Show this session's model and permissions"],
  ["whoami", "Show your access"],
  ["new", "Start a fresh conversation", "Optional title"],
  ["reset", "Start a fresh conversation"],
  ["stop", "Stop this conversation's pending work"],
  ["usage", "Show session usage"],
  ["insights", "Show message, tool and token counts for this session"],
  ["compress", "Compact the conversation"],
  ["undo", "Rewind your last turn, not external actions"],
  ["retry", "Retry your last chat turn"],
  ["model", "Show or change the model", "Provider:model, default or reset"],
  ["title", "Show or change the title", "Title"],
  ["resume", "List or resume conversations", "Number, title, full or search <text>"],
  ["personality", "Show or change the personality", "Name or none"],
  ["reasoning", "Set the reasoning effort", "none, minimal, low, medium, high, xhigh, max or reset"],
  ["queue", "Queue a prompt for this conversation", "Prompt"],
  ["steer", "Guide your running turn, or queue a follow-up", "Guidance"],
  ["bg", "Run a separate background task", "Prompt"],
  ["btw", "Ask a separate question without changing the conversation", "Question"],
];

export function commandAccess(p: Personal, m: Message) {
  const policy = p.messaging!;
  const admins = m.direct ? policy.allow_admin_from : policy.group_allow_admin_from;
  const admin = !admins.length || listed(admins, m);
  const allowed = m.direct && policy.user_allowed_commands.length
    ? policy.user_allowed_commands : policy.group_user_allowed_commands;
  function allows(text: string) {
    const key = text.trimStart().split(/\s+/, 1)[0]!.toLowerCase();
    if (admin || !key.startsWith("/") || ["/help", "/commands", "/whoami"].includes(key)) return true;
    if (policy.reset_triggers.includes(key) && key !== "/stop")
      return allowed.includes("reset") || allowed.includes("new");
    return allowed.includes(key.slice(1));
  }
  return { tier: !admins.length ? "unrestricted" : admin ? "admin" : "user", allows };
}

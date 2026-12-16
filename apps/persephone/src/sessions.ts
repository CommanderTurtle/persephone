import type { Database } from "bun:sqlite";
import type { Personal } from "./config.ts";
import { conversation } from "./config.ts";
import { digest } from "./launch.ts";
import type { Message } from "./platform.ts";

export type Session = {
  generation: number;
  model: string | undefined;
  instructions?: string;
  silence: boolean;
  speaker: string | undefined;
  command: undefined | "compact" | "get_session_stats" | "undo" | "retry";
};
type History = { n: number; title: string; model: string | null; personality: string | null };
export function channel(p: Personal, m: Message) {
  const policy = p.messaging;
  const find = <T>(map?: Record<string, T>) => {
    for (const key of [m.thread, m.room]) if (key && map && Object.hasOwn(map, key)) return map[key];
  };
  const rule = find(policy?.channel_overrides);
  const prompt = find(policy?.channel_prompts);
  let model = rule?.model ?? p.model;
  if (rule?.provider && model && !model.startsWith(rule.provider + "/")) model = rule.provider + "/" + model;
  return {
    model,
    instructions: [rule?.system_prompt ?? p.persona, prompt].filter(Boolean).join("\n"),
    silence:
      rule?.allow_silence ??
      (policy?.allow_silence || (p.transport.type === "slack" && m.route?.allowSilence === "1")),
  };
}
export const help = [
  "/new · /reset — fresh conversation",
  "/undo · /retry (chat only)",
  "/title [name] · /resume [number or title]",
  "/model [provider:model | default] · /personality [name | none]",
  "/status · /whoami · /usage · /compress · /stop · /help",
].join("\n");

export function session(db: Database, p: Personal, m: Message, raw: string): Session | string {
  const policy = p.messaging!;
  const scope = digest(p.id, p.transport, p.access, p.cwd, p.persona, p.model, conversation(m, p),
    ...(p.sessionStore === "workspace" ? ["workspace"] : []));
  const base = channel(p, m);
  const [cmd = "", ...rest] = raw.trim().split(/\s+/);
  const arg = rest.join(" ");
  const command = cmd.toLowerCase();
  const current = () =>
    db
      .query<History, [string]>("SELECT * FROM conversations WHERE scope=? ORDER BY touched DESC LIMIT 1")
      .get(scope);
  const tick = () =>
    db
      .query<
        { tick: number },
        [string]
      >("SELECT COALESCE(MAX(touched),0)+1 AS tick FROM conversations WHERE scope=?")
      .get(scope)!.tick;
  const fresh = () => {
    db.run(
      "INSERT INTO conversations(scope,n,touched) SELECT ?,COALESCE(MAX(n),-1)+1,? FROM conversations WHERE scope=?",
      [scope, tick(), scope],
    );
    return current()!;
  };
  if (command === "/help" || command === "/commands") return help;
  if (command === "/whoami") return "Authorized on " + p.id + " · " + p.access;
  if (policy.reset_triggers.includes(command) && !arg) {
    return "Started conversation " + (fresh().n + 1) + ".";
  }
  const row = current() ?? fresh();
  const label = (r: History) => String(r.n + 1) + (r.title ? " · " + r.title : "");
  if (command === "/resume") {
    if (!arg) {
      const all = db
        .query<
          History,
          [string]
        >("SELECT n,title FROM conversations WHERE scope=? ORDER BY touched DESC LIMIT 20")
        .all(scope);
      return all.map((r) => (r.n === row.n ? "* " : "") + label(r)).join("\n");
    }
    const target = db
      .query<
        History,
        [string, number, string]
      >("SELECT * FROM conversations WHERE scope=? AND (n=? OR title=?)")
      .get(scope, /^\d{1,9}$/.test(arg) ? Number(arg) - 1 : -1, arg);
    if (!target) return "No matching conversation in this chat.";
    db.run("UPDATE conversations SET touched=? WHERE scope=? AND n=?", [tick(), scope, target.n]);
    return "Resumed " + label(target) + ".";
  }
  if (command === "/title") {
    if (!arg) return label(row);
    if (arg.length > 80 || /^\d+$/.test(arg) || /[<@>\x00-\x1f]/u.test(arg))
      return "Choose a short nonnumeric title without mentions.";
    if (db.query("SELECT 1 FROM conversations WHERE scope=? AND title=? AND n<>?").get(scope, arg, row.n))
      return "Title already in use.";
    db.run("UPDATE conversations SET title=? WHERE scope=? AND n=?", [arg, scope, row.n]);
    return "Title: " + arg;
  }
  const model = row.model && policy.models.includes(row.model) ? row.model : base.model;
  const name =
    row.personality && Object.hasOwn(policy.personalities, row.personality) ? row.personality : undefined;
  if (command === "/model") {
    if (!arg)
      return (
        "Model: " +
        (model ?? "installed default") +
        "\nAvailable: " +
        [...policy.models, "default"].join(", ")
      );
    const next = policy.models.includes(arg) ? arg : arg.replace(/^([\w.-]+):/, "$1/");
    if (arg !== "default" && !policy.models.includes(next)) return "Choose a configured model with /model.";
    db.run("UPDATE conversations SET model=? WHERE scope=? AND n=?", [
      arg === "default" ? null : next,
      scope,
      row.n,
    ]);
    return "Model: " + (arg === "default" ? (base.model ?? "installed default") : next);
  }
  if (command === "/personality") {
    if (!arg)
      return (
        "Personality: " +
        (name ?? "none") +
        "\nAvailable: " +
        [...Object.keys(policy.personalities), "none"].join(", ")
      );
    if (arg !== "none" && !Object.hasOwn(policy.personalities, arg))
      return "Choose a configured personality with /personality.";
    db.run("UPDATE conversations SET personality=? WHERE scope=? AND n=?", [
      arg === "none" ? null : arg,
      scope,
      row.n,
    ]);
    return "Personality: " + arg;
  }
  if (command === "/status")
    return [label(row), model ?? "installed default", p.access, name].filter(Boolean).join(" · ");
  if (command === "/retry" && (p.access !== "chat" || p.gate))
    return "Send the request again. This profile cannot replay actions.";
  const action =
    command === "/undo"
      ? "undo"
      : command === "/retry"
        ? "retry"
        : command === "/usage"
          ? "get_session_stats"
          : command === "/compress"
            ? "compact"
            : undefined;
  if (/^\/[a-z][\w-]*$/i.test(cmd) && !action) return "Unsupported chat command. See /help.";
  const shared = !m.direct && !(m.thread ? policy.thread_sessions_per_user : policy.group_sessions_per_user);
  return {
    ...base,
    model,
    generation: row.n,
    speaker: shared ? digest(scope, m.sender).slice(0, 16) : undefined,
    instructions: name ? base.instructions + "\n" + policy.personalities[name] : base.instructions,
    command: action,
  };
}

export function visible(text: string, allowSilence: boolean) {
  if (!/^(?:NO_REPLY|\[SILENT\])$/i.test(text.trim())) return text;
  return allowSilence ? "" : "The agent chose not to reply. Try asking directly.";
}

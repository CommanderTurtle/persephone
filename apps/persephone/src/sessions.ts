import type { Database } from "bun:sqlite";
import type { Personal } from "./config.ts";
import { conversation } from "./config.ts";
import { commandAccess, controls } from "./commands.ts";
import { digest } from "./launch.ts";
import type { Message } from "./platform.ts";

export type Session = {
  ephemeral?: boolean;
  prompt?: string;
  effort?: string;
  generation: number;
  model: string | undefined;
  instructions?: string;
  silence: boolean;
  speaker: string | undefined;
  command: undefined | "compact" | "get_session_stats" | "insights" | "undo" | "retry" | "btw";
};
type History = { n: number; title: string; model: string | null; personality: string | null };
const actions = new Map<string, Session["command"]>([
  ["/undo", "undo"],
  ["/retry", "retry"],
  ["/usage", "get_session_stats"],
  ["/insights", "insights"],
  ["/compress", "compact"],
]);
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
  const fresh = (title = "") => {
    db.run(
      "INSERT INTO conversations(scope,n,touched,title) SELECT ?,COALESCE(MAX(n),-1)+1,?,? FROM conversations WHERE scope=?",
      [scope, tick(), title, scope],
    );
    return current()!;
  };
  const access = commandAccess(p, m);
  if (!access.allows(raw)) return "This command requires permission in this chat. See /help.";
  if (command === "/help" || command === "/commands" || command === "/whoami") {
    const available = controls
      .filter(([name]) => !["new", "reset"].includes(name))
      .map(([name, description]) => ["/" + name, description] as const);
    for (const reset of policy.reset_triggers) available.push([reset, "Start a fresh conversation"]);
    const shown = available.filter(([key]) => access.allows(key));
    if (command === "/whoami")
      return [p.id, m.direct ? "DM" : m.thread ? "thread" : "group", p.access, access.tier].join(" · ") +
        "\n" + shown.map(([key]) => key).join(" ");
    return shown.map(([key, description]) => key + " — " + description).join("\n");
  }
  const titleError = () => {
    if (arg.length > 80 || /^\d+$/.test(arg) || /[<@>\x00-\x1f]/u.test(arg))
      return "Choose a short nonnumeric title without mentions.";
    if (db.query("SELECT 1 FROM conversations WHERE scope=? AND title=?").get(scope, arg))
      return "Title already in use.";
  };
  if (policy.reset_triggers.includes(command)) {
    const error = arg && titleError();
    return error || "Started conversation " + (fresh(arg).n + 1) + (arg ? " · " + arg : "") + ".";
  }
  const row = current() ?? fresh();
  const label = (r: History) => String(r.n + 1) + (r.title ? " · " + r.title : "");
  if (command === "/resume") {
    const search = arg.match(/^(?:all )?(?:full )?(?:find|search) (.+)$/i)?.[1];
    if (!arg || /^(?:all(?: full)?|full)$/i.test(arg) || search) {
      const all = db.query<History, [string, string, string, number]>(
        "SELECT n,title FROM conversations WHERE scope=? AND (instr(lower(title),lower(?)) OR CAST(n+1 AS TEXT)=?) ORDER BY touched DESC LIMIT ?",
      ).all(scope, search ?? "", search ?? "", arg ? 100 : 20);
      if (!all.length) return "No matching conversation in this chat.";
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
    const error = arg === row.title ? undefined : titleError();
    if (error) return error;
    db.run("UPDATE conversations SET title=? WHERE scope=? AND n=?", [arg, scope, row.n]);
    return "Title: " + arg;
  }
  const model = row.model && policy.models.includes(row.model) ? row.model : base.model;
  const effort = db.query<{level: string}, [string, number]>(
    "SELECT level FROM efforts WHERE scope=? AND n=?",
  ).get(scope, row.n)?.level;
  if (command === "/reasoning") {
    if (!arg) return "Reasoning: " + (effort ?? "inherit");
    const key = arg.toLowerCase();
    const level = key === "reset" ? "inherit" : key === "none" ? "off" : key === "ultra" ? "max" : key;
    if (!["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max", "auto", "persistent"].includes(level))
      return "Choose none, minimal, low, medium, high, xhigh, max, auto, persistent or reset. Private reasoning stays hidden.";
    db.run("INSERT OR REPLACE INTO efforts VALUES (?,?,?)", [scope, row.n, level]);
    return "Reasoning: " + level;
  }
  const name =
    row.personality && Object.hasOwn(policy.personalities, row.personality) ? row.personality : undefined;
  const onceKey = [scope, row.n, digest(m.sender)] as const;
  if (command === "/model") {
    if (!arg)
      return (
        "Model: " +
        (model ?? "installed default") +
        "\nAvailable: " +
        [...policy.models, "default"].join(", ")
      );
    const once = rest.includes("--once");
    const value = rest.filter((part) => part !== "--once").join(" ");
    const reset = value === "default" || value === "reset";
    const next = policy.models.includes(value) ? value : value.replace(/^([\w.-]+):/, "$1/");
    if (!reset && !policy.models.includes(next)) return "Choose a configured model with /model.";
    if (once) {
      if (reset || !model) return "Choose a base model and then /model <name> --once.";
      db.run("INSERT OR REPLACE INTO next_model VALUES (?,?,?,?)", [...onceKey, next]);
      return "Next prompt only: " + next;
    }
    db.run("DELETE FROM next_model WHERE scope=? AND n=? AND sender=?", [...onceKey]);
    db.run("UPDATE conversations SET model=? WHERE scope=? AND n=?", [
      reset ? null : next,
      scope,
      row.n,
    ]);
    return "Model: " + (reset ? (base.model ?? "installed default") : next);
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
  if (command === "/insights" && arg) return "Use /insights without a date range for this OMP session.";
  if (command === "/usage" && arg) return "Use /usage for session totals. Account resets are unavailable.";
  const action = actions.get(command);
  const ephemeral = command === "/bg";
  const wrapped = ephemeral || command === "/btw" || command === "/queue" || command === "/steer";
  if (wrapped && !arg) return "Usage: " + command + " <message>";
  if (/^\/[a-z][\w-]*$/i.test(cmd) && !action && !wrapped) return "Unsupported chat command. See /help.";
  const once = !action && db.query<{ model: string }, [string, number, string]>(
    "DELETE FROM next_model WHERE scope=? AND n=? AND sender=? RETURNING model",
  ).get(...onceKey)?.model;
  const shared = !m.direct && !(m.thread ? policy.thread_sessions_per_user : policy.group_sessions_per_user);
  return {
    ...base,
    model: once && policy.models.includes(once) ? once : model,
    ...(effort ? { effort } : {}),
    ...(wrapped ? { prompt: raw.trimStart().slice(cmd.length).trim(), ephemeral } : {}),
    generation: row.n,
    speaker: shared ? digest(scope, m.sender).slice(0, 16) : undefined,
    instructions: name ? base.instructions + "\n" + policy.personalities[name] : base.instructions,
    command: command === "/btw" ? "btw" : action,
  };
}

export function visible(text: string, allowSilence: boolean) {
  const marker = text.replace(/\p{Cf}/gu, "").trim().replace(/^\[\s*(.*?)\s*\]$/u, "$1");
  if (!/^(?:NO[_ ]REPLY|SILENT|静默|沉默|审核)$/iu.test(marker)) return text;
  return allowSilence ? "" : "The agent chose not to reply. Try asking directly.";
}

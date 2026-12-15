import { record } from "./platforms/private.ts";

export const prefix = "Incoming chat (JSON): ";

// OMP lists entries on all branches. Only reuse a gateway prompt on the active path.
export function latest(data: unknown, speaker?: string) {
  const { entries, leafId } = record(data);
  if (!Array.isArray(entries) || typeof leafId !== "string") return;
  const map = new Map<string, Record<string, unknown>>();
  for (const item of entries) {
    const row = record(item);
    if (typeof row.id !== "string" || map.has(row.id)) return;
    map.set(row.id, row);
  }
  let id: unknown = leafId;
  while (typeof id === "string") {
    const row = map.get(id);
    if (!row) return;
    map.delete(id);
    const message = record(row.message);
    if (row.type === "message" && message.role === "user") {
      const content = message.content;
      const text =
        Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
          ? content[0].text
          : content;
      if (typeof text !== "string" || !text.startsWith(prefix)) return;
      try {
        const saved = record(JSON.parse(text.slice(prefix.length)));
        if (
          saved.question === 1 &&
          typeof saved.text === "string" &&
          saved.text.length <= 24000 &&
          saved.speaker === speaker
        )
          return { id, text: saved.text };
      } catch {
        return;
      }
      return;
    }
    id = row.parentId;
  }
}

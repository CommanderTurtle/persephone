import { createInterface } from "node:readline";
const send = (o: object) => console.log(JSON.stringify(o));
const mode = process.argv[2];
if (mode === "stall") await Bun.sleep(1000000);
if (process.env.PERSEPHONE_TEST_SECRET) process.exit(3);
send({
  type: "ready",
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
});
let tools: string[] = [];
for await (const line of createInterface({ input: process.stdin })) {
  const { type, id, tools: defs, result, message } = JSON.parse(line);
  const ok = (data?: unknown) => send({ id, type: "response", success: true, command: type, data });
  if (type === "get_entries") {
    const user = (id: string) => ({
      id,
      parentId: null,
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: 'Incoming chat (JSON): {"question":1,"text":"' + id + '"}' }],
      },
    });
    ok({
      leafId: "answer",
      entries: [
        user("active"),
        { id: "answer", parentId: "active", type: "message", message: { role: "assistant" } },
        user("other"),
      ],
    });
  } else if (type === "navigate_tree" || type === "set_label") {
    if (JSON.parse(line).entryId !== "active") process.exit(5);
    ok({ cancelled: false });
  } else if (type === "set_host_tools") {
    tools = defs.map((d: { name: string }) => d.name);
    ok({ toolNames: tools });
  } else if (type === "prompt") {
    if (!message.startsWith("Incoming chat (JSON): ") || message.includes("@")) process.exit(1);
    ok();
    if (mode === "retry") {
      if (!message.includes('"text":"active"')) process.exit(6);
      send({ type: "prompt_result", id, status: "completed", agentInvoked: true, sessionSettled: true });
      continue;
    }
    if (mode === "dropped") process.exit(0);
    send({ type: "host_tool_call", id: "sample", toolName: tools[0], arguments: { path: "" } });
  } else if (type === "host_tool_result") {
    if (!result.content[0].text.includes("docs/")) process.exit(2);
    send({
      type: "prompt_result",
      id: "prompt",
      status: mode === "fail" ? "error" : "completed",
      agentInvoked: true,
      sessionSettled: false,
    });
    send({ type: "session_settled" });
  } else if (type === "get_last_assistant_text") ok({ text: "Only the final response" });
  else if (type === "get_session_stats")
    ok({ sessionId: "never-send", sessionFile: "private", totalMessages: 8, tokens: { total: 125 } });
  else if (type === "compact") ok({ summary: "private" });
  else ok();
}

import { createSession, appendMessage } from "./core/session/index.js";
import { createAgent } from "./agent/index.js";
import { ToolRegistry, echoTool } from "./tools/index.js";
import { runAgentLoop } from "./agent-loop/index.js";
import type { LlmService } from "./llm/index.js";

/**
 * 离线脚本 LLM：按会话里是否已有工具结果返回固定回复。
 * 用于无网络环境下演示 session → agent-loop → tools 的完整链路。
 */
class OfflineLlm implements LlmService {
  readonly name = "offline-script";

  async complete(input: {
    messages: { role: string; content: string }[];
  }): Promise<{ text: string }> {
    const lastTool = [...input.messages].reverse().find((m) => m.role === "tool");
    if (!lastTool) {
      return { text: 'TOOL: {"name":"echo","args":{"text":"来自工具的结果"}}' };
    }
    return { text: `任务完成，工具返回：${lastTool.content}` };
  }
}

async function main(): Promise<void> {
  const session = createSession({ id: "demo-session" });
  appendMessage(session, { role: "user", content: "回显一段文本" });

  const agent = createAgent({
    id: "demo-agent",
    maxSteps: 4,
    tools: new ToolRegistry().register(echoTool),
  });

  const result = await runAgentLoop({ agent, session, llm: new OfflineLlm() }, (event) => {
    console.log("[event]", JSON.stringify(event));
  });

  console.log("[result]", `steps=${result.steps} stopped=${result.stopped}`);
  console.log("[reply]", result.reply);
  console.log("[session]", `messages=${session.messages.length} toolHistory=${session.toolHistory.length}`);
}

main().catch((error: unknown) => {
  console.error("[demo] failed:", error);
  process.exit(1);
});

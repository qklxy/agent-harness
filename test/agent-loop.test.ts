import { createSession, appendMessage } from "../src/core/session/index.js";
import { createAgent } from "../src/agent/index.js";
import { runAgentLoop, parseToolCall } from "../src/agent-loop/index.js";
import type { LlmService } from "../src/llm/index.js";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

/** 按脚本顺序返回固定回复的假 LLM，用于隔离网络 */
class ScriptedLlm implements LlmService {
  readonly name = "scripted";
  private cursor = 0;
  private readonly replies: string[];

  constructor(replies: string[]) {
    this.replies = replies;
  }

  async complete(): Promise<{ text: string }> {
    const text = this.replies[Math.min(this.cursor, this.replies.length - 1)] ?? "";
    this.cursor += 1;
    return { text };
  }
}

async function main(): Promise<void> {
  // 1. 工具指令解析
  const parsed = parseToolCall('TOOL: {"name":"echo","args":{"text":"hi"}}');
  assert(parsed?.name === "echo" && parsed.args.text === "hi", "parse: 正常指令");
  assert(parseToolCall("这里没有工具指令") === null, "parse: 无指令返回 null");
  assert(parseToolCall("TOOL: 不是 json") === null, "parse: 非法 json 返回 null");
  assert(parseToolCall('TOOL: {"args":{}}') === null, "parse: 缺 name 返回 null");
  assert(parseToolCall('TOOL: {"name":"echo"}')?.args !== undefined, "parse: 缺 args 补空对象");

  // 2. 单轮直接收敛
  const session1 = createSession({ id: "loop-1" });
  appendMessage(session1, { role: "user", content: "你好" });
  const agent = createAgent({ id: "agent-test", maxSteps: 4 });
  const events: string[] = [];
  const r1 = await runAgentLoop(
    { agent, session: session1, llm: new ScriptedLlm(["你好，需要我做什么？"]) },
    (e) => events.push(e.type),
  );
  assert(r1.stopped === "done" && r1.steps === 1, "单轮：一轮即收敛");
  assert(events.includes("llm-replied") && events.includes("stopped"), "单轮：事件完整");

  // 3. 调用工具后继续第二轮
  const session2 = createSession({ id: "loop-2" });
  appendMessage(session2, { role: "user", content: "回显 hi" });
  const r2 = await runAgentLoop({
    agent,
    session: session2,
    llm: new ScriptedLlm(['TOOL: {"name":"echo","args":{"text":"hi"}}', "已回显 hi"]),
  });
  assert(r2.steps === 2 && r2.stopped === "done", "工具轮：两步收敛");
  assert(session2.toolHistory.length === 1, "工具轮：历史已记录");
  assert(
    session2.messages.some((m) => m.role === "tool" && m.content === "hi"),
    "工具轮：结果已回灌",
  );

  // 4. 未知工具不中断循环
  const session3 = createSession({ id: "loop-3" });
  appendMessage(session3, { role: "user", content: "调用不存在的工具" });
  const r3 = await runAgentLoop({
    agent,
    session: session3,
    llm: new ScriptedLlm(['TOOL: {"name":"missing","args":{}}', "抱歉，工具不可用"]),
  });
  assert(r3.steps === 2 && r3.stopped === "done", "未知工具：不中断");
  assert(
    session3.messages.some((m) => m.content.startsWith("unknown tool")),
    "未知工具：错误已回灌",
  );

  // 5. 步数上限保护
  const session4 = createSession({ id: "loop-4" });
  appendMessage(session4, { role: "user", content: "无限循环" });
  const r4 = await runAgentLoop({
    agent: createAgent({ maxSteps: 2 }),
    session: session4,
    llm: new ScriptedLlm(['TOOL: {"name":"echo","args":{"text":"again"}}']),
  });
  assert(r4.stopped === "max-steps" && r4.steps === 2, "上限：按 maxSteps 停止");

  console.log(
    "agent-loop tests passed:",
    `steps=${r1.steps}/${r2.steps}/${r3.steps}/${r4.steps}`,
    `stop=${r4.stopped}`,
  );
}

main().catch((error: unknown) => {
  console.error("agent-loop tests failed:", error);
  process.exit(1);
});

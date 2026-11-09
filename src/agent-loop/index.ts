import type { Session } from "../core/session/types.js";
import { appendMessage, recordToolCall } from "../core/session/index.js";
import type { LlmService } from "../llm/index.js";
import type { AgentSpec } from "../agent/index.js";

/** agent-loop：驱动「模型回复 → 工具执行 → 回灌 → 再回复」直到收敛 */
export const AGENT_LOOP_VERSION = "0.2.0";

export type AgentLoopEvent =
  | { type: "llm-replied"; step: number; text: string }
  | { type: "tool-invoked"; step: number; name: string; ok: boolean }
  | { type: "stopped"; step: number; reason: AgentLoopStopReason };

export type AgentLoopStopReason = "done" | "max-steps";

export interface AgentLoopResult {
  steps: number;
  reply: string;
  stopped: AgentLoopStopReason;
}

/** 解析模型回复中的工具指令：单独一行 TOOL: {"name":"echo","args":{}} */
export function parseToolCall(
  text: string,
): { name: string; args: Record<string, unknown> } | null {
  const line = text.split("\n").find((l) => l.trim().startsWith("TOOL:"));
  if (!line) return null;
  const raw = line.slice(line.indexOf("TOOL:") + "TOOL:".length).trim();
  try {
    const parsed = JSON.parse(raw) as { name?: unknown; args?: unknown };
    if (typeof parsed.name !== "string" || parsed.name.length === 0) return null;
    const args =
      parsed.args && typeof parsed.args === "object"
        ? (parsed.args as Record<string, unknown>)
        : {};
    return { name: parsed.name, args };
  } catch {
    return null;
  }
}

/**
 * 主循环。
 * 每轮：把会话消息交给 LLM → 落盘回复 → 解析工具指令 → 执行并回灌。
 * 解析不到工具指令即视为收敛；步数用尽以 max-steps 结束（不抛错，交调用方决策）。
 */
export async function runAgentLoop(
  input: { agent: AgentSpec; session: Session; llm: LlmService },
  onEvent?: (event: AgentLoopEvent) => void,
): Promise<AgentLoopResult> {
  const { agent, session, llm } = input;
  let reply = "";
  let step = 0;

  while (step < agent.maxSteps) {
    step += 1;
    const response = await llm.complete({
      system: agent.system,
      messages: session.messages.map((m) => ({ role: m.role, content: m.content })),
    });
    reply = response.text;
    appendMessage(session, { role: "assistant", content: reply });
    onEvent?.({ type: "llm-replied", step, text: reply });

    const call = parseToolCall(reply);
    if (call === null) {
      onEvent?.({ type: "stopped", step, reason: "done" });
      return { steps: step, reply, stopped: "done" };
    }

    const result = await agent.tools.invoke(call.name, call.args);
    recordToolCall(session, { id: `call-${step}`, name: call.name, args: call.args });
    appendMessage(session, { role: "tool", content: result.output });
    onEvent?.({ type: "tool-invoked", step, name: call.name, ok: result.ok });
  }

  onEvent?.({ type: "stopped", step, reason: "max-steps" });
  return { steps: step, reply, stopped: "max-steps" };
}

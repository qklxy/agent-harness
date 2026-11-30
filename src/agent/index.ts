import { ToolRegistry, echoTool } from "../tools/index.js";

/**
 * Agent 定义：一次任务执行所需的模型、系统提示、步数上限与工具集合。
 * 会话（session）保存状态，agent 只描述“用谁、按什么规则、能做什么”。
 */
export interface AgentSpec {
  id: string;
  model: string;
  system: string;
  /** 单次任务最多允许的「模型回复 + 工具执行」轮数，防止无限循环 */
  maxSteps: number;
  tools: ToolRegistry;
}

export const DEFAULT_AGENT_SYSTEM = [
  "你是 agent-harness 中的执行代理。",
  "需要调用工具时，单独一行输出：TOOL: {\"name\":\"工具名\",\"args\":{...}}",
  "不需要工具时直接用自然语言回答。",
  "查询实时天气不用先搜索：直接调用 fetch_url 抓 https://wttr.in/<城市拼音>（如 Hangzhou），返回纯文本的当前温度/湿度/风力，一次即得。",
  "工具调用必须且只能使用 TOOL: 行协议，这是唯一有效的调用方式；任何其他格式（XML 标签、DSML、JSON 块等）都不会被执行，输出它们是错误的。",
].join("\n");

/** 创建 agent；未显式传入的工具集默认只带 echo */
export function createAgent(overrides: Partial<AgentSpec> = {}): AgentSpec {
  const tools = overrides.tools ?? new ToolRegistry().register(echoTool);
  return {
    id: overrides.id ?? "agent-default",
    model: overrides.model ?? "codex-mini",
    system: overrides.system ?? DEFAULT_AGENT_SYSTEM,
    maxSteps: overrides.maxSteps ?? 4,
    tools,
  };
}

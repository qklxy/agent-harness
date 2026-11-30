/** TUI 装配：从环境变量读模型配置，装好 preset 插件，交给 TuiApp 跑 */
import { createDefaultPluginManager } from "../core/preset/index.js";
import { CodexClient } from "../llm/codex-client.js";
import { TuiApp } from "./app.js";
import { ToolMessageAdapter } from "./llm-adapter.js";

export interface StartTuiOptions {
  presetId?: string;
  model?: string;
  baseUrl?: string;
  initialPrompt?: string;
}

export function startTui(options: StartTuiOptions = {}): TuiApp {
  if (!process.stdin.isTTY) {
    throw new Error("TUI 需要交互式终端（TTY）");
  }

  const apiKey = process.env.DEEPSEEK_API_KEY ?? process.env.ANTHROPIC_AUTH_TOKEN;
  if (!apiKey) {
    throw new Error("缺少 DEEPSEEK_API_KEY（或 ANTHROPIC_AUTH_TOKEN）");
  }

  const baseUrl = options.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
  const model = options.model ?? process.env.DEEPSEEK_MODEL ?? "deepseek-chat";

  const client = new CodexClient({
    baseUrl,
    apiKey,
    model,
    timeoutMs: 90_000,
    maxRetries: 1,
  });

  const app = new TuiApp({
    manager: createDefaultPluginManager(),
    llm: new ToolMessageAdapter(client),
    presetId: options.presetId ?? process.env.AGENT_PRESET ?? "research",
    modelLabel: `${model} @ ${baseUrl.replace(/^https?:\/\//, "")}`,
    initialPrompt: options.initialPrompt ?? process.env.AGENT_ASK,
  });

  app.start();
  return app;
}

export { TuiApp } from "./app.js";
export { ToolMessageAdapter } from "./llm-adapter.js";

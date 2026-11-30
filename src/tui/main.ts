#!/usr/bin/env node
/**
 * TUI 入口：
 *   npm run tui
 *   npm run tui -- --preset research --model deepseek-chat
 *
 * 环境变量：DEEPSEEK_API_KEY（或 ANTHROPIC_AUTH_TOKEN）、DEEPSEEK_MODEL、DEEPSEEK_BASE_URL、AGENT_PRESET
 */
import { startTui } from "./index.js";

function argOf(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

try {
  startTui({
    presetId: argOf("--preset"),
    model: argOf("--model"),
    baseUrl: argOf("--base-url"),
    initialPrompt: argOf("--ask"),
  });
} catch (error) {
  console.error("[tui] 启动失败：", error instanceof Error ? error.message : error);
  process.exit(1);
}

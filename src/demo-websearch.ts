/**
 * headless 冒烟：不启动 TUI，直接把「preset → agent → 模型 → websearch → 回复」跑一遍。
 * 用于在终端里确认协议与工具链是否接通（TUI 只是同一套东西的可视化外壳）。
 *
 *   DEEPSEEK_API_KEY=... npx tsx src/demo-websearch.ts "你的问题"
 */
import { CodexClient } from "./llm/codex-client.js";
import { ToolMessageAdapter } from "./tui/llm-adapter.js";
import { createDefaultPluginManager } from "./core/preset/index.js";
import { findPreset } from "./core/preset/presets.js";
import { appendMessage, createSession } from "./core/session/index.js";
import { runAgentLoop } from "./agent-loop/index.js";

async function main(): Promise<void> {
  const question = process.argv[2] ?? "搜索 DeepSeek 最新发布的模型，给出一句话结论和来源链接";
  const presetId = process.argv[3] ?? "research";

  const apiKey = process.env.DEEPSEEK_API_KEY ?? process.env.ANTHROPIC_AUTH_TOKEN;
  if (!apiKey) throw new Error("缺少 DEEPSEEK_API_KEY / ANTHROPIC_AUTH_TOKEN");

  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";
  const baseUrl = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";

  const llm = new ToolMessageAdapter(
    new CodexClient({ baseUrl, apiKey, model, timeoutMs: 90_000, maxRetries: 1 }),
  );
  const preset = findPreset(presetId);
  const manager = createDefaultPluginManager();
  const agent = manager.createAgent(preset);
  const session = createSession({ id: "smoke" });

  console.log(`[preset] ${preset.id}  插件=${manager.resolve(preset).map((p) => p.id).join(" → ")}`);
  console.log(`[tools ] ${agent.tools.list().map((t) => t.name).join(" / ")}`);
  console.log(`[model ] ${model} @ ${baseUrl}`);
  console.log(`[ask   ] ${question}\n`);

  appendMessage(session, { role: "user", content: question });

  const startedAt = Date.now();
  const result = await runAgentLoop({ agent, session, llm }, (event) => {
    if (event.type === "llm-replied") {
      const head = event.text.trim().split("\n")[0] ?? "";
      console.log(`  · 第 ${event.step} 轮模型回复：${head.slice(0, 100)}`);
    } else if (event.type === "tool-invoked") {
      console.log(`  ⚙ 调用 ${event.name} → ${event.ok ? "ok" : "failed"}`);
    } else {
      console.log(`  ■ 收敛：${event.reason}（第 ${event.step} 轮）`);
    }
  });

  console.log("\n--- 最终回复 ---");
  console.log(result.reply.trim());
  console.log(`\n[stat] steps=${result.steps} stopped=${result.stopped} 耗时=${Date.now() - startedAt}ms`);
  console.log(`[stat] session.messages=${session.messages.length} toolHistory=${session.toolHistory.length}`);
}

main().catch((error: unknown) => {
  console.error("[smoke] failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * 命令行入口：把 harness 的能力暴露成可执行命令，方便脱离 TUI 验证。
 *   agent-harness tools                 列出已注册工具
 *   agent-harness search <query>        直接调 websearch（多后端自动降级）
 *   agent-harness presets               列出 preset 及其插件展开结果
 *   agent-harness crawl <url>           抓页面并抽前 10 条链接
 *   agent-harness tui [--preset id]     进入全屏 TUI
 *   agent-harness --version
 */
import { createDefaultRegistry } from "./tools/index.js";
import { PRESETS, findPreset } from "./core/preset/presets.js";
import { createDefaultPluginManager } from "./core/preset/index.js";

const VERSION = "0.5.0";

function usage(): string {
  return [
    `agent-harness v${VERSION} — 最小 agent harness（session / llm / tools / preset / tui）`,
    "",
    "用法：",
    "  agent-harness tools                列出已注册工具",
    "  agent-harness search <query>       联网搜索（tavily → bing → duckduckgo 自动降级）",
    "  agent-harness presets              列出 preset 与插件展开顺序",
    "  agent-harness crawl <url>          抓取页面并抽取链接（fetch_url → extract_links）",
    "  agent-harness chat [问题] [--preset id]  命令行多轮聊天（答辩演示入口）",
    "  agent-harness tui [--preset id]    启动全屏 TUI",
    "  agent-harness --version            查看版本",
  ].join("\n");
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const registry = createDefaultRegistry();

  if (!command || command === "help" || command === "-h" || command === "--help") {
    console.log(usage());
    return;
  }

  if (command === "version" || command === "-v" || command === "--version") {
    console.log(VERSION);
    return;
  }

  if (command === "tools") {
    const tools = registry.list();
    console.log(`已注册 ${tools.length} 个工具：`);
    for (const tool of tools) {
      console.log(`  ${tool.name.padEnd(14, " ")} ${tool.description}`);
    }
    return;
  }

  if (command === "presets") {
    const manager = createDefaultPluginManager();
    for (const preset of PRESETS) {
      const activation = manager.activate(preset);
      console.log(`${preset.id.padEnd(10, " ")} ${preset.title}`);
      console.log(`           插件: ${activation.order.join(" → ")}`);
      console.log(`           工具: ${activation.toolNames.join(" / ")}`);
      console.log(`           步数上限: ${preset.maxSteps ?? 4}`);
    }
    return;
  }

  if (command === "search") {
    const query = rest.join(" ").trim();
    if (!query) {
      console.error("缺少查询词。用法：agent-harness search <query>");
      process.exitCode = 1;
      return;
    }
    const started = Date.now();
    const result = await registry.invoke("websearch", { query, limit: 5 });
    console.log(result.output);
    console.log(`\n(${result.ok ? "ok" : "failed"}, ${Date.now() - started}ms)`);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (command === "crawl") {
    const url = rest[0];
    if (!url) {
      console.error("缺少 url。用法：agent-harness crawl <url>");
      process.exitCode = 1;
      return;
    }

    const page = await registry.invoke("fetch_url", { url, format: "html", maxChars: 200_000 });
    if (!page.ok) {
      console.error(`抓取失败：${page.output}`);
      process.exitCode = 1;
      return;
    }
    console.log(page.output.split("\n").slice(0, 3).join("\n"));

    const links = await registry.invoke("extract_links", { html: page.output, baseUrl: url, limit: 10 });
    console.log("\n前 10 条链接：");
    console.log(links.output);
    return;
  }

  if (command === "chat") {
    const presetArg = rest.indexOf("--preset");
    const presetId = presetArg >= 0 ? rest[presetArg + 1] : undefined;
    const keepFrom = presetArg >= 0 ? 2 : 0;
    const question = rest.slice(keepFrom).join(" ").trim() || undefined;
    if (presetId) findPreset(presetId);
    const { runChat } = await import("./chat.js");
    await runChat({ presetId, initialQuestion: question });
    return;
  }

  if (command === "tui") {
    const presetArg = rest.indexOf("--preset");
    const presetId = presetArg >= 0 ? rest[presetArg + 1] : undefined;
    if (presetId) findPreset(presetId);
    const askArg = rest.indexOf("--ask");
    const initialPrompt = askArg >= 0 ? rest[askArg + 1] : undefined;
    const { startTui } = await import("./tui/index.js");
    startTui({ presetId, initialPrompt });
    return;
  }

  console.error(`未知命令：${command}\n`);
  console.error(usage());
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error("[cli] failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});

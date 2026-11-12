#!/usr/bin/env node
/**
 * 命令行入口：把 harness 的工具层暴露成可执行命令，方便脱离测试脚本验证。
 *   agent-harness tools            列出已注册工具
 *   agent-harness crawl <url>      抓一个页面并抽前 10 条链接
 *   agent-harness --version
 */
import { createDefaultRegistry } from "./tools/index.js";

const VERSION = "0.4.0";

function usage(): string {
  return [
    `agent-harness v${VERSION} — 最小 agent harness（session / llm / tools / agent / agent-loop）`,
    "",
    "用法：",
    "  agent-harness tools              列出已注册的工具",
    "  agent-harness crawl <url>        抓取页面并抽取页面链接（fetch_url → extract_links）",
    "  agent-harness --version          查看版本",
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

  console.error(`未知命令：${command}\n`);
  console.error(usage());
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error("[cli] failed:", error);
  process.exit(1);
});

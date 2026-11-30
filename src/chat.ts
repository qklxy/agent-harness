#!/usr/bin/env node
/**
 * 命令行聊天（普通滚动终端，非全屏 TUI）——演示 / 答辩入口。
 *
 *   agent-harness chat                    交互式多轮聊天
 *   agent-harness chat "初始问题"          启动后立即回答一个问题，再进入交互
 *   agent-harness chat --preset research   指定 preset（默认 research）
 *
 * 会话跨问题保持（多轮记忆）；/preset /tools /reset /help 为内置命令；
 * exit / quit / Ctrl+D 退出。stdin 非 TTY（管道）时同样可用，方便脚本化演示。
 */
import * as readline from "node:readline";
import { appendMessage, createSession } from "./core/session/index.js";
import type { Session } from "./core/session/types.js";
import { createDefaultPluginManager } from "./core/preset/index.js";
import type { PluginManager } from "./core/preset/plugin-manager.js";
import { PRESETS, findPreset } from "./core/preset/presets.js";
import { CodexClient } from "./llm/codex-client.js";
import { runAgentLoop } from "./agent-loop/index.js";
import type { AgentSpec } from "./agent/index.js";
import { ToolMessageAdapter } from "./tui/llm-adapter.js";

/** ANSI 颜色（终端不支持时退化为无色） */
const C = {
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  bold: "\x1b[1m",
  reset: "\x1b[0m",
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 逐段打印，模拟流式输出（比逐字符快：每次 3 字符 / 8ms） */
async function typeOut(text: string): Promise<void> {
  for (let i = 0; i < text.length; i += 3) {
    process.stdout.write(text.slice(i, i + 3));
    await sleep(8);
  }
  process.stdout.write("\n");
}

export interface ChatOptions {
  presetId?: string;
  model?: string;
  baseUrl?: string;
  /** 启动后立即提交的问题（来自命令行参数） */
  initialQuestion?: string;
}

export async function runChat(options: ChatOptions = {}): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY ?? process.env.ANTHROPIC_AUTH_TOKEN;
  if (!apiKey) {
    console.error(`${C.red}缺少 DEEPSEEK_API_KEY（或 ANTHROPIC_AUTH_TOKEN）${C.reset}`);
    process.exitCode = 1;
    return;
  }

  const baseUrl = options.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
  const model = options.model ?? process.env.DEEPSEEK_MODEL ?? "deepseek-chat";
  const client = new CodexClient({ baseUrl, apiKey, model, timeoutMs: 90_000, maxRetries: 1 });
  const llm = new ToolMessageAdapter(client);
  const manager: PluginManager = createDefaultPluginManager();

  let presetId = options.presetId ?? process.env.AGENT_PRESET ?? "research";
  let agent: AgentSpec = manager.createAgent(findPreset(presetId));
  let session: Session = createSession({ id: `chat-${Date.now().toString(36)}` });

  const label = `${model} @ ${baseUrl.replace(/^https?:\/\//, "")}`;
  console.log(`${C.bold}${C.cyan}agent-harness chat${C.reset} ${C.dim}· preset ${presetId} · ${label}${C.reset}`);
  const tools = agent.tools.list().map((t) => t.name);
  console.log(`${C.dim}工具: ${tools.join(" / ") || "(无)"}${C.reset}`);
  console.log(`${C.dim}输入问题回车发送；/preset <id> 换预设；/tools 看工具；/reset 清空会话；exit 退出${C.reset}`);
  console.log();

  /** 处理一轮提问：跑 agent-loop，实时打印工具调用，最终回答逐段输出 */
  const ask = async (question: string): Promise<void> => {
    appendMessage(session, { role: "user", content: question });
    const result = await runAgentLoop(
      { agent, session, llm },
      (event) => {
        if (event.type === "tool-invoked") {
          const mark = event.ok ? "✓" : "✗";
          console.log(`  ${C.yellow}⚙ ${event.name} ${mark}${C.reset}`);
        } else if (event.type === "stopped" && event.reason === "max-steps") {
          console.log(`  ${C.red}(达到步数上限，强制收敛)${C.reset}`);
        }
      },
    );
    await typeOut(`${C.green}${result.reply}${C.reset}`);
    console.log();
  };

  const applyPreset = (next: string): boolean => {
    try {
      const preset = findPreset(next);
      agent = manager.createAgent(preset);
      presetId = preset.id;
      const names = agent.tools.list().map((t) => t.name);
      console.log(`${C.dim}已切换 preset → ${preset.id}（${names.join(" / ")}）${C.reset}`);
      return true;
    } catch {
      console.log(`${C.red}未知 preset: ${next}${C.reset}（可用: ${PRESETS.map((p) => p.id).join(", ")}）`);
      return false;
    }
  };

  const handleLine = async (line: string): Promise<boolean> => {
    const text = line.trim();
    if (text.length === 0) return true;

    if (text === "exit" || text === "quit") return false;
    if (text === "/help") {
      console.log(`${C.dim}/preset <id> 换预设 · /tools 列工具 · /reset 清空会话 · exit 退出${C.reset}`);
      return true;
    }
    if (text === "/tools") {
      for (const tool of agent.tools.list()) {
        console.log(`  ${C.dim}${tool.name.padEnd(14, " ")}${tool.description}${C.reset}`);
      }
      return true;
    }
    if (text === "/reset") {
      session = createSession({ id: `chat-${Date.now().toString(36)}` });
      console.log(`${C.dim}会话已清空${C.reset}`);
      return true;
    }
    if (text.startsWith("/preset")) {
      const id = text.slice("/preset".length).trim();
      if (id.length === 0) {
        console.log(`${C.dim}用法: /preset <id>，当前 ${presetId}${C.reset}`);
      } else {
        applyPreset(id);
      }
      return true;
    }

    try {
      await ask(text);
    } catch (error) {
      console.error(`${C.red}出错了: ${(error as Error).message}${C.reset}`);
    }
    return true;
  };

  // 启动参数里的初始问题（可以是多个词拼成的句子）
  if (options.initialQuestion) {
    await handleLine(options.initialQuestion);
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${C.cyan}你 › ${C.reset}`,
  });
  rl.prompt();

  let busy = false;
  let pendingExit = false;

  rl.on("line", (line) => {
    busy = true;
    void handleLine(line)
      .then((keepGoing) => {
        busy = false;
        if (!keepGoing || pendingExit) {
          rl.close();
          return;
        }
        rl.prompt();
      })
      .catch(() => {
        busy = false;
      });
  });
  rl.on("close", () => {
    if (busy) {
      // 输入流已结束但回答还在生成：等本轮完成再退出
      pendingExit = true;
      return;
    }
    console.log(`${C.dim}再见${C.reset}`);
    process.exit(0);
  });
}

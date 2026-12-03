#!/usr/bin/env node
/**
 * 命令行聊天（普通滚动终端，非全屏 TUI）——演示 / 答辩入口。
 *
 *   agent-harness chat                    交互式多轮聊天
 *   agent-harness chat "初始问题"          启动后立即回答一个问题，再进入交互
 *   agent-harness chat --preset research   指定 preset（默认 research）
 *
 * 会话跨问题保持（多轮记忆）；/preset /tools /model /history /logo /reset /help 为内置命令；
 * exit / quit / Ctrl+D 退出。stdin 非 TTY（管道）时同样可用，方便脚本化演示。
 */
import * as readline from "node:readline";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

/** 头像字符画（assets/*.ans，由 chafa 生成的真彩色方块画）的可选路径 */
function resolveAsset(name: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "..", "assets", name), join(process.cwd(), "assets", name)];
  return candidates.find((p) => existsSync(p)) ?? null;
}

/** 读取字符画并抹掉 chafa 写的光标隐藏序列，结尾补 reset，避免污染后续输出的配色 */
function readArt(path: string): string {
  return readFileSync(path, "utf8").replace(/\x1b\[\?25[lh]/g, "");
}

/** 去掉 ANSI 转义序列，用于计算字符画行的真实显示宽度 */
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;

/** 单行可见宽度（中文按 2 列） */
function visibleWidth(s: string): number {
  return displayWidth(s.replace(ANSI_RE, ""));
}

/**
 * 启动横幅：头像字符画与信息卡左右并排（头像在左、名片垂直居中）。
 * 并排后头像可以占满终端高度（20 行 ≈ 40px），比上下堆叠清晰一倍。
 */
function printHero(cardLines: string[]): void {
  const path = resolveAsset("friday_banner.ans");
  if (!path) {
    for (const line of cardLines) console.log(line);
    return;
  }
  const art = readArt(path).split("\n").filter((l) => l.trim().length > 0);
  const artW = Math.max(...art.map((l) => visibleWidth(l)));
  const gap = "  ";
  const offset = Math.max(0, Math.floor((art.length - cardLines.length) / 2));
  const rows = Math.max(art.length, cardLines.length + offset);
  for (let i = 0; i < rows; i++) {
    const artLine = art[i];
    let left = "";
    if (artLine) {
      left = `${C.reset}${artLine}${C.reset}${" ".repeat(Math.max(0, artW - visibleWidth(artLine)))}${gap}`;
    } else {
      left = " ".repeat(artW + gap.length);
    }
    const cardLine = cardLines[i - offset];
    if (cardLine === undefined) process.stdout.write(`${left}\n`);
    else process.stdout.write(`${left}${cardLine}\n`);
  }
}

/** 打印 /logo 的大图头像 */
function printLogo(): void {
  const path = resolveAsset("friday.ans");
  if (!path) {
    console.log(`${C.dim}（没找到 assets/friday.ans，可用 chafa friday.jpg > assets/friday.ans 重新生成）${C.reset}`);
    return;
  }
  process.stdout.write(`${C.reset}${readArt(path)}${C.reset}`);
  console.log();
}

/** 计算终端显示宽度：CJK 等宽字符按 2 列计，其余按 1 列 */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe4f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    w += wide ? 2 : 1;
  }
  return w;
}

/** 右侧补空格到目标显示宽度（输入必须是去色后的纯文本） */
const padTo = (s: string, w: number) => s + " ".repeat(Math.max(0, w - displayWidth(s)));

/**
 * 启动信息卡：仿 dsh 风格的边框卡片，展示助手名 / 会话 / 模型 / 目录 / 预设。
 * rows: [标签, 值]（均为纯文本，颜色由本函数统一添加）。
 */
const CARD_TITLE = "星期五";
function renderCard(rows: Array<[string, string]>): string[] {
  const labelW = Math.max(...rows.map(([l]) => displayWidth(l)));
  const valueW = Math.max(...rows.map(([, v]) => displayWidth(v)));
  const titleW = displayWidth(CARD_TITLE);
  const inner = Math.max(labelW + 1 + valueW, titleW) + 2;
  const lines: string[] = [];
  const edge = "─".repeat(inner);
  lines.push(`${C.cyan}╭─${edge}─╮${C.reset}`);
  lines.push(`${C.cyan}│${C.reset} ${C.bold}${C.cyan}${padTo(CARD_TITLE, inner)}${C.reset} ${C.cyan}│${C.reset}`);
  lines.push(`${C.cyan}├─${edge}─┤${C.reset}`);
  for (const [label, value] of rows) {
    const lp = padTo(label, labelW);
    const vp = padTo(value, valueW);
    lines.push(`${C.cyan}│${C.reset} ${C.cyan}${lp}${C.reset} ${vp} ${C.cyan}│${C.reset}`);
  }
  lines.push(`${C.cyan}╰─${edge}─╯${C.reset}`);
  return lines;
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
  let model = options.model ?? process.env.DEEPSEEK_MODEL ?? "deepseek-chat";
  let client = new CodexClient({ baseUrl, apiKey, model, timeoutMs: 90_000, maxRetries: 1 });
  let llm = new ToolMessageAdapter(client);
  const manager: PluginManager = createDefaultPluginManager();

  let presetId = options.presetId ?? process.env.AGENT_PRESET ?? "research";
  let agent: AgentSpec = manager.createAgent(findPreset(presetId));
  let session: Session = createSession({ id: `chat-${Date.now().toString(36)}` });

  const home = process.env.HOME ?? "";
  const cwd = process.cwd().startsWith(home) ? `~${process.cwd().slice(home.length)}` : process.cwd();
  const sessionId = session.id.replace(/^chat-/, "").slice(0, 8);
  const tools = agent.tools.list().map((t) => t.name);

  // ── 启动横幅（头像字符画）──────────────���──────────────────────
  // 头像与名片并排输出（见 printHero）

  // ── 启动信息卡 ──────────────────────────────────────────────
  printHero(
    renderCard([
      ["会话", sessionId],
      ["模型", model],
      ["目录", cwd],
      ["预设", presetId],
    ]),
  );
  console.log(
    `  ${C.dim}${model} @ ${baseUrl.replace(/^https?:\/\//, "")}${tools.length > 0 ? ` · ${tools.join(" / ")}` : ""}${C.reset}`,
  );
  console.log(
    `  ${C.cyan}/help${C.reset} 命令  ${C.cyan}/model${C.reset} 模型  ${C.cyan}/history${C.reset} 历史  ${C.cyan}/tools${C.reset} 工具  ${C.cyan}/logo${C.reset} 头像  ${C.cyan}/reset${C.reset} 清空`,
  );
  console.log(`  ${C.dim}Ctrl+C 取消 · 输入问题回车发送 · exit 退出${C.reset}`);
  console.log();

  /** 本会话的提问历史（/history 查看） */
  const history: string[] = [];

  /** 处理一轮提问：跑 agent-loop，实时打印工具调用，最终回答逐段输出 */
  const ask = async (question: string): Promise<void> => {
    appendMessage(session, { role: "user", content: question });
    const result = await runAgentLoop(
      { agent, session, llm },
      (event) => {
        if (event.type === "tool-invoked") {
          const mark = event.ok ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
          console.log(`  ${C.yellow}⚙ ${event.name}${C.reset} ${mark}`);
        } else if (event.type === "stopped" && event.reason === "max-steps") {
          console.log(`  ${C.red}(达到步数上限，强制收敛)${C.reset}`);
        }
      },
    );
    // 收敛被强制截断时，模型可能漏出原始 TOOL 行——过滤掉，避免协议泄漏到界面
    const clean = result.reply
      .split("\n")
      .filter((l) => !l.trim().startsWith("TOOL:"))
      .join("\n")
      .trim();
    const reply =
      clean.length > 0 ? clean : "（这一轮步骤达到上限，没来得及整理完整回答。可以输入 /reset 后换个问法再试。）";
    await typeOut(`${C.green}${reply}${C.reset}`);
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
      console.log(
        `${C.dim}${C.cyan}/preset <id>${C.reset}${C.dim} 换预设 · ${C.cyan}/model [名称]${C.reset}${C.dim} 查看/切模型 · ${C.cyan}/history${C.reset}${C.dim} 历史 · ${C.cyan}/tools${C.reset}${C.dim} 工具 · ${C.cyan}/logo${C.reset}${C.dim} 头像字符画 · ${C.cyan}/reset${C.reset}${C.dim} 清空 · ${C.cyan}exit${C.reset}${C.dim} 退出${C.reset}`,
      );
      return true;
    }
    if (text === "/logo" || text === "/img" || text === "/pic" || text === "/photo") {
      printLogo();
      return true;
    }
    if (text === "/tools") {
      for (const tool of agent.tools.list()) {
        console.log(`  ${C.dim}${tool.name.padEnd(14, " ")}${tool.description}${C.reset}`);
      }
      return true;
    }
    if (text === "/history") {
      if (history.length === 0) {
        console.log(`${C.dim}(本会话还没有提问)${C.reset}`);
      } else {
        history.slice(-10).forEach((q, i) => {
          console.log(`  ${C.dim}${String(history.slice(-10).length - i).padStart(2, " ")}. ${q}${C.reset}`);
        });
      }
      return true;
    }
    if (text === "/model") {
      console.log(`${C.dim}当前模型: ${C.reset}${C.cyan}${model}${C.reset}${C.dim} @ ${baseUrl.replace(/^https?:\/\//, "")}${C.reset}`);
      console.log(`${C.dim}切换: /model <名称>（如 /model deepseek-reasoner）${C.reset}`);
      return true;
    }
    if (text.startsWith("/model ")) {
      const next = text.slice("/model ".length).trim();
      try {
        client = new CodexClient({ baseUrl, apiKey, model: next, timeoutMs: 90_000, maxRetries: 1 });
        llm = new ToolMessageAdapter(client);
        model = next;
        console.log(`${C.dim}模型已切换 → ${C.reset}${C.cyan}${model}${C.reset}`);
      } catch (error) {
        console.log(`${C.red}切换失败: ${(error as Error).message}${C.reset}`);
      }
      return true;
    }
    if (text === "/reset") {
      session = createSession({ id: `chat-${Date.now().toString(36)}` });
      history.length = 0;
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

    history.push(text);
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

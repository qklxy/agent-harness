/**
 * 极简全屏 TUI（不依赖 ink / blessed）。
 *
 * 屏幕布局（自上而下）：
 *   标题栏  | 分隔线 | 对话流（按显示宽度折行，超出滚动）| 分隔线 | 状态栏 | 输入行
 *
 * 交互：Enter 发送、Ctrl+C 退出、Ctrl+L 清屏、↑/↓ 翻历史、
 *      /preset <id> 换预设、/tools 看当前插件注入的工具、/help 帮助。
 */
import { appendMessage, createSession } from "../core/session/index.js";
import type { Session } from "../core/session/types.js";
import type { AgentSpec } from "../agent/index.js";
import type { LlmService } from "../llm/index.js";
import { parseToolCall, runAgentLoop } from "../agent-loop/index.js";
import type { PluginManager } from "../core/preset/plugin-manager.js";
import { PRESETS, findPreset } from "../core/preset/presets.js";
import { C, SCREEN } from "./theme.js";
import { strWidth, wrapText } from "./layout.js";

type ItemKind = "banner" | "user" | "assistant" | "tool" | "system" | "error";

interface TranscriptItem {
  kind: ItemKind;
  text: string;
}

export interface TuiOptions {
  manager: PluginManager;
  llm: LlmService;
  presetId?: string;
  /** 状态栏右侧显示的模型来源，例如 deepseek-chat @api.deepseek.com */
  modelLabel?: string;
  /** 启动后自动提交的问题（用于演示 / 截图 / 脚本） */
  initialPrompt?: string;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const PREFIX: Record<ItemKind, string> = {
  banner: "",
  user: "› ",
  assistant: "",
  tool: "⚙ ",
  system: "· ",
  error: "! ",
};

export class TuiApp {
  private readonly manager: PluginManager;
  private readonly llm: LlmService;
  private readonly modelLabel: string;
  private readonly initialPrompt?: string;

  private presetId: string;
  private agent: AgentSpec;
  private session: Session;

  private items: TranscriptItem[] = [];
  private buffer = "";
  private busy = false;
  private step = 0;
  private spinnerIndex = 0;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private history: string[] = [];
  private historyAt = -1;
  private disposed = false;

  constructor(options: TuiOptions) {
    this.manager = options.manager;
    this.llm = options.llm;
    this.modelLabel = options.modelLabel ?? "unknown";
    this.initialPrompt = options.initialPrompt;
    this.presetId = options.presetId ?? "research";
    this.agent = this.manager.createAgent(findPreset(this.presetId));
    this.session = createSession({ id: `tui-${Date.now().toString(36)}` });
  }

  // ---------------------------------------------------------------- 生命周期

  start(): void {
    process.stdout.write(SCREEN.altOn + SCREEN.clearAll + SCREEN.hideCursor);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", this.onData);
    process.stdout.on("resize", this.onResize);

    const preset = findPreset(this.presetId);
    const tools = this.agent.tools.list().map((t) => t.name);
    this.push("banner", `agent-harness · preset「${preset.title}」(${preset.id})`);
    this.push("system", `模型 ${this.modelLabel}　工具 ${tools.join(" / ") || "(无)"}`);
    this.push("system", "输入问题后回车；/preset <id> 换预设；/help 看全部命令；Ctrl+C 退出");
    this.draw();

    if (this.initialPrompt) {
      this.buffer = this.initialPrompt;
      setTimeout(() => {
        void this.submit();
      }, 400);
    }
  }

  private quit = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    process.stdin.removeListener("data", this.onData);
    process.stdout.removeListener("resize", this.onResize);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(SCREEN.showCursor + SCREEN.altOff);
    process.exit(0);
  };

  // ---------------------------------------------------------------- 输入

  private onResize = (): void => this.draw();

  private onData = (chunk: string): void => {
    if (chunk === "\x03") return this.quit();
    if (chunk === "\x0c") {
      this.items = [];
      return this.draw();
    }
    if (chunk === "\x1b[A") return this.recall(-1);
    if (chunk === "\x1b[B") return this.recall(1);
    if (chunk.startsWith("\x1b")) return;

    for (const char of chunk) {
      if (char === "\r" || char === "\n") {
        void this.submit();
        continue;
      }
      if (char === "\x7f" || char === "\b") {
        this.buffer = [...this.buffer].slice(0, -1).join("");
        continue;
      }
      if (char >= " ") this.buffer += char;
    }
    this.draw();
  };

  private recall(direction: -1 | 1): void {
    if (this.history.length === 0) return;
    if (this.historyAt === -1) this.historyAt = this.history.length;
    this.historyAt = Math.min(this.history.length, Math.max(0, this.historyAt + direction));
    this.buffer = this.historyAt >= this.history.length ? "" : this.history[this.historyAt] ?? "";
    this.draw();
  }

  // ---------------------------------------------------------------- 提交与循环

  private async submit(): Promise<void> {
    const text = this.buffer.trim();
    if (!text) return;
    this.buffer = "";
    this.history.push(text);
    this.historyAt = -1;

    if (text.startsWith("/")) return this.command(text);
    if (this.busy) {
      this.push("error", "上一轮还在执行，等它结束");
      return this.draw();
    }

    this.push("user", text);
    appendMessage(this.session, { role: "user", content: text });
    this.busy = true;
    this.step = 0;
    this.startSpinner();
    this.draw();

    try {
      await runAgentLoop(
        { agent: this.agent, session: this.session, llm: this.llm },
        (event) => {
          if (event.type === "llm-replied") {
            this.step = event.step;
            const call = parseToolCall(event.text);
            if (call) {
              this.push("tool", `调用 ${call.name} ${JSON.stringify(call.args)}`);
            } else {
              this.push("assistant", event.text.trim());
            }
          } else if (event.type === "tool-invoked") {
            const output = this.lastToolOutput(event.name);
            const summary = output.split("\n").find((l) => l.trim() !== "") ?? "";
            this.push("tool", `${event.name} · ${event.ok ? "ok" : "failed"} · ${summary}`);
          } else {
            this.push("system", `停止于第 ${event.step} 轮（${event.reason}）`);
          }
          this.draw();
        },
      );
    } catch (error) {
      this.push("error", error instanceof Error ? error.message : String(error));
    } finally {
      this.busy = false;
      this.stopSpinner();
      this.draw();
    }
  }

  private lastToolOutput(name: string): string {
    for (let i = this.session.messages.length - 1; i >= 0; i -= 1) {
      const message = this.session.messages[i];
      if (message && message.role === "tool" && message.content !== `tool:${name}`) {
        return message.content;
      }
    }
    return "";
  }

  private command(text: string): void {
    const [name, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(" ").trim();

    switch (name) {
      case "quit":
      case "q":
        return this.quit();
      case "clear":
        this.items = [];
        return this.draw();
      case "presets":
        for (const preset of PRESETS) {
          this.push("system", `${preset.id.padEnd(10)} ${preset.title} — ${preset.description}`);
        }
        return this.draw();
      case "preset": {
        if (!arg) {
          this.push("error", "用法：/preset <id>，可选 " + PRESETS.map((p) => p.id).join(" / "));
          return this.draw();
        }
        try {
          const preset = findPreset(arg);
          this.agent = this.manager.createAgent(preset);
          this.presetId = preset.id;
          this.push("system", `已切换到 preset「${preset.title}」，工具：${this.toolNames().join(" / ")}`);
        } catch (error) {
          this.push("error", error instanceof Error ? error.message : String(error));
        }
        return this.draw();
      }
      case "tools":
        this.push("system", `当前工具：${this.toolNames().join(" / ") || "(无)"}`);
        return this.draw();
      case "help":
        this.push("system", "命令：/preset <id>　/presets　/tools　/clear　/quit");
        return this.draw();
      default:
        this.push("error", `未知命令 /${name}`);
        return this.draw();
    }
  }

  private toolNames(): string[] {
    return this.agent.tools.list().map((t) => t.name);
  }

  // ---------------------------------------------------------------- 渲染

  private push(kind: ItemKind, text: string): void {
    this.items.push({ kind, text });
  }

  private startSpinner(): void {
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    this.spinnerTimer = setInterval(() => {
      this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER.length;
      this.draw();
    }, 110);
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    this.spinnerTimer = null;
  }

  private draw(): void {
    if (this.disposed) return;
    const cols = Math.max(60, (process.stdout.columns ?? 100) - 4);
    const rows = Math.max(18, process.stdout.rows ?? 32);
    const bodyRows = rows - 6;

    const body: string[] = [];
    for (const item of this.items) body.push(...this.renderItem(item, cols));

    const visible = body.length > bodyRows ? body.slice(body.length - bodyRows) : body;
    const frame: string[] = [];

    frame.push(this.titleLine(cols));
    frame.push(C.gray + "─".repeat(cols) + C.reset + SCREEN.clearLine);
    for (let i = 0; i < bodyRows; i += 1) {
      frame.push((visible[i] ?? "") + SCREEN.clearLine);
    }
    frame.push(C.gray + "─".repeat(cols) + C.reset + SCREEN.clearLine);
    frame.push(this.statusLine(cols) + SCREEN.clearLine);
    frame.push(this.inputLine() + SCREEN.clearLine);

    process.stdout.write(SCREEN.home + frame.join("\r\n"));
  }

  private renderItem(item: TranscriptItem, cols: number): string[] {
    const prefix = PREFIX[item.kind];
    const indent = " ".repeat(strWidth(prefix));
    const width = Math.max(20, cols - strWidth(prefix));
    const lines = wrapText(item.text.replace(/\s+$/, ""), width);

    const color =
      item.kind === "banner"
        ? C.cyan + C.bold
        : item.kind === "user"
          ? C.cyan
          : item.kind === "assistant"
            ? C.green
            : item.kind === "tool"
              ? C.yellow
              : item.kind === "error"
                ? C.red
                : C.gray;

    return lines.map((line, index) => {
      const full = index === 0 ? prefix + line : indent + line;
      return color + full + C.reset;
    });
  }

  private titleLine(cols: number): string {
    const left = `${C.bold}${C.cyan} agent-harness ${C.reset}${C.gray}· TUI${C.reset}`;
    const right = `${C.gray}preset ${this.presetId}${C.reset}`;
    const gap = Math.max(1, cols - strWidth(left) - strWidth(right));
    return left + " ".repeat(gap) + right;
  }

  private statusLine(cols: number): string {
    const left = this.busy
      ? `${C.yellow}${SPINNER[this.spinnerIndex]}${C.reset} 执行中 · 第 ${this.step} 轮`
      : `${C.green}●${C.reset} 就绪`;
    const right = `${C.gray}${this.modelLabel} · ${this.toolNames().length} tools${C.reset}`;
    const gap = Math.max(1, cols - strWidth(left) - strWidth(right));
    return left + " ".repeat(gap) + right;
  }

  private inputLine(): string {
    const cursor = this.busy ? "" : C.inverse + " " + C.reset;
    const prompt = this.busy ? `${C.gray}› ${C.reset}` : `${C.cyan}› ${C.reset}`;
    const text = this.busy ? `${C.gray}(执行中，输入会被忽略)${C.reset}` : this.buffer;
    return prompt + text + cursor;
  }
}

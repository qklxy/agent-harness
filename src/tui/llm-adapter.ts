/**
 * 协议适配层。
 *
 * harness 内部的会话把工具结果记成 role="tool"，但 DeepSeek / OpenAI 的 chat completions
 * 要求 tool 消息必须带 tool_call_id（我们走的是文本协议，没有那套 id）。所以这里把
 * tool 消息改写成 user 角色的「观察」，模型侧看到的是对话，内部仍然是同一份 session。
 */
import type { LlmService } from "../llm/index.js";

const MARKER_RE = /^tool:[\w-]+$/;

export class ToolMessageAdapter implements LlmService {
  readonly name: string;

  constructor(private readonly inner: LlmService) {
    this.name = `tool-adapter(${inner.name})`;
  }

  async complete(input: {
    system: string;
    messages: { role: string; content: string }[];
  }): Promise<{ text: string }> {
    const messages = input.messages.map((message) => {
      if (message.role !== "tool") return { role: message.role, content: message.content };
      const isCallMarker = MARKER_RE.test(message.content.trim());
      return {
        role: "user",
        content: isCallMarker
          ? `[调用记录] ${message.content.trim().slice("tool:".length)}`
          : `[工具结果]\n${message.content}`,
      };
    });

    return this.inner.complete({ system: input.system, messages });
  }
}

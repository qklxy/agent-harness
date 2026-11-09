/** LLM 服务抽象：具体服务（如 Codex）实现此接口接入 */
export interface LlmService {
  readonly name: string;
  complete(input: { system: string; messages: { role: string; content: string }[] }):
    Promise<{ text: string }>;
}

export * from "./sse.js";
export * from "./codex-client.js";

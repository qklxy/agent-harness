# core/session

会话模块：承载一次任务全生命周期的状态。

## 模块边界

- `types.ts` — Session / SessionMessage / ToolCall / 事件类型
- `index.ts` — createSession / appendMessage / recordToolCall
- `fork.ts` — 会话派生（fork），消息与工具历史做快照继承
- `reply.ts` — 回复准备（ReplyPreparation）与发送（sendReply），只装配 / 调用、不驱动
- `surface.ts` — SessionSurface，对外事件出口
- `request-header.ts` — 由会话状态推导 LLM 请求头
- `tool-history.ts` — 工具历史记录器；消息被裁剪时工具调用仍必须保留

## 设计说明

- 装配原则：会话记录、消息顺序和撤销收集不必在这里完成。
- 工具历史中的旧调用也用于当前不发送该工具变更消息的路由，这些会话会保留。

## Codex 服务接入

`prepareReply` 只负责装配上下文；准备完成后可交给 `sendReply`，
由具体的 `LlmService` 实现发起请求：

```ts
import {
  appendMessage,
  createSession,
  prepareReply,
  sendReply,
} from "./index.js";
import { CodexClient } from "../../llm/codex-client.js";

const session = createSession();
appendMessage(session, { role: "user", content: "解释一下这个仓库" });

const llm = new CodexClient({
  baseUrl: process.env.CODEX_BASE_URL ?? "http://127.0.0.1:8080",
  apiKey: process.env.CODEX_API_KEY,
  model: "codex",
  timeoutMs: 60_000,
  maxRetries: 2,
});

const { text } = await sendReply(prepareReply(session), llm, {
  system: "你是一个代码助手。",
});
```

`sendReply` 只发起请求，不写入会话。如需保留助手回复，由 agent-loop 调用
`appendMessage(session, { role: "assistant", content: text })`。

### CodexClient 行为

- 端点：默认 `POST {baseUrl}/v1/chat/completions`，请求体为 OpenAI 兼容的
  `messages` 且 `stream: true`；可用 `endpoint` 覆盖路径或传入完整 URL。
- SSE：`src/llm/sse.ts` 增量解析 `data:` 行，忽略注释和其它字段，
  `data: [DONE]` 终止；支持跨网络分片与 CRLF。
- 内容提取：兼容 Chat Completions（`choices[].delta.content`）与
  Responses API（`type: "*.delta"` / `output_text`）。
- 超时：`timeoutMs` 覆盖建连与流读取，超时抛 `CodexTimeoutError`。
- 重试：网络错误、超时、流解析错误、429 与 5xx 按
  `retryDelayMs * 2^attempt` 退避重试，最多 `maxRetries` 次；
  其它 4xx 直接抛 `CodexHttpError`。
- 错误类型与 `CodexClientOptions` 均从 `src/llm/codex-client.ts` 导出，
  便于上层分类处理。

import type { LlmService } from "./index.js";
import { SseParser } from "./sse.js";

const DEFAULT_ENDPOINT = "/v1/chat/completions";
const DEFAULT_MODEL = "codex";
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 300;

/** Codex 服务客户端配置。 */
export interface CodexClientOptions {
  /** 服务基地址，如 `https://codex.example.com`（末尾的 `/` 会被忽略）。 */
  baseUrl: string;
  /**
   * 端点路径，默认 OpenAI 兼容的 `/v1/chat/completions`。
   * 也可以传入完整 URL。
   */
  endpoint?: string;
  /** Bearer API Key；未提供时不发送 Authorization 头。 */
  apiKey?: string;
  /** 请求使用的模型名，默认 `codex`。 */
  model?: string;
  /** 单次请求（连接 + 流式读取）的超时，默认 60_000ms。 */
  timeoutMs?: number;
  /** 首次失败后的最大重试次数，默认 2。 */
  maxRetries?: number;
  /** 指数退避基数，默认 300ms。 */
  retryDelayMs?: number;
  /** 测试时可注入的 fetch 实现，默认使用全局 fetch。 */
  fetch?: typeof fetch;
}

/** Codex 服务返回非 2xx 时抛出。 */
export class CodexHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(
      `Codex 服务返回 HTTP ${status}${body ? `: ${body.slice(0, 200)}` : ""}`,
    );
    this.name = "CodexHttpError";
  }

  /** 429（限流）与 5xx（服务端故障）可重试。 */
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

/** 请求在连接或流读取阶段超时。 */
export class CodexTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Codex 请求超时（${timeoutMs}ms）`);
    this.name = "CodexTimeoutError";
  }
}

/** SSE 流格式错误（例如 data 不是合法 JSON）。 */
export class CodexStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexStreamError";
  }
}

/** 读取字节流所需的最小结构，避免依赖 DOM / undici 的 ReadableStream 类型。 */
interface SseByteStream {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<void>;
  };
}

/**
 * Codex 服务客户端：实现 LlmService，通过 HTTP + SSE 流式获取回复。
 *
 * 默认按 OpenAI 兼容协议向 `{baseUrl}/v1/chat/completions` 发送
 * `stream: true` 请求；超时、网络错误、流解析错误、429/5xx 会按指数退避
 * 重试，其它 4xx 不会重试。
 */
export class CodexClient implements LlmService {
  readonly name = "codex";

  private readonly url: string;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CodexClientOptions) {
    if (!options.baseUrl) {
      throw new Error("CodexClient: baseUrl 不能为空");
    }

    const baseUrl = options.baseUrl.replace(/\/+$/, "");
    const endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
    this.url = /^https?:\/\//i.test(endpoint)
      ? endpoint
      : `${baseUrl}${endpoint.startsWith("/") ? "" : "/"}${endpoint}`;
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_MODEL;
    this.timeoutMs = positiveOr(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryDelayMs = Math.max(
      0,
      options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    );
    this.fetchImpl = options.fetch ?? fetch;
  }

  async complete(input: {
    system: string;
    messages: { role: string; content: string }[];
  }): Promise<{ text: string }> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        return await this.requestOnce(input);
      } catch (error) {
        lastError = error;
        if (attempt >= this.maxRetries || !isRetryable(error)) {
          throw error;
        }
        await delay(this.retryDelayMs * 2 ** attempt);
      }
    }

    throw lastError ?? new Error("Codex 请求失败");
  }

  private async requestOnce(input: {
    system: string;
    messages: { role: string; content: string }[];
  }): Promise<{ text: string }> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          model: this.model,
          stream: true,
          messages: [
            { role: "system", content: input.system },
            ...input.messages.map(({ role, content }) => ({ role, content })),
          ],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new CodexHttpError(response.status, body);
      }
      if (!response.body) {
        throw new CodexStreamError("Codex 响应不包含 SSE 流");
      }

      return { text: await this.readSse(response.body) };
    } catch (error) {
      if (timedOut || isAbortError(error)) {
        throw new CodexTimeoutError(this.timeoutMs);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  private async readSse(body: SseByteStream): Promise<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let text = "";

    try {
      while (!parser.done) {
        const { done, value } = await reader.read();
        if (done) break;
        text += this.consume(parser.feed(decoder.decode(value, { stream: true })));
      }

      if (!parser.done) {
        text += this.consume(parser.feed(decoder.decode()));
        text += this.consume(parser.end());
      }
      return text;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  private consume(payloads: string[]): string {
    let text = "";
    for (const payload of payloads) text += this.extractText(payload);
    return text;
  }

  private extractText(payload: string): string {
    const trimmed = payload.trim();
    if (trimmed === "") return "";

    let chunk: unknown;
    try {
      chunk = JSON.parse(trimmed);
    } catch {
      throw new CodexStreamError(`无法解析 SSE data: ${payload.slice(0, 120)}`);
    }

    if (!isRecord(chunk)) return "";

    // OpenAI Chat Completions 风格：choices[].delta.content
    if (Array.isArray(chunk.choices)) {
      for (const choice of chunk.choices) {
        if (!isRecord(choice)) continue;
        if (isRecord(choice.delta) && typeof choice.delta.content === "string") {
          return choice.delta.content;
        }
        if (typeof choice.text === "string") return choice.text;
      }
    }

    // OpenAI Responses API 风格：{ type: "response.output_text.delta", delta }
    if (
      typeof chunk.delta === "string" &&
      typeof chunk.type === "string" &&
      chunk.type.endsWith(".delta")
    ) {
      return chunk.delta;
    }
    if (typeof chunk.output_text === "string") return chunk.output_text;

    return "";
  }
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && value > 0 ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function isRetryable(error: unknown): boolean {
  if (error instanceof CodexHttpError) return error.retryable;
  if (error instanceof CodexTimeoutError) return true;
  if (error instanceof CodexStreamError) return true;
  // fetch 的网络层错误（DNS、连接失败等）通常是 TypeError。
  return error instanceof TypeError;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

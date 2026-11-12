/**
 * 工具：fetch_url —— 抓取一个 http(s) 页面，返回正文文本或原始 HTML。
 * 只用 Node 20 内置 fetch，不引第三方库，保持 harness 零运行时依赖。
 */
import type { ToolDefinition } from "./index.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 256 * 1024;

export interface FetchUrlOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

export interface FetchUrlResult {
  status: number;
  contentType: string;
  bytes: number;
  /** 原始响应体（已按 maxBytes 截断） */
  body: string;
  /** HTML 抽出的正文；非 HTML 时等于 body */
  text: string;
}

/** HTML 粗转纯文本：剔除脚本/样式，块级标签换行，多余空白折叠。 */
export function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|table)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function fetchUrl(url: string, options: FetchUrlOptions = {}): Promise<FetchUrlResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "agent-harness/0.2 (+https://github.com)" },
  });

  const contentType = response.headers.get("content-type") ?? "";
  const raw = await response.text();
  const body = raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
  const isMarkup = /html|xml/i.test(contentType);

  return {
    status: response.status,
    contentType,
    bytes: raw.length,
    body,
    text: isMarkup ? htmlToText(body) : body.trim(),
  };
}

export const fetchUrlTool: ToolDefinition = {
  name: "fetch_url",
  description: "抓取 http(s) 页面，参数 url、可选 maxChars 与 format(text|html)",
  async run(args) {
    const url = String(args.url ?? "");
    if (!/^https?:\/\//i.test(url)) {
      throw new Error("url 必须是 http(s) 绝对地址");
    }
    const maxChars = Number(args.maxChars ?? 4000);
    const format = String(args.format ?? "text");

    const result = await fetchUrl(url);
    const picked = format === "html" ? result.body : result.text;
    const payload = picked.length > maxChars ? `${picked.slice(0, maxChars)}\n...[truncated]` : picked;

    return [
      `status: ${result.status}`,
      `content-type: ${result.contentType || "(none)"}`,
      `bytes: ${result.bytes}`,
      "",
      payload,
    ].join("\n");
  },
};

/**
 * 工具：fetch_url — 抓取 http(s) 页面，返回正文文本或原始 HTML。
 * 特性：
 *  - 使用真实浏览器请求头，降低被 403 的概率；
 *  - 自动识别 PDF 并用 pdftotext 抽取全文（财报/公告 PDF 可直接读）；
 *  - 支持 query 关键词定位，只返回命中行及上下文，便于在长文档里找数字。
 * 仅用 Node 内置能力 + 系统 pdftotext，不引第三方库。
 */
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ToolDefinition } from "./index.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 512 * 1024;

const BROWSER_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  "cache-control": "no-cache",
  pragma: "no-cache",
  "upgrade-insecure-requests": "1",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
};

export interface FetchUrlOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

export interface FetchUrlResult {
  status: number;
  contentType: string;
  bytes: number;
  /** 是否 PDF（已转文本） */
  isPdf: boolean;
  /** 原始响应体（已按 maxBytes 截断；PDF 时为抽取后的文本） */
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

/** 用系统 pdftotext 抽取 PDF 文本；不可用时返回空串。 */
export function pdfToText(buf: Buffer): string {
  const file = join(
    tmpdir(),
    `fh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pdf`,
  );
  try {
    writeFileSync(file, buf);
    return execFileSync("pdftotext", ["-layout", "-enc", "UTF-8", file, "-"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 40_000,
    });
  } catch {
    return "";
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
}

export async function fetchUrl(
  url: string,
  options: FetchUrlOptions = {},
): Promise<FetchUrlResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: BROWSER_HEADERS,
  });

  const contentType = response.headers.get("content-type") ?? "";
  const looksPdf =
    /application\/pdf/i.test(contentType) || /\.pdf(\?|#|$)/i.test(url);

  if (looksPdf) {
    const buf = Buffer.from(await response.arrayBuffer());
    const text = pdfToText(buf);
    const clipped =
      text.length > maxBytes ? `${text.slice(0, maxBytes)}\n...[truncated]` : text;
    return {
      status: response.status,
      contentType: contentType || "application/pdf",
      bytes: buf.length,
      isPdf: true,
      body: clipped,
      text: clipped.trim(),
    };
  }

  const raw = await response.text();
  const body = raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
  const isMarkup = /html|xml/i.test(contentType);

  return {
    status: response.status,
    contentType,
    bytes: raw.length,
    isPdf: false,
    body,
    text: isMarkup ? htmlToText(body) : body.trim(),
  };
}

/**
 * 在长文本里按关键词取命中行 + 上下文。
 * 多个关键词用空格分隔，命中任一即算命中。
 */
export function grepContext(
  text: string,
  query: string,
  contextLines = 2,
  maxHits = 20,
): { output: string; hits: number; totalLines: number } {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^["']|["']$/g, ""))
    .filter((t) => t.length > 0);
  const lines = text.split("\n");
  if (tokens.length === 0) {
    return { output: text, hits: 0, totalLines: lines.length };
  }
  const lowered = tokens.map((t) => t.toLowerCase());
  const hitIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").toLowerCase();
    if (lowered.some((t) => line.includes(t))) hitIdx.push(i);
  }
  if (hitIdx.length === 0) {
    return { output: "", hits: 0, totalLines: lines.length };
  }

  const picked = hitIdx.slice(0, maxHits);
  const windows: Array<[number, number]> = picked.map((i) => [
    Math.max(0, i - contextLines),
    Math.min(lines.length - 1, i + contextLines),
  ]);
  windows.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const w of windows) {
    const last = merged[merged.length - 1];
    if (last && w[0] <= last[1] + 1) last[1] = Math.max(last[1], w[1]);
    else merged.push([w[0], w[1]]);
  }

  const chunks = merged.map(([s, e]) =>
    lines
      .slice(s, e + 1)
      .map((l, k) => `L${s + k + 1}: ${l}`)
      .join("\n"),
  );

  return {
    output: chunks.join("\n...\n"),
    hits: hitIdx.length,
    totalLines: lines.length,
  };
}

export interface ZstSearchResult {
  status: number;
  bytes: number;
  matched: string[];
  totalLines: number;
}

/**
 * 抓取 .zst 压缩的 JSONL 数据集文件，流式解压 + 关键词过滤。
 * 适用于 huggingface 数据集里的作者表/元数据表（几十 MB 压缩、百万行）。
 */
export async function searchZst(
  url: string,
  query: string,
  timeoutMs = 120_000,
  maxHits = 10,
): Promise<ZstSearchResult> {
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": BROWSER_HEADERS["user-agent"] as string },
  });
  if (!res.ok) return { status: res.status, bytes: 0, matched: [], totalLines: 0 };
  const buf = Buffer.from(await res.arrayBuffer());
  const file = join(
    tmpdir(),
    `fh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.zst`,
  );
  writeFileSync(file, buf);
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^["']|["']$/g, "").toLowerCase())
    .filter(Boolean);

  const matched: string[] = [];
  let totalLines = 0;
  try {
    await new Promise<void>((resolve) => {
      const child = spawn("zstd", ["-dc", file], { stdio: ["ignore", "pipe", "ignore"] });
      let rest = "";
      const onData = (chunk: Buffer) => {
        const text = rest + chunk.toString("utf8");
        const parts = text.split("\n");
        rest = parts.pop() ?? "";
        for (const line of parts) {
          totalLines++;
          const low = line.toLowerCase();
          if (tokens.length === 0 || tokens.some((t) => low.includes(t))) {
            matched.push(line.length > 600 ? `${line.slice(0, 600)}...` : line);
            if (matched.length >= maxHits) {
              child.kill();
              resolve();
              return;
            }
          }
        }
      };
      child.stdout.on("data", onData);
      child.on("close", () => {
        if (rest) {
          totalLines++;
          const low = rest.toLowerCase();
          if (tokens.length === 0 || tokens.some((t) => low.includes(t))) matched.push(rest);
        }
        resolve();
      });
      child.on("error", () => resolve());
    });
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
  return { status: res.status, bytes: buf.length, matched, totalLines };
}

export const fetchUrlTool: ToolDefinition = {
  name: "fetch_url",
  description:
    "抓取 http(s) 网页或 PDF 全文（PDF 自动转文本）；url 以 .zst 结尾时按 query 流式解压并过滤压缩数据集（查 HF 数据集作者表/元数据时用）。参数：url；可选 maxChars、query（关键词，只返回命中行及上下文，适合财报/公告等长文档找数字）、format(text|html)",
  async run(args) {
    const url = String(args.url ?? "");
    if (!/^https?:\/\//i.test(url)) {
      throw new Error("url 必须是 http(s) 绝对地址");
    }
    const maxChars = Number(args.maxChars ?? 8000);
    const format = String(args.format ?? "text");
    const query = String(args.query ?? "").trim();

    // .zst 压缩数据集：流式解压 + 关键词过滤（需 query）
    if (/\.zst(\?|#|$)/i.test(url)) {
      if (!query) return "该链接是 .zst 压缩数据集，请传入 query 关键词以过滤（如人名/用户名）";
      const z = await searchZst(url, query);
      const header = [
        `status: ${z.status}`,
        `bytes: ${z.bytes}`,
        `zst: 已流式解压并扫描 ${z.totalLines} 行，query "${query}" 命中 ${z.matched.length} 条`,
      ];
      return [...header, "", z.matched.join("\n")].join("\n");
    }

    const result = await fetchUrl(url);
    const header = [
      `status: ${result.status}`,
      `content-type: ${result.contentType || "(none)"}`,
      `bytes: ${result.bytes}`,
    ];
    if (result.isPdf) header.push("source: pdf(已转文本)");

    if (format === "html") {
      const picked = result.body;
      const payload =
        picked.length > maxChars ? `${picked.slice(0, maxChars)}\n...[truncated]` : picked;
      return [...header, "", payload].join("\n");
    }

    if (query) {
      const g = grepContext(result.text, query);
      header.push(`query: "${query}" 命中 ${g.hits} 行（全文 ${g.totalLines} 行）`);
      const body =
        g.hits > 0 ? g.output : `(未命中该关键词，以下是正文开头)\n${result.text.slice(0, Math.min(maxChars, 1500))}`;
      return [...header, "", body].join("\n");
    }

    const picked = result.text;
    const payload =
      picked.length > maxChars ? `${picked.slice(0, maxChars)}\n...[truncated]` : picked;
    return [...header, "", payload].join("\n");
  },
};

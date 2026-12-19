/**
 * 工具：firecrawl —— 网页检索与整页抓取（Firecrawl API v2）。
 *
 * action=search: 调用 /v2/search 返回标题、链接、摘要（用于发现线索）；
 * action=scrape: 调用 /v2/scrape 抓取整页正文（自动渲染 JS，转 markdown），
 *                可选 query 在长文中定位关键词及上下文。
 *
 * 走系统 curl 发请求，以自动继承运行环境注入的 HTTPS_PROXY/HTTP_PROXY；
 * 若环境提供 FIRECRAWL_API_KEY 则附带 Authorization 头。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { grepContext } from "./fetch-url.js";
import type { ToolDefinition } from "./index.js";

const execFileAsync = promisify(execFile);

/** 读取 Firecrawl API Key：优先环境变量，其次 ~/.firecrawl_api_key 文件（避免写入仓库） */
function firecrawlApiKey(): string {
  const env = (process.env.FIRECRAWL_API_KEY ?? "").trim();
  if (env) return env;
  for (const f of [join(homedir(), ".firecrawl_api_key"), join(homedir(), "agent-harness", ".firecrawl_api_key")]) {
    try {
      const k = readFileSync(f, "utf8").trim();
      if (k) return k;
    } catch {
      /* ignore */
    }
  }
  return "";
}

function apiBase(): string {
  return (process.env.FIRECRAWL_API_BASE ?? "https://api.firecrawl.dev").replace(/\/+$/, "");
}

export interface FirecrawlSearchItem {
  title: string;
  url: string;
  snippet: string;
}

interface FirecrawlPostResult {
  status: number;
  json: unknown;
  rawPrefix: string;
}

async function firecrawlPost(
  path: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<FirecrawlPostResult> {
  const outFile = join(
    tmpdir(),
    `fc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`,
  );
  const args = [
    "-sS",
    "-k",
    "--max-time",
    String(Math.ceil(timeoutMs / 1000)),
    "--max-filesize",
    "30000000",
    "-o",
    outFile,
    "-w",
    "%{http_code}",
    "-X",
    "POST",
    `${apiBase()}${path}`,
    "-H",
    "Content-Type: application/json",
    "--data-binary",
    JSON.stringify(payload),
  ];
  const key = firecrawlApiKey();
  if (key) {
    args.push("-H", `Authorization: Bearer ${key}`);
  }
  try {
    const { stdout } = await execFileAsync("curl", args, { timeout: timeoutMs + 8000 });
    const status = Number(String(stdout).trim()) || 0;
    let raw = "";
    try {
      raw = readFileSync(outFile, "utf8");
    } catch {
      raw = "";
    }
    let json: unknown = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      json = null;
    }
    return { status, json, rawPrefix: raw.slice(0, 300) };
  } finally {
    try {
      unlinkSync(outFile);
    } catch {
      /* ignore */
    }
  }
}

/** Firecrawl 搜索：只返回轻量线索（标题/链接/摘要），需要正文再 scrape */
export async function firecrawlSearch(
  query: string,
  limit = 5,
  timeoutMs = 35_000,
): Promise<{ status: number; results: FirecrawlSearchItem[]; error?: string }> {
  const payload: Record<string, unknown> = {
    query,
    limit: Math.max(1, Math.min(10, limit)),
  };
  const res = await firecrawlPost("/v2/search", payload, timeoutMs);
  const data = (res.json as { data?: { web?: unknown[] } } | null)?.data;
  const web = Array.isArray(data?.web) ? data.web : [];
  const results = web
    .map((item) => {
      const x = item as Record<string, unknown>;
      return {
        title: String(x.title ?? "").trim(),
        url: String(x.url ?? "").trim(),
        snippet: String(x.description ?? "")
          .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
          .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 300),
      };
    })
    .filter((x) => x.url);
  if (results.length === 0) {
    return {
      status: res.status,
      results,
      error: `Firecrawl search 未返回结果（HTTP ${res.status}）${res.rawPrefix ? `：${res.rawPrefix}` : ""}`,
    };
  }
  return { status: res.status, results };
}

/** Firecrawl 整页抓取：自动渲染 JS，返回 markdown 正文 */
export async function firecrawlScrape(
  url: string,
  timeoutMs = 70_000,
): Promise<{ status: number; markdown: string; title: string; error?: string }> {
  const res = await firecrawlPost(
    "/v2/scrape",
    { url, formats: ["markdown"], onlyMainContent: true },
    timeoutMs,
  );
  const data = (res.json as { data?: Record<string, unknown> } | null)?.data;
  const markdown = typeof data?.markdown === "string" ? data.markdown : "";
  const metadata = (data?.metadata ?? {}) as Record<string, unknown>;
  const title = String(metadata.title ?? "").trim();
  if (!markdown) {
    return {
      status: res.status,
      markdown: "",
      title,
      error: `Firecrawl scrape 未取得正文（HTTP ${res.status}）${res.rawPrefix ? `：${res.rawPrefix}` : ""}`,
    };
  }
  return { status: res.status, markdown, title };
}

export const firecrawlTool: ToolDefinition = {
  name: "firecrawl",
  description:
    "Firecrawl 网页工具。action=search 用 Firecrawl 搜索索引发现链接线索；action=scrape 抓取指定 url 的整页正文（自动渲染 JS 并转 markdown，可传 query 在长文中定位关键词上下文）。fetch_url 抓不到或内容为空/被反爬时优先用 scrape；关键事实必须打开全文核对，不能只看搜索摘要。参数：action(search|scrape)、query、url、limit、maxChars",
  async run(args) {
    const url = String(args.url ?? "").trim();
    const query = String(args.query ?? "").trim();
    const action = String(
      args.action ?? (url ? "scrape" : "search"),
    ).toLowerCase();
    const limit = Math.max(1, Math.min(10, Number(args.limit ?? 5) || 5));
    const maxChars = Math.max(500, Number(args.maxChars ?? 8000) || 8000);

    if (!firecrawlApiKey()) {
      return "Firecrawl 未配置 API Key（环境变量 FIRECRAWL_API_KEY 或 ~/.firecrawl_api_key），当前不可用；请改用 websearch / fetch_url。";
    }

    if (action === "search") {
      if (!query) return "firecrawl search 需要提供 query";
      const r = await firecrawlSearch(query, limit);
      const header = [
        `status: ${r.status}`,
        `provider: firecrawl-search`,
        `query: "${query}"`,
        `results: ${r.results.length}`,
      ];
      if (r.error) header.push(r.error);
      const lines = r.results.map(
        (x, i) =>
          `${i + 1}. ${x.title || "(无标题)"}\n   ${x.url}\n   ${x.snippet}`,
      );
      return [...header, "", lines.join("\n")].join("\n");
    }

    if (action === "scrape") {
      if (!/^https?:\/\//i.test(url)) return "firecrawl scrape 需要提供合法的 http(s) url";
      const r = await firecrawlScrape(url);
      const header = [
        `status: ${r.status}`,
        `provider: firecrawl-scrape`,
        `url: ${url}`,
        r.title ? `title: ${r.title}` : "",
        `chars: ${r.markdown.length}`,
      ].filter(Boolean);
      if (r.error) {
        return [...header, "", r.error].join("\n");
      }
      if (query) {
        const g = grepContext(r.markdown, query);
        header.push(`query: "${query}" 命中 ${g.hits} 行（全文 ${g.totalLines} 行）`);
        const body =
          g.hits > 0
            ? g.output
            : `(未命中该关键词，以下是正文开头)\n${r.markdown.slice(0, Math.min(maxChars, 1500))}`;
        return [...header, "", body].join("\n");
      }
      const payload =
        r.markdown.length > maxChars
          ? `${r.markdown.slice(0, maxChars)}\n...[truncated]`
          : r.markdown;
      return [...header, "", payload].join("\n");
    }

    return `未知 action: ${action}（支持 search / scrape）`;
  },
};

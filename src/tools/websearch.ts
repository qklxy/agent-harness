/**
 * 工具：websearch —— 联网搜索，后端可插拔。
 *
 * 支持四种后端：
 *   tavily      需要 TAVILY_API_KEY（agent 专用搜索 API，返回结构化结果）
 *   so360       免费，抓 www.so.com 结果页（中文长尾词、二创/梗类内容命中率明显高于 bing）
 *   duckduckgo  免费，抓 html.duckduckgo.com 结果页
 *   bing        免费，抓 cn.bing.com 结果页（中文短词容易被词典/百科释义占满）
 *
 * auto 模式按 tavily → so360 → bing → duckduckgo 依次尝试，第一个返回非空结果的胜出，
 * 并把每次尝试的耗时与失败原因记进 attempts，便于在 TUI / 日志里看出降级路径。
 */
import type { ToolDefinition } from "./index.js";

export type WebSearchProvider = "auto" | "tavily" | "duckduckgo" | "bing" | "so360";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface ProviderAttempt {
  provider: string;
  ok: boolean;
  ms: number;
  results: number;
  error?: string;
}

export interface WebSearchResult {
  query: string;
  provider: string;
  results: SearchResult[];
  tookMs: number;
  attempts: ProviderAttempt[];
}

export interface WebSearchOptions {
  provider?: WebSearchProvider;
  limit?: number;
  timeoutMs?: number;
  tavilyApiKey?: string;
  fetchImpl?: typeof fetch;
  /** auto 模式的候选顺序，默认 ["tavily","bing","duckduckgo"] */
  order?: Exclude<WebSearchProvider, "auto">[];
}

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const DEFAULT_ORDER: Exclude<WebSearchProvider, "auto">[] = ["tavily", "so360", "bing", "duckduckgo"];

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  middot: "·",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  laquo: "«",
  raquo: "»",
};

/** HTML 实体还原（命名实体查表 + 数字实体） */
export function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z][a-z0-9]*);/gi, (whole, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? whole);
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

/** 去标签 + 还原实体 + 折叠空白 */
export function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** DuckDuckGo 的结果链接是 //duckduckgo.com/l/?uddg=<encoded>，这里还原成真实地址 */
export function unwrapDuckDuckGoLink(href: string): string {
  const raw = href.startsWith("//") ? `https:${href}` : href;
  try {
    const url = new URL(raw, "https://duckduckgo.com");
    const target = url.searchParams.get("uddg");
    return target ? decodeURIComponent(target) : url.toString();
  } catch {
    return href;
  }
}

/** 解析 duckduckgo html 结果页 */
export function parseDuckDuckGo(html: string): SearchResult[] {
  const anchors = [...html.matchAll(/<a\b([^>]*class="[^"]*result__a[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi)];
  const snippets = [...html.matchAll(/<a\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)];

  const results: SearchResult[] = [];
  anchors.forEach((match, index) => {
    const attrs = match[1] ?? "";
    const href = /href="([^"]*)"/i.exec(attrs)?.[1] ?? "";
    const title = stripTags(match[2] ?? "");
    if (!href || !title) return;
    const url = unwrapDuckDuckGoLink(href);
    if (!/^https?:\/\//i.test(url)) return;
    results.push({
      title,
      url,
      snippet: stripTags(snippets[index]?.[1] ?? ""),
    });
  });
  return results;
}

/** 解析 bing 结果页（cn.bing.com/search 服务端渲染的 b_algo 块） */
export function parseBing(html: string): SearchResult[] {
  const blocks = html.split(/<li class="b_algo"/i).slice(1);
  const results: SearchResult[] = [];
  for (const block of blocks) {
    const anchor = /<h2[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!anchor) continue;
    const url = decodeEntities(anchor[1] ?? "");
    const title = stripTags(anchor[2] ?? "");
    if (!/^https?:\/\//i.test(url) || !title) continue;
    const paras = [...block.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)];
    const snippet = paras.map((m) => stripTags(m[1] ?? "")).find((t) => t.length > 20)?.slice(0, 240) ?? "";
    results.push({ title, url, snippet });
  }
  return results;
}

/** 解析 360 搜索结果页（www.so.com/s 的 res-list 块；标题 a 上带 data-mdurl 真实地址） */
export function parseSo360(html: string): SearchResult[] {
  const blocks = html.split(/<li class="res-list/i).slice(1);
  const results: SearchResult[] = [];
  for (const block of blocks) {
    const anchor = /<h3[^>]*class="res-title[^"]*"[^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/i.exec(block);
    if (!anchor) continue;
    const attrs = anchor[1] ?? "";
    const real = /data-mdurl="([^"]+)"/i.exec(attrs)?.[1];
    const href = /href="([^"]+)"/i.exec(attrs)?.[1];
    const url = decodeEntities(real ?? href ?? "");
    const title = stripTags(anchor[2] ?? "");
    if (!/^https?:\/\//i.test(url) || !title) continue;
    // 过滤 360 自家的中间页 / 站内链接
    try {
      if (/(^|\.)so\.com$/i.test(new URL(url).hostname)) continue;
    } catch {
      continue;
    }
    const snippet =
      /<span class="res-list-summary"[^>]*>([\s\S]*?)<\/span>/i.exec(block)?.[1] ??
      /<p class="res-desc"[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1] ??
      /<div class="res-comm-con"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1] ??
      "";
    results.push({ title, url, snippet: stripTags(snippet).slice(0, 240) });
  }
  return results;
}

/** 解析 360 移动版结果页（m.so.com 的 g-card res-list 块；data-pcurl 是真实地址） */
export function parseSo360Mobile(html: string): SearchResult[] {
  const blocks = html.split(/class="[^"]*g-card res-list/i).slice(1);
  const results: SearchResult[] = [];
  for (const block of blocks) {
    const titleMatch = /<h3[^>]*class="[^"]*res-title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i.exec(block);
    if (!titleMatch) continue;
    const title = stripTags(titleMatch[1] ?? "");
    if (!title) continue;
    const real = /data-pcurl="([^"]+)"/i.exec(block)?.[1];
    const jump = /href="([^"]*\/jump\?u=[^"]+)"/i.exec(block)?.[1];
    let url = decodeEntities(real ?? "");
    if (!url && jump) {
      const m = /[?&]u=([^&]+)/i.exec(decodeEntities(jump));
      if (m) url = decodeURIComponent(m[1] ?? "");
    }
    if (!/^https?:\/\//i.test(url)) continue;
    try {
      if (/(^|\.)so\.com$/i.test(new URL(url).hostname)) continue;
    } catch {
      continue;
    }
    const snippet =
      /<p[^>]*class="[^"]*summary[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1] ??
      /<div[^>]*class="[^"]*summary[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1] ??
      "";
    results.push({ title, url, snippet: stripTags(snippet).slice(0, 240) });
  }
  return results;
}

/** 解析 tavily 的 JSON 返回 */
export function parseTavily(payload: unknown): SearchResult[] {
  const list = (payload as { results?: unknown })?.results;
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => {
      const row = item as { title?: unknown; url?: unknown; content?: unknown };
      return {
        title: String(row.title ?? "").trim(),
        url: String(row.url ?? "").trim(),
        snippet: String(row.content ?? "").replace(/\s+/g, " ").trim(),
      };
    })
    .filter((r) => r.title && /^https?:\/\//i.test(r.url));
}

function normalize(results: SearchResult[], limit: number): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of results) {
    const key = r.url.replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

async function getHtml(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  ua: string = UA,
): Promise<string> {
  const response = await fetchImpl(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "user-agent": ua,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

async function runProvider(
  provider: Exclude<WebSearchProvider, "auto">,
  query: string,
  options: Required<Pick<WebSearchOptions, "limit" | "timeoutMs">> & {
    tavilyApiKey?: string;
    fetchImpl: typeof fetch;
  },
): Promise<SearchResult[]> {
  if (provider === "tavily") {
    if (!options.tavilyApiKey) throw new Error("缺少 TAVILY_API_KEY");
    const response = await options.fetchImpl("https://api.tavily.com/search", {
      method: "POST",
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: options.tavilyApiKey,
        query,
        max_results: options.limit,
        search_depth: "basic",
        include_answer: false,
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return parseTavily(await response.json());
  }

  if (provider === "so360") {
    // PC 版常被限流（302 到验证页），失败或空结果时自动切移动版 m.so.com
    let results: SearchResult[] = [];
    try {
      const html = await getHtml(
        `https://www.so.com/s?q=${encodeURIComponent(query)}`,
        options.timeoutMs,
        options.fetchImpl,
      );
      results = parseSo360(html);
    } catch {
      results = [];
    }
    if (results.length === 0) {
      const mobileHtml = await getHtml(
        `https://m.so.com/s?q=${encodeURIComponent(query)}`,
        options.timeoutMs,
        options.fetchImpl,
        MOBILE_UA,
      );
      results = parseSo360Mobile(mobileHtml);
    }
    return results;
  }

  if (provider === "duckduckgo") {
    const html = await getHtml(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      options.timeoutMs,
      options.fetchImpl,
    );
    return parseDuckDuckGo(html);
  }

  const html = await getHtml(
    `https://cn.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN`,
    options.timeoutMs,
    options.fetchImpl,
  );
  return parseBing(html);
}

/** 主入口：按 provider / auto 顺序搜索，返回首个非空结果集 */
export async function webSearch(query: string, options: WebSearchOptions = {}): Promise<WebSearchResult> {
  const trimmed = query.trim();
  if (!trimmed) throw new Error("query 不能为空");

  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(options.limit ?? DEFAULT_LIMIT)));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const provider = options.provider ?? "auto";
  const candidates: Exclude<WebSearchProvider, "auto">[] =
    provider === "auto" ? (options.order ?? DEFAULT_ORDER) : [provider];

  const startedAt = Date.now();
  const attempts: ProviderAttempt[] = [];

  for (const candidate of candidates) {
    const t0 = Date.now();
    try {
      const raw = await runProvider(candidate, trimmed, {
        limit,
        timeoutMs,
        tavilyApiKey: options.tavilyApiKey,
        fetchImpl,
      });
      const results = normalize(raw, limit);
      attempts.push({ provider: candidate, ok: results.length > 0, ms: Date.now() - t0, results: results.length });
      if (results.length > 0) {
        return { query: trimmed, provider: candidate, results, tookMs: Date.now() - startedAt, attempts };
      }
      const last = attempts[attempts.length - 1];
      if (last) last.error = "no results";
    } catch (error) {
      attempts.push({
        provider: candidate,
        ok: false,
        ms: Date.now() - t0,
        results: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const detail = attempts.map((a) => `${a.provider}(${a.error ?? "empty"}, ${a.ms}ms)`).join("; ");
  throw new Error(`websearch 全部后端失败：${detail}`);
}

/** 工具封装：输出给模型的文本形态 */
export const webSearchTool: ToolDefinition = {
  name: "websearch",
  description: "联网搜索，参数 query（必填）、limit(1-10)、provider(auto|tavily|so360|bing|duckduckgo)",
  async run(args) {
    const query = String(args.query ?? "");
    const limit = Number(args.limit ?? DEFAULT_LIMIT);
    const provider = String(args.provider ?? "auto") as WebSearchProvider;

    const result = await webSearch(query, {
      limit: Number.isFinite(limit) ? limit : DEFAULT_LIMIT,
      provider,
      tavilyApiKey: process.env.TAVILY_API_KEY,
      order: process.env.TAVILY_API_KEY ? undefined : ["so360", "bing", "duckduckgo"] as Exclude<WebSearchProvider, "auto">[],
    });

    const head = `provider: ${result.provider} · ${result.results.length} 条 · ${result.tookMs}ms`;
    const trail =
      result.attempts.length > 1
        ? `attempts: ${result.attempts.map((a) => `${a.provider}:${a.ok ? "ok" : a.error ?? "empty"}`).join(" → ")}`
        : "";
    const body = result.results.map(
      (r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`,
    );

    return [head, trail, "", ...body].filter((line, i) => line !== "" || i === 2).join("\n");
  },
};

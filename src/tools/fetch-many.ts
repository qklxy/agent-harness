/**
 * 工具：fetch_many —— 并发抓取多个 URL，带并发上限与失败收敛。
 * 复用 fetchUrl，不引并发库：固定数量 worker + 共享游标即可。
 */
import type { ToolDefinition } from "./index.js";
import { fetchUrl } from "./fetch-url.js";

const DEFAULT_CONCURRENCY = 3;
const MAX_BATCH = 20;

export interface FetchManyItem {
  url: string;
  ok: boolean;
  status?: number;
  bytes?: number;
  text?: string;
  error?: string;
}

export interface FetchManyOptions {
  concurrency?: number;
  maxChars?: number;
  timeoutMs?: number;
}

/** 结果顺序与入参 urls 严格一致，单个失败不影响其余项。 */
export async function fetchMany(urls: string[], options: FetchManyOptions = {}): Promise<FetchManyItem[]> {
  if (urls.length === 0) return [];

  const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, urls.length));
  const maxChars = options.maxChars ?? 1200;
  const results: FetchManyItem[] = new Array<FetchManyItem>(urls.length).fill({ url: "", ok: false });
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= urls.length) return;

      const url = urls[index] as string;
      try {
        const page = await fetchUrl(url, { timeoutMs: options.timeoutMs });
        results[index] = {
          url,
          ok: true,
          status: page.status,
          bytes: page.bytes,
          text: page.text.length > maxChars ? `${page.text.slice(0, maxChars)}...[truncated]` : page.text,
        };
      } catch (error) {
        results[index] = { url, ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

export const fetchManyTool: ToolDefinition = {
  name: "fetch_many",
  description: "并发抓取多个页面，参数 urls 数组、可选 concurrency 与 maxChars",
  async run(args) {
    const raw = args.urls;
    const urls = Array.isArray(raw) ? raw.map((item) => String(item).trim()).filter(Boolean) : [];
    if (urls.length === 0) throw new Error("urls 必须是非空字符串数组");
    if (urls.length > MAX_BATCH) throw new Error(`单次最多抓取 ${MAX_BATCH} 个 url，收到 ${urls.length} 个`);

    const concurrency = Number(args.concurrency ?? DEFAULT_CONCURRENCY);
    const maxChars = Number(args.maxChars ?? 1200);

    const items = await fetchMany(urls, {
      concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : DEFAULT_CONCURRENCY,
      maxChars: Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 1200,
    });

    const okCount = items.filter((item) => item.ok).length;
    const header = `fetched ${items.length} urls, ok=${okCount}, failed=${items.length - okCount}`;
    const lines = items.map((item) =>
      item.ok
        ? `[ok] ${item.url} status=${item.status} bytes=${item.bytes}\n${item.text ?? ""}`
        : `[fail] ${item.url} ${item.error ?? "unknown error"}`,
    );

    return [header, "", ...lines].join("\n\n");
  },
};

/**
 * 工具：extract_links —— 从已抓取的 HTML 里抽链接，按 baseUrl 补全相对地址并去重。
 * 与 fetch_url 组合使用：fetch_url 拿正文，extract_links 拿下一步该爬的地址。
 */
import type { ToolDefinition } from "./index.js";

const ANCHOR_RE = /<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
const MAX_LINKS = 30;

export interface ExtractedLink {
  href: string;
  text: string;
}

export interface ExtractLinksOptions {
  baseUrl?: string;
  limit?: number;
  /** 只保留 href 命中该正则的链接，例如 "^https://example\\.com" */
  pattern?: string;
}

/** 锚文本里的标签与实体先清干净，只留可读文字。 */
function anchorText(inner: string): string {
  return inner
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractLinks(html: string, options: ExtractLinksOptions = {}): ExtractedLink[] {
  const limit = options.limit ?? MAX_LINKS;
  const filter = options.pattern ? new RegExp(options.pattern) : null;
  const seen = new Set<string>();
  const links: ExtractedLink[] = [];

  for (const match of html.matchAll(ANCHOR_RE)) {
    const rawHref = (match[1] ?? "").trim();
    if (!rawHref || rawHref.startsWith("#") || /^(javascript|mailto|tel|data):/i.test(rawHref)) {
      continue;
    }

    let href = rawHref;
    if (options.baseUrl) {
      try {
        href = new URL(rawHref, options.baseUrl).toString();
      } catch {
        continue;
      }
    }

    if (filter && !filter.test(href)) continue;
    if (seen.has(href)) continue;

    seen.add(href);
    links.push({ href, text: anchorText(match[2] ?? "") });
    if (links.length >= limit) break;
  }

  return links;
}

export const extractLinksTool: ToolDefinition = {
  name: "extract_links",
  description: "从 html 中抽取链接，参数 html、可选 baseUrl/limit/pattern",
  run(args) {
    const html = String(args.html ?? "");
    if (!html.trim()) throw new Error("html 不能为空");

    const limit = Number(args.limit ?? MAX_LINKS);
    const links = extractLinks(html, {
      baseUrl: args.baseUrl ? String(args.baseUrl) : undefined,
      limit: Number.isFinite(limit) && limit > 0 ? limit : MAX_LINKS,
      pattern: args.pattern ? String(args.pattern) : undefined,
    });

    if (links.length === 0) return "no links found";
    return links.map((link, index) => `${index + 1}. ${link.text || "(no text)"} -> ${link.href}`).join("\n");
  },
};

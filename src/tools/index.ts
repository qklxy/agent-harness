/**
 * 工具层：agent 可调用的能力注册表。
 * agent-loop 按模型回复中给出的工具名查找并执行，结果回灌会话。
 */
import { fetchUrlTool } from "./fetch-url.js";
import { extractLinksTool } from "./extract-links.js";
import { fetchManyTool } from "./fetch-many.js";
import { webSearchTool } from "./websearch.js";
import { firecrawlTool } from "./firecrawl.js";

export interface ToolDefinition {
  name: string;
  description: string;
  run(args: Record<string, unknown>): Promise<string> | string;
}

export interface ToolResult {
  name: string;
  ok: boolean;
  output: string;
}

/** 工具注册表 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /** 执行工具；未知工具与执行异常都收敛为 ok:false，不向上抛 */
  async invoke(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { name, ok: false, output: `unknown tool: ${name}` };
    }
    try {
      return { name, ok: true, output: await tool.run(args) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { name, ok: false, output: message };
    }
  }
}

/** 内置工具：回显文本，用于链路自检 */
export const echoTool: ToolDefinition = {
  name: "echo",
  description: "回显 args.text",
  run: (args) => String(args.text ?? ""),
};

export { firecrawlScrape, firecrawlSearch, firecrawlTool } from "./firecrawl.js";
export type { FirecrawlSearchItem } from "./firecrawl.js";
export { fetchUrl, htmlToText, fetchUrlTool } from "./fetch-url.js";
export type { FetchUrlOptions, FetchUrlResult } from "./fetch-url.js";
export { extractLinks, extractLinksTool } from "./extract-links.js";
export type { ExtractedLink, ExtractLinksOptions } from "./extract-links.js";
export { fetchMany, fetchManyTool } from "./fetch-many.js";
export type { FetchManyItem, FetchManyOptions } from "./fetch-many.js";
export {
  decodeEntities,
  parseBing,
  parseDuckDuckGo,
  parseTavily,
  unwrapDuckDuckGoLink,
  webSearch,
  webSearchTool,
} from "./websearch.js";
export type {
  ProviderAttempt,
  SearchResult,
  WebSearchOptions,
  WebSearchProvider,
  WebSearchResult,
} from "./websearch.js";

/**
 * 默认工具集：echo + fetch_url + extract_links + fetch_many + websearch + firecrawl。
 * 注意：TUI / preset 走的是 PluginManager 注入，不复用这里的全量注册。
 */
export function createDefaultRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(echoTool)
    .register(fetchUrlTool)
    .register(extractLinksTool)
    .register(fetchManyTool)
    .register(webSearchTool)
    .register(firecrawlTool);
}

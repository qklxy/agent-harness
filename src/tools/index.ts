/**
 * 工具层：agent 可调用的能力注册表。
 * agent-loop 按模型回复中给出的工具名查找并执行，结果回灌会话。
 */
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

  /** 执行工具；未知工具与执行异常都收敛为 ok:false 的结果，不向上抛 */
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

import { fetchUrlTool } from "./fetch-url.js";
import { extractLinksTool } from "./extract-links.js";
import { fetchManyTool } from "./fetch-many.js";

export { fetchUrl, htmlToText } from "./fetch-url.js";
export type { FetchUrlOptions, FetchUrlResult } from "./fetch-url.js";
export { extractLinks, extractLinksTool } from "./extract-links.js";
export type { ExtractedLink, ExtractLinksOptions } from "./extract-links.js";
export { fetchMany, fetchManyTool } from "./fetch-many.js";
export type { FetchManyItem, FetchManyOptions } from "./fetch-many.js";

/**
 * 默认工具集：echo（链路自检）+ fetch_url（抓单页）+ extract_links（抽下一步地址）
 * + fetch_many（并发抓一批，带并发上限与失败收敛）。
 */
export function createDefaultRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(echoTool)
    .register(fetchUrlTool)
    .register(extractLinksTool)
    .register(fetchManyTool);
}

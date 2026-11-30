/**
 * preset / 插件模型。
 *
 * 参照 dsh 源码里 preset 的组织方式：preset 本身不写代码，只声明「这次启用了哪些插件」，
 * 插件才是能力的载体（一组工具 + 依赖声明）。运行时由 PluginManager 把 preset 展开成
 * 确定的插件序列，再把插件产出的工具注入 ToolRegistry —— 于是「换一个 preset 就是换一套能力」，
 * agent 循环本身完全不用改。
 */
import type { ToolDefinition } from "../../tools/index.js";

/** 插件：一组工具的提供者；requires 声明它建立在哪些插件之上 */
export interface Plugin {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  /** 依赖的插件 id，激活时先展开依赖 */
  readonly requires?: readonly string[];
  /** 惰性产出工具，避免未启用的插件也被实例化 */
  tools(): ToolDefinition[];
}

/** preset：一次任务形态的完整声明 */
export interface Preset {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly model: string;
  readonly systemPrompt: string;
  /** 启用的插件 id 列表（顺序决定展示顺序，执行顺序由依赖决定） */
  readonly plugins: readonly string[];
  readonly maxSteps?: number;
}

/** 激活结果：可审计 —— 谁被展开、按什么顺序、最终有哪些工具 */
export interface Activation {
  readonly preset: Preset;
  readonly plugins: readonly Plugin[];
  readonly order: readonly string[];
  readonly toolNames: readonly string[];
  readonly registry: import("../../tools/index.js").ToolRegistry;
}

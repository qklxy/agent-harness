/**
 * PluginManager：注册插件、展开 preset、把工具注入注册表。
 *
 * 三条不变量：
 *   1. preset 里写了未注册的插件 id → 直接报错，不做静默降级（配置错误要早暴露）
 *   2. 依赖按拓扑序展开，同一插件只激活一次；出现环 → 报错并打印路径
 *   3. 两个插件提供同名工具 → 报错，避免「谁覆盖了谁」这种难查的问题
 */
import { ToolRegistry } from "../../tools/index.js";
import type { AgentSpec } from "../../agent/index.js";
import type { Activation, Plugin, Preset } from "./types.js";

export class PluginManager {
  private readonly plugins = new Map<string, Plugin>();

  register(...plugins: Plugin[]): this {
    for (const plugin of plugins) {
      if (!plugin.id) throw new Error("plugin.id 不能为空");
      if (this.plugins.has(plugin.id)) {
        throw new Error(`插件重复注册：${plugin.id}`);
      }
      this.plugins.set(plugin.id, plugin);
    }
    return this;
  }

  get(id: string): Plugin | undefined {
    return this.plugins.get(id);
  }

  list(): Plugin[] {
    return [...this.plugins.values()];
  }

  /** 把 preset 的插件列表展开成「依赖优先」的插件序列 */
  resolve(preset: Preset): Plugin[] {
    const ordered: Plugin[] = [];
    const done = new Set<string>();
    const visiting: string[] = [];

    const visit = (id: string): void => {
      if (done.has(id)) return;
      const loopAt = visiting.indexOf(id);
      if (loopAt >= 0) {
        throw new Error(`插件循环依赖：${[...visiting.slice(loopAt), id].join(" -> ")}`);
      }
      const plugin = this.plugins.get(id);
      if (!plugin) {
        throw new Error(`preset ${preset.id} 引用了未注册的插件：${id}`);
      }
      visiting.push(id);
      for (const dep of plugin.requires ?? []) visit(dep);
      visiting.pop();
      done.add(id);
      ordered.push(plugin);
    };

    for (const id of preset.plugins) visit(id);
    return ordered;
  }

  /** 激活 preset：展开插件 → 收集工具 → 建注册表 */
  activate(preset: Preset): Activation {
    const plugins = this.resolve(preset);
    const registry = new ToolRegistry();
    const owners = new Map<string, string>();

    for (const plugin of plugins) {
      for (const tool of plugin.tools()) {
        const owner = owners.get(tool.name);
        if (owner) {
          throw new Error(`工具 ${tool.name} 同时由插件 ${owner} 与 ${plugin.id} 提供`);
        }
        owners.set(tool.name, plugin.id);
        registry.register(tool);
      }
    }

    return {
      preset,
      plugins,
      order: plugins.map((p) => p.id),
      toolNames: registry.list().map((t) => t.name),
      registry,
    };
  }

  /** 从 preset 直接得到 agent 规格；preset 才是唯一的能力来源 */
  createAgent(preset: Preset, overrides: Partial<AgentSpec> = {}): AgentSpec {
    const activation = this.activate(preset);
    return {
      id: overrides.id ?? `agent-${preset.id}`,
      model: overrides.model ?? preset.model,
      system: overrides.system ?? preset.systemPrompt,
      maxSteps: overrides.maxSteps ?? preset.maxSteps ?? 4,
      tools: activation.registry,
    };
  }
}

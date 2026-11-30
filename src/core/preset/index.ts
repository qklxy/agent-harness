/** preset 插件管理：preset 声明 → 插件拓扑展开 → 工具注入注册表 */
export * from "./types.js";
export { PluginManager } from "./plugin-manager.js";
export {
  PRESETS,
  builtinPlugins,
  crawlPlugin,
  echoPlugin,
  fetchPlugin,
  findPreset,
  searchPlugin,
  systemPromptFor,
} from "./presets.js";

import { PluginManager } from "./plugin-manager.js";
import { builtinPlugins } from "./presets.js";

/** 装好全部内置插件的 manager，TUI / CLI 从这里起步 */
export function createDefaultPluginManager(): PluginManager {
  return new PluginManager().register(...builtinPlugins());
}

/**
 * preset / 插件管理测试：依赖展开、环检测、重复工具、未知插件、agent 装配。
 */
import assert from "node:assert/strict";
import { PluginManager } from "../src/core/preset/plugin-manager.js";
import { PRESETS, findPreset, systemPromptFor } from "../src/core/preset/presets.js";
import { createDefaultPluginManager } from "../src/core/preset/index.js";
import type { Plugin, Preset } from "../src/core/preset/types.js";

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    throw error;
  }
}

function presetOf(id: string): Preset {
  return findPreset(id);
}

function fakePlugin(id: string, toolName: string, requires: string[] = []): Plugin {
  return {
    id,
    title: id,
    description: `${id} plugin`,
    requires,
    tools: () => [
      {
        name: toolName,
        description: toolName,
        run: () => `ran ${toolName}`,
      },
    ],
  };
}

console.log("preset / plugin-manager");

check("research preset 注入 websearch + fetch_url", () => {
  const manager = createDefaultPluginManager();
  const activation = manager.activate(presetOf("research"));
  assert.deepEqual(activation.toolNames.sort(), ["fetch_url", "websearch"]);
  assert.deepEqual(activation.order, ["search", "fetch"]);
});

check("crawl preset 只写 crawl，依赖 fetch 被自动展开", () => {
  const manager = createDefaultPluginManager();
  const activation = manager.activate(presetOf("crawl"));
  assert.deepEqual(activation.order, ["fetch", "crawl"]);
  assert.deepEqual(activation.toolNames.sort(), ["extract_links", "fetch_many", "fetch_url"]);
});

check("all preset 去重后工具不重复注册", () => {
  const manager = createDefaultPluginManager();
  const activation = manager.activate(presetOf("all"));
  assert.equal(new Set(activation.toolNames).size, activation.toolNames.length);
  assert.ok(activation.toolNames.includes("fetch_url"));
  assert.ok(activation.toolNames.includes("websearch"));
});

check("未知插件直接报错，不静默降级", () => {
  const manager = createDefaultPluginManager();
  const broken: Preset = { ...presetOf("research"), plugins: ["nope"] };
  assert.throws(() => manager.activate(broken), /未注册的插件/);
});

check("循环依赖报错并给出路径", () => {
  const manager = new PluginManager();
  const a: Plugin = { id: "a", title: "a", description: "", requires: ["b"], tools: () => [] };
  const b: Plugin = { id: "b", title: "b", description: "", requires: ["a"], tools: () => [] };
  manager.register(a, b);
  const preset: Preset = { ...presetOf("basic"), plugins: ["a"] };
  assert.throws(() => manager.resolve(preset), /循环依赖/);
});

check("同名工具冲突报错", () => {
  const manager = new PluginManager().register(fakePlugin("p1", "dup"), fakePlugin("p2", "dup"));
  const preset: Preset = { ...presetOf("basic"), plugins: ["p1", "p2"] };
  assert.throws(() => manager.activate(preset), /同时由插件/);
});

check("重复注册插件 id 报错", () => {
  const manager = new PluginManager().register(fakePlugin("x", "x1"));
  assert.throws(() => manager.register(fakePlugin("x", "x2")), /重复注册/);
});

check("createAgent 从 preset 取 maxSteps 与工具集", () => {
  const manager = createDefaultPluginManager();
  const agent = manager.createAgent(presetOf("research"));
  assert.equal(agent.maxSteps, 5);
  assert.equal(agent.model, "deepseek-chat");
  assert.ok(agent.tools.has("websearch"));
  assert.equal(agent.tools.has("fetch_many"), false);
});

check("preset 清单与 systemPrompt 一致性", () => {
  for (const preset of PRESETS) {
    assert.ok(preset.systemPrompt.includes("TOOL:"));
    const names = preset.plugins.flatMap((id) => manager(id)).filter(Boolean);
    assert.ok(names.length >= preset.plugins.length);
  }
  assert.match(systemPromptFor(["websearch"]), /websearch/);
});

function manager(id: string): string[] {
  const builtin = createDefaultPluginManager();
  const plugin = builtin.get(id);
  return plugin ? plugin.tools().map((t) => t.name) : [];
}

console.log(`\npreset: ${passed} passed`);

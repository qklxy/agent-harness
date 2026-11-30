# agent-harness

一个分层的最小 Agent 运行骨架：**会话管理 + LLM 服务接入 + 工具层 + preset 插件 + 主循环 + TUI**。
纯 TypeScript，**零运行时依赖**，`tsc --noEmit` 零错误，6 套测试全绿。

![tests](https://img.shields.io/badge/tests-6%20suites%20passing-brightgreen)
![typescript](https://img.shields.io/badge/TypeScript-5.5-3178c6?logo=typescript&logoColor=white)
![node](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![license](https://img.shields.io/badge/license-MIT-blue)

## 它解决什么问题

Agent 框架真正难的部分不是「调一次模型」，而是六件事：

1. **会话怎么存**——消息、工具调用历史、可 fork 的快照、回复链；
2. **服务怎么接**——流式响应的增量解析、超时、重试与退避；
3. **工具怎么给**——注册表、参数校验、异常收敛成结构化结果而不是往上抛；
4. **能力怎么配**——preset 声明启用哪些插件，插件按依赖展开后注入工具；
5. **循环怎么转**——模型吐工具指令 → 执行 → 结果回灌 → 直到收敛或触顶；
6. **人怎么用**——一个终端 UI，输入问题就能看到工具调用与最终答复。

这个仓库把六件事拆成互相不认识的层，每层只依赖下面一层，可以单独测试、单独替换。
LLM 只依赖一个 `LlmService` 接口，所以换成任意兼容 OpenAI Chat Completions 的端点都不用改业务代码。

## 架构

```mermaid
flowchart TD
  U[用户] --> TUI[tui<br/>全屏终端界面]
  TUI -->|提问 / 事件| A[agent-loop<br/>主循环]
  TUI -->|换能力| P[core/preset<br/>preset + PluginManager]
  P -->|注入| T[tools<br/>工具注册表]
  A -->|取工具| T
  A -->|读会话| S[core/session<br/>会话模型]
  A -->|请求模型| L[llm<br/>LlmService 接口]
  L --> C[codex-client<br/>SSE + 重试]
  C --> S2[sse<br/>增量解析器]
  T --> F1[fetch_url]
  T --> F2[extract_links]
  T --> F3[fetch_many]
  T --> F4[websearch]
  A --> G[agent<br/>AgentSpec 定义]
```

## 模块职责

| 目录 | 职责 | 关键文件 |
|---|---|---|
| `src/core/session/` | 会话模型：消息、工具历史、fork 快照、回复链 | `types.ts` `fork.ts` `tool-history.ts` `reply.ts` |
| `src/core/preset/` | preset 声明 → 插件拓扑展开 → 工具注入 | `types.ts` `plugin-manager.ts` `presets.ts` |
| `src/llm/` | LLM 服务接入：SSE 增量解析、客户端、超时重试 | `sse.ts` `codex-client.ts` |
| `src/tools/` | 工具层：注册表 + 抓取 / 搜索工具 | `index.ts` `fetch-url.ts` `extract-links.ts` `fetch-many.ts` `websearch.ts` |
| `src/agent/` | Agent 定义与工厂 | `index.ts` |
| `src/agent-loop/` | 主循环：解析工具指令、执行、回灌、收敛判定 | `index.ts` |
| `src/tui/` | 全屏 TUI：布局、折行、协议适配、交互 | `app.ts` `layout.ts` `llm-adapter.ts` |

## 工具层

| 工具 | 作用 | 参数 |
|---|---|---|
| `echo` | 回显文本，用于链路自检 | `text` |
| `fetch_url` | 抓单页，返回正文或原始 HTML | `url`、`maxChars`、`format=text\|html` |
| `extract_links` | 从 HTML 抽链接：补全相对地址、去重、过滤伪协议 | `html`、`baseUrl`、`limit`、`pattern` |
| `fetch_many` | 并发抓一批，带并发上限与失败收敛 | `urls`、`concurrency`、`maxChars` |
| `websearch` | 联网搜索，三后端可插拔、自动降级 | `query`、`limit=1..10`、`provider=auto\|tavily\|duckduckgo\|bing` |

### websearch 的三个后端

| 后端 | 是否需要 key | 说明 |
|---|---|---|
| `tavily` | 需要 `TAVILY_API_KEY` | agent 专用搜索 API，返回结构化 JSON |
| `bing` | 不需要 | 抓 `cn.bing.com/search` 的 `b_algo` 块 |
| `duckduckgo` | 不需要 | 抓 `html.duckduckgo.com/html`，需还原 `uddg` 跳转 |

`auto` 模式按 **tavily → bing → duckduckgo** 依次尝试，第一个返回非空结果的胜出，
并把每次尝试的耗时与失败原因记进 `attempts`。顺序不是拍脑袋定的：实测校园网里
`duckduckgo` 8/8 超时（连接被重置），放在最后可以避免每次搜索都白等一个超时。

```console
$ npm run cli -- search "Python 3.13 新特性"
provider: bing · 5 条 · 504ms
attempts: tavily:缺少 TAVILY_API_KEY → bing:ok

1. Python 3.13 有什么新变化 — Python 3.16.0a2 文档
   https://docs.python.org/zh-cn/dev/whatsnew/3.13.html
   本文介绍了 Python 3.13 相比 3.12 增加的新特性……
```

## preset 与插件管理

参考 dsh 源码里 preset 的组织方式：**preset 不写代码，只声明启用哪些插件**；插件才是能力的载体
（一组工具 + `requires` 依赖声明）。`PluginManager` 负责把 preset 展开成确定的插件序列，
再把插件产出的工具注入 `ToolRegistry`。所以「换一个 preset 就是换一套能力」，主循环一行都不用改。

```ts
export const crawlPlugin: Plugin = {
  id: "crawl",
  title: "爬取",
  description: "抽链接 + 并发批量抓取",
  requires: ["fetch"],                      // 依赖 fetch 插件
  tools: () => [extractLinksTool, fetchManyTool],
};
```

三条不变量（都有测试覆盖）：

- preset 里写了未注册的插件 → **直接报错**，不静默降级；
- 依赖按拓扑序展开，同一插件只激活一次；出现环 → 报错并打印路径；
- 两个插件提供同名工具 → 报错，避免「谁覆盖了谁」。

| preset | 插件 | 注入的工具 |
|---|---|---|
| `basic` | echo | `echo` |
| `research` | search → fetch | `websearch` `fetch_url` |
| `crawl` | fetch → crawl | `fetch_url` `extract_links` `fetch_many` |
| `all` | echo search crawl | 全部 5 个 |

注意 `crawl` preset 只写了 `["crawl"]`，`fetch` 是被 `requires` 自动展开的。

```console
$ npm run cli -- presets
basic      最小链路
           插件: echo
           工具: echo
           步数上限: 2
research   联网研究
           插件: search → fetch
           工具: websearch / fetch_url
           步数上限: 5
```

## TUI

### 命令行聊天（chat）

`npm run chat` 是普通滚动终端里的多轮聊天入口（非全屏），适合演示与答辩：

```bash
npm run chat                          # 交互式，多轮记忆
npm run chat "搜索 Python 3.13 新特性"  # 启动即回答一个问题
npm run chat --preset crawler          # 切换 preset
```

每轮回答会实时打印工具调用（`⚙ websearch ✓` → `⚙ fetch_url ✓`），最终回复带来源链接；
内置 `/preset` `/tools` `/reset` `/help`，`exit` 退出。会话在同一进程内跨问题保持，
适合现场连续追问。stdin 非 TTY（管道）也可用，便于脚本化演示。

`npm run tui` 进入全屏界面：顶部标题栏、中间对话流、底部状态栏与输入行。
不依赖 ink / blessed，全部用 ANSI 转义序列手写；中文按「显示宽度 2 列」折行，所以不会错位。

交互：`Enter` 发送、`Ctrl+C` 退出、`Ctrl+L` 清屏、`↑/↓` 翻历史，
`/preset <id>` 换预设、`/tools` 看当前工具、`/help` 帮助。`--ask` 可在启动后自动提交一个问题。

![tui](docs/screenshots/tui-websearch.png)

上图这一轮的实际过程：模型先 `websearch`（bing 命中）→ 发现结果都是首页 → 再 `websearch` 换关键词
→ 仍不够 → 调 `fetch_url` 抓官方 `docs.python.org` 页面 → 基于正文给出三条新特性并附官方链接，
4 轮收敛。TUI 把每一次工具调用与结果摘要都打了出来。

## 快速开始

```bash
git clone <repo-url> && cd agent-harness
npm install

npm test              # 6 套测试（本地 mock，不依赖外网）
npm run demo          # 离线跑通 session → agent-loop → tools，不需要密钥
npm run cli -- tools  # 列出工具
npm run cli -- search "Python 3.13 新特性"
npm run chat          # 命令行多轮聊天（演示/答辩入口，需要 DEEPSEEK_API_KEY）
npm run tui           # 全屏 TUI（需要 DEEPSEEK_API_KEY）
npm run build         # 产出 dist/，含可执行 bin
```

TUI 的环境变量：

```bash
export DEEPSEEK_API_KEY=sk-...          # 或复用 ANTHROPIC_AUTH_TOKEN
export DEEPSEEK_MODEL=deepseek-chat     # 默认 deepseek-chat
export DEEPSEEK_BASE_URL=https://api.deepseek.com
export TAVILY_API_KEY=tvly-...          # 可选，配了就会优先用 tavily
```

## 测试

| 套件 | 覆盖点 |
|---|---|
| `test/session.test.ts` | 会话创建、追加消息、fork 快照一致性 |
| `test/agent-loop.test.ts` | 工具指令解析、单轮收敛、多轮、触顶停止（14 条断言） |
| `test/tools.test.ts` | HTML 转正文、链接抽取、抓取、并发批抓、注册表端到端（33 条断言） |
| `test/websearch.test.ts` | 三个后端的解析、去重截断、降级链路、全失败报错（9 条断言） |
| `test/preset.test.ts` | 依赖展开、环检测、同名工具冲突、未知插件、agent 装配（9 条断言） |
| `test/codex-client.test.ts` | SSE 分帧、重试与退避、错误响应（24 条断言） |

```console
$ npm test
session tests passed: s1 -> fork s2
agent-loop tests passed: steps=1/2/2/2 stop=max-steps
tools tests passed: fetch_url + extract_links + fetch_many, 4 tools registered
websearch: 9 passed
preset: 9 passed
codex-client tests passed
```

`websearch` 的测试全部通过注入 `fetchImpl` 造响应，**不打网络**——所以在 duckduckgo 不可达的校园网里也能跑。

## 设计取舍

- **零运行时依赖**：抓取用内置 `fetch`，SSE 自己逐行解析，并发用 worker 游标而非 `p-limit`，
  TUI 用 ANSI 转义而非 ink。依赖越少，越容易说清每一行的来处。
- **异常不外抛**：工具执行失败收敛成 `{ ok: false, output }`，主循环不会因为一个工具挂掉整轮。
- **超时与截断双保险**：`AbortSignal.timeout` 防挂死，`maxBytes`/`maxChars` 防单页吃爆内存。
- **重试只针对可恢复错误**：连接类错误才重试（2 次、300ms 起指数退避），4xx 直接返回。
- **协议适配在边界做**：harness 内部把工具结果记成 `role: "tool"`，而 OpenAI 兼容端点要求
  tool 消息带 `tool_call_id`；`ToolMessageAdapter` 把它改写成 user 角色的「观察」，
  内部会话模型不受影响。
- **配置错误要早暴露**：preset 引用了不存在的插件、两个插件抢同一个工具名，都在激活时抛错，
  而不是「少个工具悄悄跑」。

## 目录结构

```text
src/
├── core/session/     # 会话模型：消息、工具历史、fork、回复链
├── core/preset/      # preset 声明、插件管理、内置插件与预设
├── llm/              # LLM 接入：SSE 解析 + 客户端
├── tools/            # 工具层：echo / fetch_url / extract_links / fetch_many / websearch
├── tui/              # 全屏 TUI：布局折行、协议适配、交互循环
├── agent/            # AgentSpec 定义与工厂
├── agent-loop/       # 主循环：解析 → 执行 → 回灌 → 收敛
├── cli.ts            # 命令行入口（tools / search / presets / crawl / tui）
├── demo.ts           # 离线演示，不依赖网络与密钥
├── demo-websearch.ts # headless 冒烟：preset → 模型 → websearch → 回复
└── index.ts          # 对外桶导出
test/                 # 6 套测试，本地 mock
docs/screenshots/     # 运行截图
.github/workflows/    # CI：tsc --noEmit + npm test + build
```

## License

[MIT](LICENSE)

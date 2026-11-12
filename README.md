# agent-harness

一个分层的最小 Agent 运行骨架：**会话管理 + LLM 服务接入 + 工具层 + 主循环**。
纯 TypeScript，**零运行时依赖**，`tsc --noEmit` 零错误，4 套测试全绿。

![tests](https://img.shields.io/badge/tests-4%20suites%20passing-brightgreen)
![typescript](https://img.shields.io/badge/TypeScript-5.5-3178c6?logo=typescript&logoColor=white)
![node](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![license](https://img.shields.io/badge/license-MIT-blue)

## 它解决什么问题

Agent 框架真正难的部分不是「调一次模型」，而是四件事：

1. **会话怎么存**——消息、工具调用历史、可 fork 的快照、回复链；
2. **服务怎么接**——流式响应的增量解析、超时、重试与退避；
3. **工具怎么给**——注册表、参数校验、异常收敛成结构化结果而不是往上抛；
4. **循环怎么转**——模型吐工具指令 → 执行 → 结果回灌 → 直到收敛或触顶。

这个仓库把四件事拆成互相不认识的五层，每层只依赖下面一层，可以单独测试、单独替换。
LLM 只依赖一个 `LlmService` 接口，所以换成任意兼容 OpenAI Chat Completions 的端点都不用改业务代码。

## 架构

```mermaid
flowchart TD
  A[agent-loop<br/>主循环] -->|取工具| T[tools<br/>工具注册表]
  A -->|读会话| S[core/session<br/>会话模型]
  A -->|请求模型| L[llm<br/>LlmService 接口]
  L --> C[codex-client<br/>SSE + 重试]
  C --> S2[sse<br/>增量解析器]
  T --> F1[fetch_url]
  T --> F2[extract_links]
  T --> F3[fetch_many]
  A --> G[agent<br/>AgentSpec 定义]
```

## 模块职责

| 目录 | 职责 | 关键文件 |
|---|---|---|
| `src/core/session/` | 会话模型：消息、工具历史、fork 快照、回复链 | `types.ts` `fork.ts` `tool-history.ts` `reply.ts` |
| `src/llm/` | LLM 服务接入：SSE 增量解析、Codex 客户端、超时重试 | `sse.ts` `codex-client.ts` |
| `src/tools/` | 工具层：注册表 + 抓取类工具 | `index.ts` `fetch-url.ts` `extract-links.ts` `fetch-many.ts` |
| `src/agent/` | Agent 定义与工厂 | `index.ts` |
| `src/agent-loop/` | 主循环：解析工具指令、执行、回灌、收敛判定 | `index.ts` |

## 工具层

| 工具 | 作用 | 参数 |
|---|---|---|
| `echo` | 回显文本，用于链路自检 | `text` |
| `fetch_url` | 抓单页，返回正文或原始 HTML | `url`、`maxChars`、`format=text\|html` |
| `extract_links` | 从 HTML 抽链接：补全相对地址、去重、过滤伪协议 | `html`、`baseUrl`、`limit`、`pattern` |
| `fetch_many` | 并发抓一批，带并发上限与失败收敛 | `urls`、`concurrency`、`maxChars` |

`fetch_url → extract_links` 是天然的下一步组合：前者拿正文，后者决定接下来爬哪里；
`fetch_many` 负责放大吞吐，且**单点失败不会中断整批**，结果顺序与入参严格一致。

```console
$ npm run cli -- tools
已注册 4 个工具：
  echo           回显 args.text
  fetch_url      抓取 http(s) 页面，参数 url、可选 maxChars 与 format(text|html)
  extract_links  从 html 中抽取链接，参数 html、可选 baseUrl/limit/pattern
  fetch_many     并发抓取多个页面，参数 urls 数组、可选 concurrency 与 maxChars
```

## 快速开始

```bash
git clone <repo-url> && cd agent-harness
npm install

npm test              # 4 套测试（本地 mock server，不依赖外网）
npm run demo          # 离线跑通 session → agent-loop → tools 全链路，不需要密钥
npm run cli -- tools  # 列出工具
npm run cli -- crawl https://nodejs.org/en/about   # 抓页面 + 抽链接
npm run build         # 产出 dist/，含可执行 bin
```

## 测试

| 套件 | 覆盖点 |
|---|---|
| `test/session.test.ts` | 会话创建、追加消息、fork 快照一致性 |
| `test/agent-loop.test.ts` | 工具指令解析、单轮收敛、多轮、触顶停止（14 条断言） |
| `test/tools.test.ts` | HTML 转正文、链接抽取、抓取、并发批抓、注册表端到端（33 条断言） |
| `test/codex-client.test.ts` | SSE 分帧、重试与退避、错误响应（24 条断言） |

```console
$ npm test
session tests passed: s1 -> fork s2
agent-loop tests passed: steps=1/2/2/2 stop=max-steps
tools tests passed: fetch_url + extract_links + fetch_many, 4 tools registered
codex-client tests passed
```

工具层代码：

![tools](docs/screenshots/tools-fetch-url.png)

![extract-links](docs/screenshots/tools-extract-links.png)

测试全绿：

![tests](docs/screenshots/npm-test.png)

## 设计取舍

- **零运行时依赖**：抓取用内置 `fetch`，SSE 自己逐行解析，并发用 worker 游标而非 `p-limit`。
  依赖越少，越容易在评分和 review 时说清每一行的来处。
- **异常不外抛**：工具执行失败收敛成 `{ ok: false, output }`，主循环不会因为一个工具挂掉整轮。
- **超时与截断双保险**：`AbortSignal.timeout` 防挂死，`maxBytes`/`maxChars` 防单页吃爆内存。
- **重试只针对可恢复错误**：连接类错误才重试（2 次、300ms 起指数退避），4xx 直接返回。
- **接口隔离**：`LlmService` 只有 `complete()` 一个方法，测试里用 `ScriptedLlm` 就够，不需要打网络。

## 目录结构

```text
src/
├── core/session/     # 会话模型：消息、工具历史、fork、回复链
├── llm/              # LLM 接入：SSE 解析 + Codex 客户端
├── tools/            # 工具层：echo / fetch_url / extract_links / fetch_many
├── agent/            # AgentSpec 定义与工厂
├── agent-loop/       # 主循环：解析 → 执行 → 回灌 → 收敛
├── cli.ts            # 命令行入口（tools / crawl / --version）
├── demo.ts           # 离线演示，不依赖网络与密钥
└── index.ts          # 对外桶导出
test/                 # 4 套测试，本地 mock server
docs/screenshots/     # 运行截图
.github/workflows/    # CI：tsc --noEmit + npm test
```

## License

[MIT](LICENSE)

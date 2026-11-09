# core/session

会话模块：承载一次任务全生命周期的状态。

## 模块边界

- `types.ts` — Session / SessionMessage / ToolCall / 事件类型
- `index.ts` — createSession / appendMessage / recordToolCall
- `fork.ts` — 会话派生（fork），消息与工具历史做快照继承
- `reply.ts` — 回复准备（ReplyPreparation），只装配、不驱动
- `surface.ts` — SessionSurface，对外事件出口
- `request-header.ts` — 由会话状态推导 LLM 请求头
- `tool-history.ts` — 工具历史记录器；消息被裁剪时工具调用仍必须保留

## 设计说明

- 装配原则：会话记录、消息顺序和撤销收集不必在这里完成。
- 工具历史中的旧调用也用于当前不发送该工具变更消息的路由，这些会话会保留。

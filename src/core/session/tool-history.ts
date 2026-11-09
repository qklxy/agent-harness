import type { ToolCall, Session } from "./types.js";

/**
 * 工具历史记录器。
 * 关键约束：即使会话消息被裁剪（compaction / 剪裁），
 * 所有调用过但未提供结果回放路径的工具调用必须保留。
 */
export class ToolHistoryRecorder {
  private readonly calls: ToolCall[] = [];

  record(call: ToolCall): void {
    this.calls.push(call);
  }

  /** 导出全部工具调用（不受消息裁剪影响） */
  export(): ToolCall[] {
    return [...this.calls];
  }

  /** 绑定到会话：写入 session.toolHistory */
  attach(session: Session): void {
    session.toolHistory = this.export();
  }
}

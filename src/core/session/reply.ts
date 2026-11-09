import type { Session, SessionMessage } from "./types.js";

/** 一次待完成的回复：携带其准备的上下文（消息与工具历史） */
export interface ReplyPreparation {
  session: Session;
  context: SessionMessage[];
  toolHistorySnapshot: Session["toolHistory"];
}

/**
 * 回复准备：汇总供后续调用 LLM 服务使用的输入。
 * 装配原则：会话记录、消息顺序和撤销收集不必在这里完成，
 * 由上层 agent-loop 负责。
 */
export function prepareReply(session: Session): ReplyPreparation {
  return {
    session,
    context: [...session.messages],
    toolHistorySnapshot: [...session.toolHistory],
  };
}

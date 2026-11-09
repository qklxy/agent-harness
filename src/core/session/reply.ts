import type { LlmService } from "../../llm/index.js";
import type { Session, SessionMessage } from "./types.js";

/** 默认 system prompt；调用方可通过 SendReplyOptions 覆盖。 */
export const DEFAULT_REPLY_SYSTEM = "You are a helpful coding agent.";

/** 一次待完成的回复：携带其准备的上下文（消息与工具历史） */
export interface ReplyPreparation {
  session: Session;
  context: SessionMessage[];
  toolHistorySnapshot: Session["toolHistory"];
}

/** sendReply 的可选参数。 */
export interface SendReplyOptions {
  /** 覆盖默认 system prompt。 */
  system?: string;
}

/** LLM 回复结果，与 LlmService.complete 的返回保持一致。 */
export interface ReplyResult {
  text: string;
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

/**
 * 回复发送：把 prepareReply 准备好的上下文交给 LlmService 发起请求。
 * 只负责调用服务，不写入会话；消息落盘由上层 agent-loop 决定。
 */
export async function sendReply(
  preparation: ReplyPreparation,
  llm: LlmService,
  options: SendReplyOptions = {},
): Promise<ReplyResult> {
  return llm.complete({
    system: options.system ?? DEFAULT_REPLY_SYSTEM,
    messages: preparation.context.map(({ role, content }) => ({
      role,
      content,
    })),
  });
}

/**
 * 请求头装配：每次向 LLM 服务发起请求时，
 * 由会话当前状态（消息 + 工具历史）推导出请求头。
 */
export interface RequestHeader {
  sessionId: string;
  turn: number;
  hasToolHistory: boolean;
}

export function buildRequestHeader(session: {
  id: string;
  messages: { length: number }[];
  toolHistory: unknown[];
}): RequestHeader {
  return {
    sessionId: session.id,
    turn: session.messages.length,
    hasToolHistory: session.toolHistory.length > 0,
  };
}

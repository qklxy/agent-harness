export * from "./types.js";
export * from "./fork.js";
export * from "./reply.js";
export * from "./surface.js";
export * from "./request-header.js";
export * from "./tool-history.js";
export { sendReply } from "./reply.js";
export type { ReplyResult, SendReplyOptions } from "./reply.js";
export type { LlmService } from "../../llm/index.js";

import type { Session, SessionMessage, ToolCall } from "./types.js";
import { ToolHistoryRecorder } from "./tool-history.js";
import { SessionSurface } from "./surface.js";

export interface CreateSessionOptions {
  id?: string;
}

/** 创建新会话 */
export function createSession(options: CreateSessionOptions = {}): Session {
  return {
    id: options.id ?? `session-${Date.now().toString(36)}`,
    createdAt: Date.now(),
    messages: [],
    toolHistory: [],
  };
}

/** 向会话追加消息 */
export function appendMessage(
  session: Session,
  msg: Omit<SessionMessage, "timestamp">,
): SessionMessage {
  const full: SessionMessage = { ...msg, timestamp: Date.now() };
  session.messages.push(full);
  return full;
}

/** 记录一次工具调用（同时进消息流与工具历史） */
export function recordToolCall(session: Session, call: ToolCall): void {
  const recorder = new ToolHistoryRecorder();
  recorder.record(call);
  session.toolHistory.push(call);
  appendMessage(session, {
    role: "tool",
    content: `tool:${call.name}`,
    toolCall: call,
  });
}

export { ToolHistoryRecorder, SessionSurface };

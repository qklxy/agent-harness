/** 会话中的一次工具调用记录 */
export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** 会话中的一次消息（用户 / 助手 / 工具结果） */
export interface SessionMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCall?: ToolCall;
  timestamp: number;
}

/** 会话：承载一次任务全生命周期的消息与工具历史 */
export interface Session {
  id: string;
  createdAt: number;
  messages: SessionMessage[];
  /** 工具历史：即使消息被裁剪，工具调用记录仍保留在此 */
  toolHistory: ToolCall[];
}

export type SessionEventListener = (event: SessionEvent) => void;

export type SessionEvent =
  | { type: "message-appended"; message: SessionMessage }
  | { type: "tool-called"; call: ToolCall }
  | { type: "forked"; from: string; to: string };

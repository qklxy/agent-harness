import type { Session } from "./types.js";

/**
 * 从既有会话派生（fork）出一个新会话。
 * 派生会话继承消息与工具历史的快照，用于重放 / 对照实验。
 */
export function forkSession(parent: Session, newId: string): Session {
  return {
    id: newId,
    createdAt: Date.now(),
    messages: parent.messages.map((m) => ({ ...m })),
    toolHistory: parent.toolHistory.map((t) => ({ ...t })),
  };
}

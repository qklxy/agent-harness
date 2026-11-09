import type { SessionEvent, SessionEventListener } from "./types.js";

/**
 * 会话表面（surface）：向外部 UI / 订阅者暴露会话事件的出口。
 */
export class SessionSurface {
  private listeners: SessionEventListener[] = [];

  subscribe(fn: SessionEventListener): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  emit(event: SessionEvent): void {
    for (const l of this.listeners) l(event);
  }
}

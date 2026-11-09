import { createSession, appendMessage, recordToolCall, forkSession } from "../src/core/session/index.js";

const s = createSession({ id: "s1" });
appendMessage(s, { role: "user", content: "hello" });
recordToolCall(s, { id: "t1", name: "read_file", args: { path: "a.ts" } });
const f = forkSession(s, "s2");
if (f.messages.length !== 2 || f.toolHistory.length !== 1) {
  throw new Error("fork snapshot mismatch");
}
console.log("session tests passed:", s.id, "-> fork", f.id);

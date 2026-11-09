/** SSE 终止标记：服务端以 `data: [DONE]` 表示事件流结束。 */
export const SSE_DONE = "[DONE]";

/**
 * 最小 SSE 解析器。
 *
 * 只关注 `data:` 字段：每个完整的 `data:` 行产出一条载荷；
 * 空行、注释行（以 `:` 开头）及其它字段（event / id / retry）被忽略。
 * `[DONE]` 不产出载荷，只把解析器标记为结束。
 * 支持 LF / CRLF，并允许文本分片落在任意位置（内部按行缓冲）。
 */
export class SseParser {
  private buffer = "";
  private finished = false;

  /** 是否已经收到 `[DONE]`。 */
  get done(): boolean {
    return this.finished;
  }

  /** 喂入一个文本分片，返回其中已完整解析出的 data 载荷。 */
  feed(chunk: string): string[] {
    if (this.finished || chunk.length === 0) return [];

    this.buffer += chunk;
    const payloads: string[] = [];
    let newline = this.buffer.indexOf("\n");

    while (newline !== -1) {
      const line = trimCR(this.buffer.slice(0, newline));
      this.buffer = this.buffer.slice(newline + 1);
      const data = readDataLine(line);

      if (data !== null) {
        if (data === SSE_DONE) {
          this.finished = true;
          this.buffer = "";
          return payloads;
        }
        payloads.push(data);
      }
      newline = this.buffer.indexOf("\n");
    }

    return payloads;
  }

  /** 流结束时调用：处理末尾没有换行符的最后一行。 */
  end(): string[] {
    if (this.finished) {
      this.buffer = "";
      return [];
    }

    const data = readDataLine(trimCR(this.buffer));
    this.buffer = "";
    if (data === null) return [];
    if (data === SSE_DONE) {
      this.finished = true;
      return [];
    }
    return [data];
  }
}

/** 一次性解析完整 SSE 文本，主要便于测试与离线处理。 */
export function parseSse(text: string): string[] {
  const parser = new SseParser();
  return [...parser.feed(text), ...parser.end()];
}

function trimCR(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function readDataLine(line: string): string | null {
  if (!line.startsWith("data:")) return null;
  const value = line.slice("data:".length);
  return value.startsWith(" ") ? value.slice(1) : value;
}

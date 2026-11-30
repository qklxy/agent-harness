/**
 * 排版工具：终端里中文字符占 2 列，按「显示宽度」折行才不会错位。
 * 只做折行与补齐，不做光标级全屏编辑。
 */
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_RE, "");
}

/** 是否宽字符（East Asian Wide / Fullwidth / emoji 粗略覆盖） */
function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3041 && code <= 0x33ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xa000 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

export function charWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code === 0x200b) return 0;
  return isWide(code) ? 2 : 1;
}

export function strWidth(input: string): number {
  let width = 0;
  for (const char of stripAnsi(input)) width += charWidth(char);
  return width;
}

/** 按显示宽度折行；保留原有换行，超长无空格文本也会被硬切 */
export function wrapText(text: string, width: number): string[] {
  const limit = Math.max(8, width);
  const lines: string[] = [];

  for (const rawLine of text.split("\n")) {
    if (rawLine === "") {
      lines.push("");
      continue;
    }
    let current = "";
    let used = 0;
    for (const char of rawLine) {
      const w = charWidth(char);
      if (used + w > limit && current !== "") {
        lines.push(current);
        current = "";
        used = 0;
      }
      current += char;
      used += w;
    }
    lines.push(current);
  }
  return lines;
}

/** 右侧补空格到指定显示宽度（供状态栏对齐） */
export function padToWidth(input: string, width: number): string {
  const gap = width - strWidth(input);
  return gap > 0 ? input + " ".repeat(gap) : input;
}

/** 按显示宽度截断，超出部分用 … 收尾 */
export function clipToWidth(input: string, width: number): string {
  if (strWidth(input) <= width) return input;
  let out = "";
  let used = 0;
  for (const char of input) {
    const w = charWidth(char);
    if (used + w > width - 1) break;
    out += char;
    used += w;
  }
  return `${out}…`;
}

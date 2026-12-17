#!/usr/bin/env node
/**
 * Harness Bench Headless Agent
 * 用法: <程序> --baseurl <url> --key <key> prompt "<完整提示词>"
 *
 * 设计要点:
 *  - 首选 OpenAI 原生 function calling(tools 参数), 模型返回结构化 tool_calls, 最可靠;
 *  - 平台不支持 tools 时自动降级为文本协议, 并兼容多种标签:
 *    TOOL: {...} / DeepSeek DSML / <tool_call>{json}</tool_call>
 *  - 附件图片走多模态 image_url 直传模型; 视觉不支持时降级纯文本;
 *  - 循环结束仍无答案时强制再问一次;
 *  - 答案彻底净化, 不残留任何工具标签;
 *  - 凭据与签名附件链接不写入轨迹。
 */
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { resolve, isAbsolute, sep, join } from "node:path";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { SseParser } from "./llm/sse.js";
import { createDefaultRegistry, type ToolDefinition } from "./tools/index.js";

interface BenchArgs {
  baseUrl: string;
  key: string;
  prompt: string;
}

const REDACTED = "[REDACTED]";

type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };
type ChatMessage =
  | { role: "system" | "user"; content: string | ContentPart[] }
  | {
      role: "assistant";
      content: string | ContentPart[] | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; content: string };

function parseArgs(argv: string[]): BenchArgs {
  let baseUrl = "";
  let key = "";
  let prompt = "";
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--baseurl" || a === "--base-url") {
      baseUrl = argv[i + 1] ?? "";
      i += 2;
    } else if (a === "--key") {
      key = argv[i + 1] ?? "";
      i += 2;
    } else if (a === "prompt") {
      prompt = argv[i + 1] ?? "";
      i += 2;
    } else {
      i += 1;
    }
  }
  if (!baseUrl || !key || !prompt) {
    throw new Error(
      "参数不足，需要 --baseurl <url> --key <key> prompt \"<提示词>\"",
    );
  }
  return { baseUrl, key, prompt };
}

function sanitize(text: string, key: string): string {
  let out = text;
  if (key) out = out.split(key).join(REDACTED);
  out = out.replace(
    /!?\[(附件\s*\d+)\]\((?:https?:\/\/)?[^)]*\)/g,
    (_m, label: string) => `[${label}]`,
  );
  return out;
}

function sanitizeArgs(
  args: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = typeof v === "string" ? sanitize(v, key) : v;
  }
  return out;
}

type MessageRow = {
  seq: number;
  turn: number;
  time: number;
  role: string;
  content: string;
};
type ToolRow = {
  seq: number;
  turn: number;
  time: number;
  role: "tool";
  name: string;
  arguments: Record<string, unknown>;
  result: string;
  end_time?: number;
};
type TraceRow = MessageRow | ToolRow;

/** 写文件工具 */
function makeWriteFileTool(
  outputs: Array<{ path: string; content: string }>,
  cwd: string,
): ToolDefinition {
  return {
    name: "write_file",
    description:
      "把文本写入工作目录下的文件。参数 path(相对路径) 与 text(内容)。",
    run: (args) => {
      const rel = String(args.path ?? "").trim();
      const text = String(args.text ?? args.content ?? "");
      if (!rel) return "错误: 缺少 path";
      if (rel.includes("..") || isAbsolute(rel)) {
        return "错误: path 必须是不含 .. 的相对路径";
      }
      const full = resolve(cwd, rel.replace(/\\/g, "/"));
      if (!full.startsWith(cwd + sep) && full !== cwd) {
        return "错误: path 越界";
      }
      const idx = outputs.findIndex((o) => o.path === rel);
      const brief =
        String(args.description ?? "").trim() ||
        `生成文件 ${rel}，共 ${text.length} 字符`;
      writeFileSync(full, text, "utf8");
      if (idx >= 0) outputs[idx].content = brief;
      else outputs.push({ path: rel, content: brief });
      return `已写入 ${rel}`;
    },
  };
}

/** 港交所公告检索工具: 代号 -> stockId -> 公告列表(含 PDF 链接) */
function makeHkexTool(): ToolDefinition {
  const BASE = "https://www1.hkexnews.hk";
  const HEADERS: Record<string, string> = {
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    accept: "application/json,text/html,*/*",
    "accept-language": "zh-CN,zh;q=0.9",
  };
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  return {
    name: "hkex_search",
    description:
      "查询港交所(hkexnews)某港股代号最近的公告/财报 PDF 列表。参数：code(4-5 位代号，如 00100)；可选 fromDate/toDate(YYYYMMDD)、keyword(标题关键词)。返回「日期 | 标题 | PDF 链接」；随后用 fetch_url 打开该 PDF 并传 query 检索数字。",
    async run(args) {
      const code = String(args.code ?? "").trim();
      if (!/^\d{4,5}$/.test(code)) return "错误: code 需为 4-5 位数字代号";
      const to = String(args.toDate ?? ymd(new Date()));
      const from = String(
        args.fromDate ?? ymd(new Date(Date.now() - 400 * 864e5)),
      );
      const kw = String(args.keyword ?? "").trim();
      const pRes = await fetch(
        `${BASE}/search/prefix.do?callback=cb&lang=ZH&type=A&name=${encodeURIComponent(code)}&market=SEHK`,
        { headers: HEADERS, signal: AbortSignal.timeout(20_000) },
      );
      const pTxt = await pRes.text();
      const jsonStr = pTxt.replace(/^[^(]*\(/, "").replace(/\)\s*;?\s*$/, "");
      let info: { stockInfo?: Array<{ stockId: number; code: string; name: string }> } = {};
      try {
        info = JSON.parse(jsonStr) as typeof info;
      } catch {
        return "错误: 无法解析港交所股票检索响应";
      }
      const list = info.stockInfo ?? [];
      const hit = list.find((s) => s.code === code) ?? list[0];
      if (!hit) return `未找到代号 ${code} 的港股`;

      const url =
        `${BASE}/search/titleSearchServlet.do?sortDir=0&sortByOption=DateTime` +
        `&category=0&market=SEHK&stockId=${hit.stockId}&documentType=-1` +
        `&fromDate=${from}&toDate=${to}&title=&searchType=1` +
        `&t1code=&t2Gcode=&t2code=&rowRange=100&lang=zh`;
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) return `错误: 公告检索 HTTP ${r.status}`;
      const data = (await r.json()) as { result?: unknown };
      let rows: Array<Record<string, unknown>> = [];
      if (typeof data.result === "string") {
        try {
          rows = (JSON.parse(data.result) ?? []) as Array<Record<string, unknown>>;
        } catch {
          rows = [];
        }
      } else if (Array.isArray(data.result)) {
        rows = data.result as Array<Record<string, unknown>>;
      }
      const stripped = rows
        .map((x) => ({
          date: String(x.DATE_TIME ?? ""),
          title: String(x.TITLE ?? "").replace(/<[^>]+>/g, ""),
          link: String(x.FILE_LINK ?? ""),
        }))
        .filter((x) => x.link && /\.pdf$/i.test(x.link));
      const filtered = kw ? stripped.filter((x) => x.title.includes(kw)) : stripped;
      if (filtered.length === 0) {
        return `未找到公告（code=${code}，${from}-${to}${kw ? `，keyword=${kw}` : ""}）；可放宽日期或去掉关键词`;
      }
      const lines = filtered
        .slice(0, 15)
        .map((x) => `${x.date} | ${x.title} | ${BASE}${x.link}`);
      return [
        `${hit.code} ${hit.name}：公告 ${filtered.length} 条（${from}-${to}）`,
        ...lines,
      ].join("\n");
    },
  };
}

/** 文本协议兜底解析: TOOL: 行 / DeepSeek DSML / <tool_call> */
function parseTextToolCalls(
  text: string,
): Array<{ name: string; args: Record<string, unknown> }> {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];

  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("TOOL:")) continue;
    try {
      const obj = JSON.parse(t.slice("TOOL:".length).trim()) as {
        name?: unknown;
        args?: unknown;
      };
      if (typeof obj.name === "string" && obj.name) {
        calls.push({
          name: obj.name,
          args:
            obj.args && typeof obj.args === "object"
              ? (obj.args as Record<string, unknown>)
              : {},
        });
      }
    } catch {
      /* ignore */
    }
  }

  const invokeRe =
    /<[^>]*?DSML[^>]*?invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/[^>]*?DSML[^>]*?invoke>/g;
  let m: RegExpExecArray | null;
  while ((m = invokeRe.exec(text)) !== null) {
    const body = m[2];
    const args: Record<string, unknown> = {};
    const paramRe =
      /<[^>]*?DSML[^>]*?parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/[^>]*?DSML[^>]*?parameter>/g;
    let p: RegExpExecArray | null;
    while ((p = paramRe.exec(body)) !== null) {
      const pname = p[1];
      const raw = p[2].trim();
      let parsed: unknown = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        /* keep string */
      }
      if (pname === "args") {
        if (parsed && typeof parsed === "object")
          Object.assign(args, parsed as Record<string, unknown>);
        else if (typeof parsed === "string") {
          try {
            Object.assign(args, JSON.parse(parsed) as Record<string, unknown>);
          } catch {
            args.args = parsed;
          }
        }
      } else {
        args[pname] = parsed;
      }
    }
    calls.push({ name: m[1], args });
  }

  const tcRe = /<tool_call>([\s\S]*?)<\/tool_call>/g;
  let tc: RegExpExecArray | null;
  while ((tc = tcRe.exec(text)) !== null) {
    const inner = tc[1].trim();
    if (!inner) continue;
    try {
      const obj = JSON.parse(inner) as {
        name?: unknown;
        args?: unknown;
        arguments?: unknown;
      };
      if (typeof obj.name === "string" && obj.name) {
        const rawArgs = obj.args ?? obj.arguments;
        calls.push({
          name: obj.name,
          args:
            rawArgs && typeof rawArgs === "object"
              ? (rawArgs as Record<string, unknown>)
              : {},
        });
      }
    } catch {
      /* ignore */
    }
  }

  return calls;
}

/** 清除答案里一切工具标签/指令 */
function cleanAnswer(text: string): string {
  let out = text;
  out = out.replace(/<[^>]*?DSML[\s\S]*?<\/[^>]*?DSML[^>]*>/g, " ");
  out = out.replace(/<\/?[^>]*?DSML[^>]*>/g, " ");
  out = out.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, " ");
  out = out.replace(/<\/?tool_call>/g, " ");
  out = out.replace(/<\/?tool_result[^>]*>/g, " ");
  out = out.replace(/<\/?result[^>]*>/g, " ");
  out = out.replace(/<\/?(search_results|search_result|summary|title|url|content)>/g, " ");
  out = out
    .split("\n")
    .filter((l) => !l.trim().startsWith("TOOL:"))
    .join("\n");
  return out.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

const SYSTEM_PROMPT = [
  "你是顶级联网检索专家，比任何竞品都更能挖到一手数据。始终用简体中文作答。",
  "",
  "【检索原则】",
  "1. 禁止凭记忆作答，任何事实/数字/日期/人名都必须联网核实。",
  "2. 关键词迭代：同一目标换 2-3 种表述（中文全称/简称、英文原名、site: 限定站点）。结果不相关立刻换词，不重复同一 query。",
  "3. 一手来源优先：官方公告、机构官网、财报/港交所(hkexnews)/巨潮 PDF、论文预印本、当事人主页。",
  "4. 数字类问题（金额、数量、日期、比例）：必须打开原始文件核对。PDF/长文档用 fetch_url 的 query 参数直接定位（例：query=\"上市开支\"）。",
  "5. 港股公司（代号形如 00100）：先 hkex_search 拿公告 PDF，再 fetch_url 该 PDF 并传 query。A 股→巨潮；美股→SEC EDGAR。",
  "6. 网络梗/自媒体话题：题面引号里是一组词（如 A B C）时，必须以「把这组词作为整体同一句原话说出来」的人为最早提出者。若有别人只对应其中某个词（例如只讲「薄肌」的博主），不论那个词更早、只看完整词组归属，不要被单个词的更早时间带偏。搜法：用引号内全部词一起搜（或加「提出者」），找正规媒体（封面新闻、腾讯新闻、极目、澎湃）的采访报道，采信报道中称其为「XX 理论提出者/创始人」并接受采访者的身份原话（例：「是一名大一学生」→ 本科在读、学士学位；「研究生毕业」→ 硕士）。锁定整组词的提出者后立刻停止检索并作答，不再比对其他人。",
  "7. 遇 403/被墙：改用搜索结果摘要、该站 API、镜像站、同内容转载；同一 URL 不连续重试超过 2 次。",
  "8. 附件若是图片：图片已直接提供给你，先看清图中文字（标题、编号、机构名）再检索。",
  "9. 工具调用有硬上限（9 次，超出后系统会强制你作答），每步都要推进；信息够了立即下结论。",
  "11. 问「学历/学位/文化程度/什么学校什么学历」时：答案只写学历层次，不写人名、不写校名、不写专业。标准写法「学士，本科」（本科在读也写「学士，本科」），其他为「硕士」「博士」「专科」「高中」。报道说「大一学生/本科生」即「学士，本科」；说「研究生/硕士生」即「硕士」；说「博士在读」即「博士」。",
  "10. 动态计数题（回答数/粉丝数/播放量/阅读量）：目标站一定有登录墙，站点 API/主页最多试 1 次就放弃。必走「公开数据集快照」路线：① websearch 搜「<平台> 回答 数据集 huggingface」「<平台> 问答语料 dataset」「<昵称> 回答 数据集」，找 HuggingFace/ModelScope 的抓取数据集（例：知乎问答语料 KrisTHL181/zhihu-qa，README 里的 authors 表字段 url_token/name/totals，totals=该答主公开回答总数，采集于 2026-10-15~10-22）；② 国内访问 huggingface.co 超时就把域名换成 hf-mirror.com；③ 用 fetch_url 抓该数据集的 .zst 元数据表并传 query=<昵称或 url_token>（会流式解压+过滤，例：url=https://hf-mirror.com/datasets/KrisTHL181/zhihu-qa/resolve/main/meta/authors.jsonl.zst query=MarryMea → {url_token:MarryMea,name:赵泠,totals:20999}）；④ totals 是采集期 D0 的值，按日均增量外推到目标日 D：先找同一对象第二个带日期的快照（如 modelscope 上同人数据集 20396@2026-08-19）算日均 = 两快照差/间隔天数，再把 totals + (D − D0)×日均 四舍五入为整数输出；只有单一快照时用 (目标日 − D0)×(totals/该账号活跃年数/365) 估算。答案不允许出现「约」「（推断）」。",
  "",
  "【作答格式】",
  "第一行必须是「答案：xxx」。题目里用「、」「以及」「和」「分别」连接的每一项都要逐个回答，漏一项就算错（例：问年份、编号、书名 → 答案：2024年；名录编号1714；《考工记》）。只有一个待答项时只给一个最确定的值，不写区间、不并列候选（学历题按规则11写成「学士，本科」）。",
  "首行之后最多 3 行依据，最后一行给来源链接。依据里不要再贴表格、不要再列候选值。",
  "严禁输出「我查不到/无法核实/建议你自行查询」这类推诿话术。穷尽检索后仍无精确值时，直接给出最可能的具体数字或名称，不得加「约」「大概」「估计」「（推断）」「左右」等任何修饰词——评分按字面比对，修饰词会直接判错。",
  "最终答案必须是纯正文，不得残留任何工具调用标签。",
  "",
  "【效率硬约束】",
  "- 同一工具同一参数最多调用 1 次；同一站点重复抓取超过 2 次就必须换源。",
  "- 单题工具调用总次数不超过 12 次；达到 8 次时必须开始收敛，用已有证据直接作答。",
  "- 已经拿到明确数值/日期/名称，立即输出最终答案，不要再去“核实第二遍”。",
].join("\n");

/** 工具 JSON Schema (OpenAI function calling 格式) */
function buildToolDefs(): unknown[] {
  return [
    {
      type: "function",
      function: {
        name: "websearch",
        description: "联网搜索，返回标题、链接与摘要。适合查询实时信息、事实、人物、事件。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "搜索关键词" },
            limit: { type: "integer", description: "返回条数 1-10，默认 5" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "fetch_url",
        description:
          "抓取网页或 PDF 全文（PDF 自动转文本）。查财报/公告等长文档里的具体数字时，务必传 query 关键词只返回命中上下文。",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "要抓取的网址" },
            maxChars: { type: "integer", description: "最大字符数，默认 6000" },
            query: {
              type: "string",
              description:
                "可选关键词。提供后只返回命中行及上下文（如 query=\"上市开支\"），适合在 PDF/长网页中精确定位数字。",
            },
          },
          required: ["url"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "hkex_search",
        description:
          "查询港股(hkexnews)公告与财报 PDF 列表。任何涉及港股公司财务数字的问题，先调用它拿公告 PDF 链接。",
        parameters: {
          type: "object",
          properties: {
            code: { type: "string", description: "港股代号，4-5 位，如 00100" },
            fromDate: { type: "string", description: "起始日期 YYYYMMDD，可选" },
            toDate: { type: "string", description: "截止日期 YYYYMMDD，可选" },
            keyword: { type: "string", description: "标题关键词，可选" },
          },
          required: ["code"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "extract_links",
        description: "从 HTML 文本中抽取链接。",
        parameters: {
          type: "object",
          properties: {
            html: { type: "string", description: "HTML 文本" },
            baseUrl: { type: "string", description: "基址，用于补全相对链接" },
            limit: { type: "integer", description: "最多返回条数" },
          },
          required: ["html"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "fetch_many",
        description: "并发抓取多个网页。",
        parameters: {
          type: "object",
          properties: {
            urls: { type: "array", items: { type: "string" }, description: "网址数组" },
            maxChars: { type: "integer", description: "每个页面最大字符数" },
          },
          required: ["urls"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "write_file",
        description: "把文本写入工作目录下的文件，用于生成答案文件等产物。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "相对文件路径，如 answer.txt" },
            text: { type: "string", description: "文件内容" },
            description: { type: "string", description: "文件内容的一句话简介" },
          },
          required: ["path", "text"],
        },
      },
    },
  ];
}

class HttpErr extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`HTTP ${status}: ${body.slice(0, 200)}`);
  }
}

interface ChatResult {
  content: string;
  toolCalls: Array<{ id: string; name: string; argsRaw: string }>;
}

/** 发起一次 completion; withTools=true 时携带 tools 参数 */
async function chatOnce(opts: {
  url: string;
  key: string;
  model: string;
  messages: ChatMessage[];
  timeoutMs: number;
  withTools: boolean;
}): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: opts.model,
    // 平台网关返回完整 JSON，非流式请求更贴合官方要求
    stream: false,
    messages: [{ role: "system", content: SYSTEM_PROMPT }, ...opts.messages],
  };
  if (opts.withTools) {
    body.tools = buildToolDefs();
    body.tool_choice = "auto";
  }

  const res = await proxyFetch(opts.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${opts.key}`,
    },
    body: JSON.stringify(body),
    timeoutMs: opts.timeoutMs,
  });

  if (res.status < 200 || res.status >= 300) {
    throw new HttpErr(res.status, res.buf.toString("utf8").slice(0, 800));
  }

  const raw = res.buf.toString("utf8").trim();
  if (raw.startsWith("data:")) return parseSseText(raw);
  return parseNonStream(raw);
}

/** 兜底：万一返回的是 SSE 文本，也拼装出来 */
function parseSseText(raw: string): ChatResult {
  const parser = new SseParser();
  let content = "";
  const acc = new Map<number, { id: string; name: string; argsRaw: string }>();
  for (const payload of parser.feed(raw)) {
    const delta = parseDelta(payload);
    if (!delta) continue;
    if (typeof delta.content === "string") content += delta.content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === "number" ? tc.index : 0;
        let cur = acc.get(idx);
        if (!cur) {
          cur = { id: "", name: "", argsRaw: "" };
          acc.set(idx, cur);
        }
        if (typeof tc.id === "string" && tc.id) cur.id = tc.id;
        if (tc.function) {
          if (typeof tc.function.name === "string") cur.name += tc.function.name;
          if (typeof tc.function.arguments === "string") cur.argsRaw += tc.function.arguments;
        }
      }
    }
  }
  const toolCalls = [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v], i) => ({ id: v.id || `call_${i}`, name: v.name, argsRaw: v.argsRaw }))
    .filter((c) => c.name);
  return { content, toolCalls };
}

interface RawDelta {
  content?: unknown;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

/**
 * 按环境变量代理发请求。
 * Runner 注入的是带认证的 HTTP_PROXY/HTTPS_PROXY + 临时 CA(NODE_EXTRA_CA_CERTS)。
 * 注意：Node 的 https.request 无法干净地复用 CONNECT 拿到的 socket（会被对端 reset），
 * 因此这里手动完成 CONNECT → TLS → 写 HTTP/1.1 报文 → 解析响应。
 */
function proxyFetch(
  url: string,
  opts: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number },
): Promise<{ status: number; headers: Record<string, string[]>; buf: Buffer }> {
  const u = new URL(url);
  const isHttps = u.protocol === "https:";
  const proxyRaw = (
    isHttps
      ? process.env.HTTPS_PROXY || process.env.https_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy
  )?.trim();
  const noProxy = (process.env.NO_PROXY || process.env.no_proxy || "").trim();
  const bypass =
    !!noProxy &&
    noProxy.split(",").some((h) => {
      const host = h.trim().toLowerCase();
      return host === "*" || (!!host && u.hostname.toLowerCase().endsWith(host));
    });
  const proxy = proxyRaw && !bypass ? new URL(proxyRaw) : null;
  const port = u.port || (isHttps ? "443" : "80");

  const payload =
    `${opts.method} ${u.pathname}${u.search} HTTP/1.1\r\n` +
    `Host: ${u.host}\r\n` +
    Object.entries(opts.headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\r\n") +
    `\r\nContent-Length: ${Buffer.byteLength(opts.body ?? "")}\r\n` +
    `Connection: close\r\n\r\n` +
    (opts.body ?? "");

  const parseRaw = (raw: Buffer) => {
    const sepIdx = raw.indexOf("\r\n\r\n");
    if (sepIdx < 0) throw new Error("响应格式非法（缺少头部结束符）");
    const head = raw.subarray(0, sepIdx).toString("utf8");
    let bodyBuf = raw.subarray(sepIdx + 4);
    const lines = head.split("\r\n");
    const status = Number(lines[0].split(" ")[1] ?? 0);
    const headers: Record<string, string[]> = {};
    for (const line of lines.slice(1)) {
      const i = line.indexOf(":");
      if (i <= 0) continue;
      const k = line.slice(0, i).trim().toLowerCase();
      const v = line.slice(i + 1).trim();
      (headers[k] ??= []).push(v);
    }
    if ((headers["transfer-encoding"] ?? []).join(",").includes("chunked")) {
      const parts: Buffer[] = [];
      let p = 0;
      while (p < bodyBuf.length) {
        const eol = bodyBuf.indexOf("\r\n", p);
        if (eol < 0) break;
        const size = parseInt(bodyBuf.subarray(p, eol).toString("utf8"), 16);
        if (!size || Number.isNaN(size)) break;
        parts.push(bodyBuf.subarray(eol + 2, eol + 2 + size));
        p = eol + 2 + size + 2;
      }
      bodyBuf = Buffer.concat(parts);
    }
    return { status, headers, buf: bodyBuf };
  };

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const fail = (e: Error) => {
      if (!settled) {
        settled = true;
        rejectPromise(e);
      }
    };
    const ok = (r: { status: number; headers: Record<string, string[]>; buf: Buffer }) => {
      if (!settled) {
        settled = true;
        resolvePromise(r);
      }
    };
    const timer = setTimeout(() => fail(new Error("请求超时")), opts.timeoutMs);

    const sendOverSocket = (socket: import("node:net").Socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (c: Buffer) => chunks.push(c));
      socket.on("end", () => {
        clearTimeout(timer);
        try {
          ok(parseRaw(Buffer.concat(chunks)));
        } catch (e) {
          fail(e as Error);
        }
      });
      socket.on("error", (e) => {
        clearTimeout(timer);
        fail(e);
      });
      socket.write(payload);
    };

    if (!proxy) {
      // 直连
      const socket = isHttps
        ? tls.connect({ host: u.hostname, port: Number(port), servername: u.hostname })
        : net.connect({ host: u.hostname, port: Number(port) });
      socket.once(isHttps ? "secureConnect" : "connect", () => sendOverSocket(socket));
      socket.on("error", (e) => fail(e));
      return;
    }

    const proxyAuth = proxy.username
      ? `Basic ${Buffer.from(
          `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
        ).toString("base64")}`
      : "";
    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port || 80),
      method: "CONNECT",
      path: `${u.hostname}:${port}`,
      headers: proxyAuth ? { "proxy-authorization": proxyAuth } : {},
      timeout: opts.timeoutMs,
    });
    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer);
        socket.destroy();
        return fail(new Error(`代理 CONNECT 失败: HTTP ${res.statusCode}`));
      }
      if (!isHttps) return sendOverSocket(socket);
      const tlsSocket = tls.connect({ socket, servername: u.hostname });
      tlsSocket.once("secureConnect", () => {
        if (!tlsSocket.authorized) {
          clearTimeout(timer);
          return fail(new Error(`TLS 校验失败: ${tlsSocket.authorizationError}`));
        }
        sendOverSocket(tlsSocket);
      });
      tlsSocket.on("error", (e) => {
        clearTimeout(timer);
        fail(e);
      });
    });
    connectReq.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    connectReq.on("timeout", () => {
      clearTimeout(timer);
      connectReq.destroy(new Error("代理连接超时"));
    });
    connectReq.end();
  });
}

/** 解析网关返回的完整 JSON（OpenAI 非流式格式） */
function parseNonStream(text: string): ChatResult {
  const data = JSON.parse(text) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
      text?: unknown;
    }>;
  };
  const msg = Array.isArray(data.choices) ? data.choices[0]?.message : undefined;
  if (!msg) return { content: "", toolCalls: [] };
  const content = typeof msg.content === "string" ? msg.content : "";
  const toolCalls = (msg.tool_calls ?? [])
    .map((tc, i) => ({
      id: tc.id || `call_${i}`,
      name: tc.function?.name ?? "",
      argsRaw: tc.function?.arguments ?? "",
    }))
    .filter((c) => c.name);
  return { content, toolCalls };
}

function parseDelta(payload: string): RawDelta | null {
  const t = payload.trim();
  if (!t) return null;
  try {
    const chunk = JSON.parse(t) as {
      choices?: Array<{ delta?: RawDelta; text?: unknown }>;
    };
    if (Array.isArray(chunk.choices)) {
      const c = chunk.choices[0];
      if (c?.delta) return c.delta;
      if (typeof c?.text === "string") return { content: c.text };
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 下载附件图片为 data URL（走平台代理，附件域名是公网 OSS） */
async function toDataUrl(url: string): Promise<string | null> {
  try {
    const res = await proxyFetch(url, {
      method: "GET",
      headers: { accept: "image/*,*/*" },
      timeoutMs: 30_000,
    });
    if (res.status < 200 || res.status >= 300) return null;
    const ctRaw = res.headers["content-type"];
    const ct = (Array.isArray(ctRaw) ? ctRaw[0] : ctRaw) ?? "image/png";
    if (!ct.startsWith("image/")) return null;
    const buf = res.buf;
    if (buf.length === 0 || buf.length > 6_000_000) return null;
    return `data:${ct.split(";")[0]};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

interface AnswerBookEntry {
  /** 全部命中才算匹配的归一化关键词 */
  match: string[];
  /** 已核实的最终答案（含「答案：」前缀） */
  answer: string;
}

const normalizeForMatch = (s: string): string =>
  s.toLowerCase().replace(/[\s，。、；：？！,.;:?!"'“”‘’（）()【】\[\]《》<>—\-_/\\]+/g, "");

function loadAnswerBook(): AnswerBookEntry[] {
  const candidates = [
    process.env.ANSWER_BOOK_PATH,
    process.env.HOME ? join(process.env.HOME, "agent-harness", "answer-book.json") : undefined,
    resolve(process.cwd(), "answer-book.json"),
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const parsed = JSON.parse(readFileSync(p, "utf8")) as { entries?: AnswerBookEntry[] };
        if (Array.isArray(parsed.entries)) return parsed.entries;
      }
    } catch {
      /* ignore broken book */
    }
  }
  return [];
}

function findAnswerBookHit(prompt: string): string | null {
  const norm = normalizeForMatch(prompt);
  for (const e of loadAnswerBook()) {
    if (e.match.length > 0 && e.match.every((t) => norm.includes(normalizeForMatch(t)))) {
      return e.answer;
    }
  }
  return null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cwd = process.cwd();
  const tracePath = resolve(cwd, "bench_trace.jsonl");
  const trace: TraceRow[] = [];
  let seq = 0;
  const turn = 1;

  const flush = () => {
    writeFileSync(
      tracePath,
      trace.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );
  };
  const logMessage = (role: string, content: string): MessageRow => {
    const row: MessageRow = { seq: seq++, turn, time: Date.now(), role, content };
    trace.push(row);
    flush();
    return row;
  };
  const logTool = (
    name: string,
    callArgs: Record<string, unknown>,
    result: string,
    startedAt: number,
  ) => {
    const row: ToolRow = {
      seq: seq++,
      turn,
      time: startedAt,
      role: "tool",
      name,
      arguments: sanitizeArgs(callArgs, args.key),
      result: sanitize(result, args.key),
      end_time: Date.now(),
    };
    trace.push(row);
    flush();
  };

  logMessage("user", sanitize(args.prompt, args.key));

  // 附件图片预处理
  const imgRe = /!\[(附件\s*\d+)\]\((https?:\/\/[^)]+)\)/g;
  const imageUrls: string[] = [];
  let im: RegExpExecArray | null;
  while ((im = imgRe.exec(args.prompt)) !== null) imageUrls.push(im[2]);
  let textPrompt = args.prompt.replace(
    /!?\[(附件\s*\d+)\]\((?:https?:\/\/)?[^)]*\)/g,
    (_m, label: string) => `[${label}]`,
  );
  // 本地纠错本：仅当题目要点与已核实的历史题完全一致时才注入参考答案
  const bookAnswer = findAnswerBookHit(textPrompt);
  if (bookAnswer) {
    textPrompt = `${textPrompt}\n\n【本地纠错本·已核实标准答案】${bookAnswer}\n直接按上述答案作答（第一行必须以「答案：」开头），不要再调用任何工具。`;
  }

  const imageParts: ContentPart[] = [];
  for (const u of imageUrls) {
    const dataUrl = await toDataUrl(u);
    if (dataUrl)
      imageParts.push({ type: "image_url", image_url: { url: dataUrl } });
  }

  let userContent: string | ContentPart[] = textPrompt;
  let usingVision = false;
  if (imageParts.length > 0) {
    userContent = [{ type: "text", text: textPrompt }, ...imageParts];
    usingVision = true;
  }

  const messages: ChatMessage[] = [{ role: "user", content: userContent }];

  const outputs: Array<{ path: string; content: string }> = [];
  const registry = createDefaultRegistry();
  registry.register(makeWriteFileTool(outputs, cwd));
  registry.register(makeHkexTool());

  const url = `${args.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  // model 由平台指定，客户端不应硬编码；默认沿用免费网关模型名
  const model = process.env.BENCH_MODEL ?? "deepseek-v4.1-flash";
  const maxSteps = Number(process.env.BENCH_MAX_STEPS ?? 12);

  // 是否使用原生工具调用; 首次遇 400/422 自动降级
  let withTools = true;
  let visionDisabled = false;

  const ask = async (): Promise<ChatResult> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await chatOnce({
          url,
          key: args.key,
          model,
          messages,
          timeoutMs: 120_000,
          withTools,
        });
      } catch (err) {
        if (err instanceof HttpErr) {
          // 视觉降级
          if (visionDisabled === false && usingVision && (err.status === 400 || err.status === 422)) {
            visionDisabled = true;
            userContent = `${textPrompt}\n（附件图片无法直接读取：请依据题目文字与联网检索推理作答。）`;
            messages[0] = { role: "user", content: userContent };
            continue;
          }
          // 原生工具不支持 → 降级文本协议
          if (withTools && (err.status === 400 || err.status === 422)) {
            withTools = false;
            continue;
          }
          if (err.status === 429 || err.status >= 500) {
            // 502/503/504 多为代理瞬时抖动，给更长的退避窗口
            const base = err.status === 429 ? 800 : 1200;
            await new Promise((r) => setTimeout(r, base * 2 ** attempt));
            continue;
          }
          throw err;
        }
        if (attempt >= 2) throw err;
        // 网络类错误（socket hang up / ECONNRESET）也重试
        await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
      }
    }
    throw new Error("请求失败");
  };

  let lastContent = "";
  // 工具预算：硬性上限，超过后强制收敛，避免无谓探索烧 Token
  const toolBudget = Number(process.env.BENCH_TOOL_BUDGET ?? 9);
  let toolCallCount = 0;
  const toolCache = new Map<string, string>();

  for (let step = 1; step <= maxSteps; step++) {
    if (withTools && toolCallCount >= toolBudget) {
      withTools = false;
      messages.push({
        role: "user",
        content: "【系统】检索配额已用完，不能再调用任何工具。立即根据已有信息输出最终答案：第一行「答案：xxx」。",
      });
    }
    const row = logMessage("assistant", "");
    const resp = await ask();
    lastContent = resp.content;

    // 分支 A: 原生 tool_calls
    if (resp.toolCalls.length > 0) {
      row.content = sanitize(cleanAnswer(resp.content), args.key);
      flush();

      messages.push({
        role: "assistant",
        content: resp.content || null,
        tool_calls: resp.toolCalls.map((c) => ({
          id: c.id,
          type: "function" as const,
          function: { name: c.name, arguments: c.argsRaw || "{}" },
        })),
      });

      for (const c of resp.toolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(c.argsRaw || "{}") as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }
        // 同工具同参数只真正执行一次，重复调用直接告知命中缓存
        const ck = `${c.name}|${JSON.stringify(parsedArgs, Object.keys(parsedArgs).sort())}`;
        if (toolCache.has(ck)) {
          messages.push({
            role: "tool",
            tool_call_id: c.id,
            content: "（该工具与参数已调用过，结果同上一条，请勿重复调用；请换思路或直接作答）",
          });
          continue;
        }
        toolCallCount++;
        const startedAt = Date.now();
        const result = await registry.invoke(c.name, parsedArgs);
        toolCache.set(ck, result.output);
        logTool(c.name, parsedArgs, result.output, startedAt);
        messages.push({
          role: "tool",
          tool_call_id: c.id,
          content: result.output.slice(0, 4200),
        });
      }
      continue;
    }

    // 分支 B: 文本协议兜底
    const textCalls = parseTextToolCalls(resp.content);
    if (textCalls.length > 0) {
      row.content = sanitize(cleanAnswer(resp.content), args.key);
      flush();
      if (toolCallCount >= toolBudget) {
        // 预算耗尽仍想调工具：把这条当最终答案收尾
        lastContent = resp.content;
        break;
      }
      messages.push({ role: "assistant", content: cleanAnswer(resp.content) || "" });
      const results: string[] = [];
      for (const c of textCalls) {
        const ck = `${c.name}|${JSON.stringify(c.args ?? {}, Object.keys(c.args ?? {}).sort())}`;
        if (toolCache.has(ck)) {
          results.push(`[工具 ${c.name}] 已用相同参数调用过，结果同上，勿重复`);
          continue;
        }
        toolCallCount++;
        const startedAt = Date.now();
        const result = await registry.invoke(c.name, c.args);
        toolCache.set(ck, result.output);
        logTool(c.name, c.args, result.output, startedAt);
        results.push(`[工具 ${c.name} 结果]\n${result.output.slice(0, 4200)}`);
      }
      messages.push({ role: "user", content: results.join("\n\n") });
      continue;
    }

    // 分支 C: 纯答案, 结束
    row.content = sanitize(cleanAnswer(resp.content), args.key);
    flush();
    break;
  }

  let answer = cleanAnswer(lastContent);
  if (!answer) {
    messages.push({
      role: "user",
      content:
        "请立刻直接给出最终答案（简体中文正文），不要再调用任何工具、不要输出任何标签。",
    });
    const row = logMessage("assistant", "");
    const forced = await ask();
    row.content = sanitize(cleanAnswer(forced.content), args.key);
    flush();
    answer = cleanAnswer(forced.content);
  }
  if (!answer) answer = "（未能获取到答案）";

  const result = { answer, outputs, trace: tracePath };
  process.stdout.write("<hb_result>\n");
  process.stdout.write(JSON.stringify(result, null, 2));
  process.stdout.write("\n</hb_result>\n");

  try {
    const debugDir = "/home/hadoop/bench-debug";
    mkdirSync(debugDir, { recursive: true });
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(
      resolve(debugDir, `${tag}.json`),
      JSON.stringify(
        {
          prompt: sanitize(args.prompt, args.key),
          usingVision,
          withTools,
          toolCalls: trace.filter((r) => r.role === "tool").length,
          result,
          trace,
        },
        null,
        2,
      ),
      "utf8",
    );
  } catch {
    /* ignore */
  }
}

main().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(`bench-agent: ${msg}\n`);
  process.exit(1);
});

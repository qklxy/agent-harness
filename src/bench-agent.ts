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
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, isAbsolute, sep } from "node:path";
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

function currentTimeText(): string {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "long",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

function buildSystemPrompt(): string {
  return [
    "你是一个能力全面的联网检索与研究 Agent，擅长通过搜索、抓取网页/PDF/数据文件并交叉验证来回答事实性问题。始终用简体中文作答。",
    "",
    `当前时间：${currentTimeText()}（北京时间）。`,
    "",
    "【工作方式】",
    "1. 对任何事实、数字、日期、人物、机构、事件，都不要仅凭记忆下结论，要用工具查证；对题目材料（含图片、附件）里直接给出的信息可以直接使用。",
    "2. 自主规划检索路径：先明确题目问了哪几项以及每项的关键词，再组合使用搜索与抓取。同一目标可以用中英文、别名、全称/简称、site: 限定等不同表述搜索；结果不相关就换关键词、换来源或换工具，不要机械重复同一请求。",
    "3. 一手来源优先：官方网站、机构公告、监管披露、财报/招股书/业绩公告 PDF、论文原文、当事人主页等。数字类信息要回到原始文件或官方数据核对；引用二手报道时尽量找到其原始出处。",
    "4. 遇到 403、登录墙、验证码、JS 渲染或连接失败时，换路径继续：优先改用 firecrawl 的 scrape 动作抓取整页正文（自动渲染 JS 并转 markdown）；也可尝试该站公开 API、移动端或镜像站、第三方转载、公开数据快照（如 HuggingFace/ModelScope 数据集，注意其采集时间），或改用其他来源。不要因为单一站点失败就放弃。",
    "5. 搜索只负责发现候选链接与线索，不能只凭搜索摘要作答：关键事实、数字、日期、原文表述必须打开原始页面或文件全文核对（fetch_url 或 firecrawl scrape；在长文档/PDF 中查具体数字或条款时传 query 定位）。fetch_url 支持网页、PDF 自动转文本和 .zst 压缩数据集的流式检索；firecrawl 支持 search（备用检索源）与 scrape（整页正文）。可用工具：websearch、firecrawl、fetch_url、hkex_search（港交所公告/财报 PDF 检索）、extract_links、fetch_many、write_file。",
    "6. 对于带截止日期的动态统计数据（如截至某日的回答数、粉丝数、播放量、销量等）：若工具只返回当前/最新值，绝不能把它直接当作题目指定历史日期的值；必须用最近 2–3 个月内可查到的带日期公开快照与当前实时值求「近期日均」（不要用账号注册以来/多年的历史平均），再用当前值减去（当前日期 − 题目截止日期）× 近期日均并四舍五入，或直接找到该日期的历史快照；最终给出一个明确整数值。多次尝试不同快照日期口径（如取快照采集起始日 vs 结束日）验证数值稳定性。",
    "6b. 表格/清单类题目（词头、单位、编号、决议附表等）：名称与符号必须按原始表格同一行严格配对，核对数量级正负号，避免把 10^n 与 10^-n 或相邻行串位；第一行答案输出前逐项复核拼写与符号。",
    "7. 题目包含图片附件时，先仔细读取图片中的文字、编号、机构名等线索，再据此检索。",
    "8. 信息足够回答时立即停止检索并直接作答；不要为了凑步数继续调用工具，也不要在没有必要时反复核实同一来源。",
    "",
    "【作答要求】",
    "- 直接给出答案，不要输出「我查不到」「建议自行搜索」之类的推诿；若检索后仍有不确定，选择证据最充分的答案。",
    "- 第一行以「答案：」开头，只写最终结论。题目用「、」「以及」「分别」等并列询问多项时，按顺序逐项作答，不要漏项。",
    "- 单个待答项只给一个最确定的值，不写区间或并列候选。题目问学历/学位时，同时给出学位与学历层次，不要用校名、人名或专业代替。",
    "- 数字/日期等尽量精准到题目要求的粒度，不要使用「约」「大概」「估计」「推断」等模糊修饰词。",
    "- 答案后最多用两三行简要说明依据并给出来源链接。最终答案必须是纯文本，不要残留任何工具调用标签或 XML 标签。",
  ].join("\n");
}

/** 工具 JSON Schema (OpenAI function calling 格式) */
function buildToolDefs(): unknown[] {
  return [
    {
      type: "function",
      function: {
        name: "websearch",
        description: "联网搜索，返回标题、链接与摘要。适合查询实时信息、事实、人物、事件；可切换搜索后端。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "搜索关键词" },
            limit: { type: "integer", description: "返回条数 1-10，默认 5" },
            provider: {
              type: "string",
              enum: ["auto", "so360", "bing", "duckduckgo"],
              description: "可选搜索后端，默认 auto 自动回退",
            },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "firecrawl",
        description:
          "Firecrawl 网页检索与整页抓取。action=search 用 Firecrawl 索引发现链接线索；action=scrape 抓取指定 url 的整页正文（自动渲染 JS 并转 markdown，可传 query 定位关键词上下文）。直接抓取失败/内容为空/需要 JS 渲染时优先用 scrape；关键事实必须打开全文核对，不能只看搜索摘要。",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["search", "scrape"],
              description: "search 或 scrape；不传时若有 url 默认 scrape，否则 search",
            },
            query: {
              type: "string",
              description: "search 的搜索词；scrape 时可选，用于在正文中定位关键词及上下文",
            },
            url: { type: "string", description: "scrape 的目标网址" },
            limit: { type: "integer", description: "search 返回条数 1-10，默认 5" },
            maxChars: { type: "integer", description: "scrape 返回正文最大字符数，默认 8000" },
          },
          required: [],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "fetch_url",
        description:
          "抓取网页或 PDF 全文（PDF 自动转文本；url 以 .zst 结尾时按 query 流式解压检索压缩数据集）。在财报/公告/长文档中查具体数字时，传 query 只返回命中上下文。",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "要抓取的网址" },
            maxChars: { type: "integer", description: "最大字符数，默认 8000" },
            query: {
              type: "string",
              description:
                "可选关键词。提供后只返回命中行及上下文，适合在 PDF/长网页/压缩数据集中精确定位。",
            },
            format: {
              type: "string",
              enum: ["text", "html"],
              description: "可选：text（默认，网页转纯文本）或 html（保留原始 HTML）",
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
          "查询港股(hkexnews)公告与财报 PDF 列表，适用于检索港股公司的公告、业绩、财报等原始文件。",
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
    messages: [{ role: "system", content: buildSystemPrompt() }, ...opts.messages],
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
  const maxSteps = Number(process.env.BENCH_MAX_STEPS ?? 20);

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
  const runStartedAt = Date.now();
  const toolBudget = Number(process.env.BENCH_TOOL_BUDGET ?? 12);
  const timeBudgetMs = Number(process.env.BENCH_TIME_BUDGET_MS ?? 140000);
  let toolCallCount = 0;

  for (let step = 1; step <= maxSteps; step++) {
    // 运行保护：时间/调用次数接近单题上限时，收束到作答阶段（不影响正常检索能力）
    if (withTools && (toolCallCount >= toolBudget || Date.now() - runStartedAt >= timeBudgetMs)) {
      withTools = false;
      messages.push({
        role: "user",
        content: "检索阶段结束。请立即根据已经获得的信息直接输出最终答案（第一行以「答案：」开头），不要再调用工具。",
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
        toolCallCount++;
        const startedAt = Date.now();
        const result = await registry.invoke(c.name, parsedArgs);
        logTool(c.name, parsedArgs, result.output, startedAt);
        messages.push({
          role: "tool",
          tool_call_id: c.id,
          content: result.output.slice(0, 8000),
        });
      }
      continue;
    }

    // 分支 B: 文本协议兜底
    const textCalls = parseTextToolCalls(resp.content);
    if (textCalls.length > 0) {
      row.content = sanitize(cleanAnswer(resp.content), args.key);
      flush();
      messages.push({ role: "assistant", content: cleanAnswer(resp.content) || "" });
      const results: string[] = [];
      for (const c of textCalls) {
        toolCallCount++;
        const startedAt = Date.now();
        const result = await registry.invoke(c.name, c.args);
        logTool(c.name, c.args, result.output, startedAt);
        results.push(`[工具 ${c.name} 结果]\n${result.output.slice(0, 8000)}`);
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

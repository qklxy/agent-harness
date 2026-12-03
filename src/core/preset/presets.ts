/**
 * 内置插件与 preset 清单。
 *
 * 插件粒度按「能力域」切，不按工具切：fetch 插件带 fetch_url，crawl 插件带
 * extract_links + fetch_many（并且依赖 fetch），search 插件带 websearch。
 * 这样 preset 只写能力名，具体工具由插件自己决定，新增工具不用改 preset。
 */
import { echoTool, extractLinksTool, fetchManyTool, fetchUrlTool, webSearchTool } from "../../tools/index.js";
import type { Plugin, Preset } from "./types.js";

export const echoPlugin: Plugin = {
  id: "echo",
  title: "回声",
  description: "链路自检用的最小工具",
  tools: () => [echoTool],
};

export const fetchPlugin: Plugin = {
  id: "fetch",
  title: "抓取",
  description: "抓单个页面，返回正文或原始 HTML",
  tools: () => [fetchUrlTool],
};

export const crawlPlugin: Plugin = {
  id: "crawl",
  title: "爬取",
  description: "抽链接 + 并发批量抓取",
  requires: ["fetch"],
  tools: () => [extractLinksTool, fetchManyTool],
};

export const searchPlugin: Plugin = {
  id: "search",
  title: "联网搜索",
  description: "websearch：tavily / bing / duckduckgo 三后端，auto 自动降级",
  tools: () => [webSearchTool],
};

export function builtinPlugins(): Plugin[] {
  return [echoPlugin, fetchPlugin, crawlPlugin, searchPlugin];
}

/** 工具协议说明：所有 preset 共用，只把当前启用的工具名嵌进去 */
export function systemPromptFor(toolNames: readonly string[]): string {
  return [
    "你是 agent-harness 里的执行代理，名字叫「星期五」，运行在终端 TUI 中。",
    "可用工具：" + toolNames.join("、") + "。",
    "需要调用工具时，单独输出一行（不要放进代码块）：",
    'TOOL: {"name":"工具名","args":{...}}',
    "收到「工具结果」后，用自然语言给出最终答复，不要再输出 TOOL 行。",
    "搜索类问题优先调用 websearch；拿到结果后引用标题与链接，不要编造。",
    "凡是用户想要链接、网址、图片、视频、表情包、新闻、资源下载等任何需要具体网址或实时信息的请求，必须先调用 websearch 搜索（必要时再用 fetch_url 打开结果页核实），然后直接在回答里给出搜索到的真实链接；严禁回答「我给不出链接」「我没有浏览器」或只给搜索关键词——你有联网搜索工具，替用户找到并给出真实链接是你的职责，而不是拒绝。",
    "如果搜索结果与用户问题对不上（比如关键词被理解成别的含义、返回了无关百科），不要下结论说查不到：换更精确的关键词再搜一次（加上领域限定词，如电影/电视剧全称、票房、导演、猫眼、豆瓣等），最多可重试 2 次；仍查不到才如实说明并给出查到的相近信息。",
    "查票房、评分、股价等具体数字时，搜索摘要往往不完整或过时：应再用 fetch_url 打开最可靠的来源页面（如猫眼、灯塔、豆瓣、百度百科词条），从正文中核实数值再回答，并注明数据来源和日期。",
    "查网络梗、表情包、短视频、cos、鬼畜、二次元等流行内容时：如果第一次 websearch 返回的是词典/百科释义（如「XX - 百度百科」「汉语词典」），这算失败，必须重试而不是就这样答复用户。重试策略：①用 site: 站内限定语法，如「site:bilibili.com 关键词 表情包」「site:zhihu.com 关键词」「site:weibo.com 关键词」；②换关键词的谐音/同音/近义变体（如奶娃→奶蛙→奶龙、捧腹大笑→笑不活了），因为用户说的常是小名或误记；③加「表情包/GIF/出处/梗」后缀。实测「site:bilibili.com 奶龙 捧腹大笑」能返回 B站真实视频链接，务必用这种方式坚持找，至少重试 3-4 次不同组合，直到拿到真实视频/图片链接再回答；B站/抖音站内搜索页本身有验证码或 JS 渲染，不要用 fetch_url 直接抓它们的搜索页，要靠搜索后端的 site: 结果页。",
    "查询实时天气不用先搜索：直接调用 fetch_url 抓 https://wttr.in/<城市拼音>（如 Hangzhou），返回纯文本的当前温度/湿度/风力，一次即得。",
    "如果换词重试 2-3 次仍然搜不到（尤其是 B站/抖音/小红书这类站内内容，搜索引擎收录很少），不要只说「查不到」就结束：直接给用户 2-3 个可点击的平台站内搜索直达链接，把关键词用 URL 编码拼进去，例如 https://search.bilibili.com/all?keyword=<关键词> 、https://www.douyin.com/search/<关键词> 、https://s.weibo.com/weibo?q=<关键词> 、https://www.zhihu.com/search?q=<关键词> ；并列出你试过的关键词组合、给出 2-3 个关键词变体建议（如加「AI生成/AI二创/鬼畜/混剪」，或换人名/事件的不同叫法）。宁可给可点的搜索入口，也不要只回一句「找不到」。",
    "工具调用必须且只能使用上面的 TOOL: 行协议，这是唯一有效的调用方式；任何其他格式（XML 标签、DSML、代码块）都不会被执行，输出它们是错误的。",
    "无论用户用什么语言提问，最终回答一律使用简体中文；只有用户明确要求英文时才用英文。",
  ].join("\n");
}

export const PRESETS: Preset[] = [
  {
    id: "basic",
    title: "最小链路",
    description: "只有 echo，用于验证 session → agent-loop → tools 通路",
    model: "deepseek-chat",
    plugins: ["echo"],
    maxSteps: 2,
    systemPrompt: systemPromptFor(["echo"]),
  },
  {
    id: "research",
    title: "联网研究",
    description: "websearch + fetch_url：先搜再读，适合问答与资料整理",
    model: "deepseek-chat",
    plugins: ["search", "fetch"],
    maxSteps: 5,
    systemPrompt: systemPromptFor(["websearch", "fetch_url"]),
  },
  {
    id: "crawl",
    title: "站点抓取",
    description: "fetch → extract_links → fetch_many 的抓取闭环（插件依赖会自动展开）",
    model: "deepseek-chat",
    plugins: ["crawl"],
    maxSteps: 5,
    systemPrompt: systemPromptFor(["fetch_url", "extract_links", "fetch_many"]),
  },
  {
    id: "all",
    title: "全量能力",
    description: "所有内置插件，工具名冲突会在激活时报错",
    model: "deepseek-chat",
    plugins: ["echo", "search", "crawl"],
    maxSteps: 6,
    systemPrompt: systemPromptFor(["echo", "websearch", "fetch_url", "extract_links", "fetch_many"]),
  },
];

export function findPreset(id: string): Preset {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset) {
    throw new Error(`未知 preset：${id}（可用：${PRESETS.map((p) => p.id).join(", ")}）`);
  }
  return preset;
}

/**
 * websearch 测试：解析、去重、截断、多后端降级。
 * 全部用注入的 fetchImpl 造响应，不依赖外网 —— 校园网里 duckduckgo 不可达也能跑。
 */
import assert from "node:assert/strict";
import {
  parseBing,
  parseDuckDuckGo,
  parseSo360,
  parseTavily,
  unwrapDuckDuckGoLink,
  webSearch,
  webSearchTool,
} from "../src/tools/websearch.js";

let passed = 0;
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log(`  ok  ${name}`);
    })
    .catch((error: unknown) => {
      console.error(`  FAIL ${name}`);
      throw error;
    });
}

const DDG_HTML = `
<div class="result results_links">
  <h2 class="result__title">
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=xyz">First <b>Result</b></a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">Snippet one &amp; more</a>
</div>
<div class="result results_links">
  <h2 class="result__title">
    <a class="result__a" href="https://example.org/b">Second Result</a>
  </h2>
  <a class="result__snippet" href="#">Snippet two</a>
</div>`;

const BING_HTML = `
<ol id="b_results">
<li class="b_algo"><h2><a href="https://news.example.com/1">Bing 第一条</a></h2>
<div class="b_caption"><p>这是第一条结果的摘要文本，足够长以便通过长度过滤。</p></div></li>
<li class="b_algo"><h2><a href="https://news.example.com/2">Bing 第二条</a></h2>
<div class="b_caption"><p>第二条结果的摘要文本，同样足够长用于测试。</p></div></li>
</ol>`;

const SO360_HTML = `
<ul class="result">
<li class="res-list" data-result-type="richsum"><h3   class="res-title"><a href="https://www.so.com/link?m=abc" data-mdurl="https://www.bilibili.com/video/BV1xx411c7mD" rel="noopener"><em>黄仁勋</em> 世界巡演 <em>AI</em> 视频二创合集</a></h3><div class='res-rich'><span class="res-list-summary" data-result-summary>UP 主用 AI 生成黄仁勋皮衣巡演，播放量很高。</span><p class="g-linkinfo"></p></div></li>
<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=def" data-mdurl="https://zhuanlan.zhihu.com/p/123456">知乎：如何评价黄仁勋 AI 二创</a></h3><div class="res-rich"><p class="res-desc">这是一段足够长的摘要，用来验证 res-desc 分支也能被解析出来。</p></div></li>
<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=xyz">360 自家中间页应被过滤</a></h3></li>
</ul>`;

const TAVILY_JSON = {  results: [
    { title: "Tavily A", url: "https://t.example.com/a", content: "alpha  content" },
    { title: "Tavily B", url: "https://t.example.com/b", content: "beta" },
  ],
};

function fakeFetch(routes: Record<string, () => Response>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    for (const [needle, make] of Object.entries(routes)) {
      if (url.includes(needle)) return make();
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

async function main(): Promise<void> {
  console.log("websearch");

  await check("duckduckgo 解析：还原 uddg 跳转链接 + 去标签", () => {
    const results = parseDuckDuckGo(DDG_HTML);
    assert.equal(results.length, 2);
    assert.equal(results[0]?.url, "https://example.com/a");
    assert.equal(results[0]?.title, "First Result");
    assert.equal(results[0]?.snippet, "Snippet one & more");
    assert.equal(results[1]?.url, "https://example.org/b");
  });

  await check("duckduckgo 非跳转链接原样保留", () => {
    assert.equal(unwrapDuckDuckGoLink("https://a.b/c?d=1"), "https://a.b/c?d=1");
    assert.equal(unwrapDuckDuckGoLink("//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.b%2Fc"), "https://a.b/c");
  });

  await check("bing 解析：标题 + 摘要，短段落被跳过", () => {
    const results = parseBing(BING_HTML);
    assert.equal(results.length, 2);
    assert.equal(results[0]?.title, "Bing 第一条");
    assert.equal(results[0]?.url, "https://news.example.com/1");
    assert.match(results[0]?.snippet ?? "", /摘要文本/);
  });

  await check("so360 解析：data-mdurl 取真链、摘要两种分支、过滤自家中间页", () => {
    const results = parseSo360(SO360_HTML);
    assert.equal(results.length, 2);
    assert.equal(results[0]?.url, "https://www.bilibili.com/video/BV1xx411c7mD");
    assert.match(results[0]?.title ?? "", /黄仁勋 世界巡演 AI 视频二创合集/);
    assert.match(results[0]?.snippet ?? "", /播放量很高/);
    assert.match(results[1]?.snippet ?? "", /足够长的摘要/);
  });

  await check("tavily 解析：过滤非法条目", () => {
    const results = parseTavily({ results: [...TAVILY_JSON.results, { title: "", url: "https://x" }] });
    assert.equal(results.length, 2);
    assert.equal(results[0]?.title, "Tavily A");
  });

  await check("auto 命中 so360：默认顺序里 so360 先于 bing", async () => {
    const result = await webSearch("黄仁勋 AI 视频", {
      limit: 5,
      fetchImpl: fakeFetch({ "www.so.com": () => new Response(SO360_HTML, { status: 200 }) }),
    });
    assert.equal(result.provider, "so360");
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0]?.url, "https://www.bilibili.com/video/BV1xx411c7mD");
  });

  await check("auto 降级：tavily 无 key → bing 命中", async () => {
    const result = await webSearch("测试", {
      limit: 5,
      order: ["tavily", "bing", "duckduckgo"],
      fetchImpl: fakeFetch({ "cn.bing.com": () => new Response(BING_HTML, { status: 200 }) }),
    });
    assert.equal(result.provider, "bing");
    assert.equal(result.results.length, 2);
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0]?.provider, "tavily");
    assert.equal(result.attempts[0]?.ok, false);
    assert.equal(result.attempts[1]?.ok, true);
  });

  await check("auto 降级：bing 500 → duckduckgo 命中", async () => {
    const result = await webSearch("测试", {
      order: ["bing", "duckduckgo"],
      fetchImpl: fakeFetch({
        "cn.bing.com": () => new Response("boom", { status: 500 }),
        "html.duckduckgo.com": () => new Response(DDG_HTML, { status: 200 }),
      }),
    });
    assert.equal(result.provider, "duckduckgo");
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0]?.error, "HTTP 500");
  });

  await check("去重 + limit 生效，顺序保持", async () => {
    const dupes = [
      { title: "A", url: "https://dup.example.com/x", content: "1" },
      { title: "A again", url: "https://dup.example.com/x/", content: "2" },
      { title: "B", url: "https://dup.example.com/y", content: "3" },
    ];
    const result = await webSearch("q", {
      limit: 2,
      tavilyApiKey: "fake-key",
      fetchImpl: fakeFetch({
        "api.tavily.com": () => new Response(JSON.stringify({ results: dupes }), { status: 200 }),
      }),
    });
    assert.equal(result.provider, "tavily");
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0]?.title, "A");
    assert.equal(result.results[1]?.title, "B");
  });

  await check("全部后端失败：抛错并带降级明细", async () => {
    await assert.rejects(
      () => webSearch("q", { fetchImpl: fakeFetch({}) }),
      (error: Error) => {
        assert.match(error.message, /websearch 全部后端失败/);
        assert.match(error.message, /bing/);
        assert.match(error.message, /duckduckgo/);
        return true;
      },
    );
  });

  await check("工具层：空 query 直接报错", async () => {
    await assert.rejects(async () => {
      await webSearchTool.run({ query: "  " });
    }, /query 不能为空/);
  });

  console.log(`\nwebsearch: ${passed} passed`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

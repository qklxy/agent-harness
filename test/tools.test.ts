import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createDefaultRegistry } from "../src/tools/index.js";
import { fetchUrl, htmlToText } from "../src/tools/fetch-url.js";
import { extractLinks } from "../src/tools/extract-links.js";
import { fetchMany } from "../src/tools/fetch-many.js";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const PAGE = [
  "<!doctype html><html><head><title>demo</title>",
  "<style>body{color:red}</style>",
  "<script>var x = 1 < 2;</script></head><body>",
  "<h1>爬虫演示页</h1>",
  "<p>第一段 &amp; 实体</p>",
  '<a href="/detail/1">详情一</a>',
  '<a href="https://example.com/a">外链</a>',
  '<a href="/detail/1">详情一（重复）</a>',
  '<a href="#top">回到顶部</a>',
  '<a href="mailto:hi@example.com">邮件</a>',
  '<a href="/detail/2"><span>详情</span>二</a>',
  "</body></html>",
].join("");

async function main(): Promise<void> {
  // 1. HTML 转正文
  const text = htmlToText(PAGE);
  assert(text.includes("爬虫演示页"), "htmlToText: 保留正文");
  assert(text.includes("第一段 & 实体"), "htmlToText: 还原实体");
  assert(!text.includes("var x"), "htmlToText: 剔除 script");
  assert(!text.includes("color:red"), "htmlToText: 剔除 style");
  assert(!text.includes("<h1>"), "htmlToText: 去掉标签");

  // 2. 链接抽取：补全相对地址 + 去重 + 过滤伪协议
  const baseUrl = "http://127.0.0.1:9/";
  const links = extractLinks(PAGE, { baseUrl });
  assert(links.length === 3, `extractLinks: 去重后应 3 条，实际 ${links.length}`);
  assert(links[0]?.href === "http://127.0.0.1:9/detail/1", "extractLinks: 相对地址补全");
  assert(links[1]?.href === "https://example.com/a", "extractLinks: 绝对地址保留");
  assert(links[2]?.text === "详情 二", "extractLinks: 嵌套标签取锚文本");
  assert(!links.some((l) => l.href.startsWith("mailto:")), "extractLinks: 过滤 mailto");
  assert(extractLinks(PAGE, { baseUrl, limit: 1 }).length === 1, "extractLinks: limit 生效");
  assert(
    extractLinks(PAGE, { baseUrl, pattern: "^https://example" }).every((l) => l.href.startsWith("https://example")),
    "extractLinks: pattern 过滤",
  );

  // 3. fetch_url 打到本地 mock 服务（不依赖外网）
  const server = createServer((req, res) => {
    if (req.url === "/page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
      return;
    }
    if (req.url === "/api") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  try {
    const page = await fetchUrl(`${origin}/page`);
    assert(page.status === 200, "fetchUrl: 状态码");
    assert(page.contentType.includes("text/html"), "fetchUrl: content-type");
    assert(page.bytes > 0 && page.body.includes("<a href"), "fetchUrl: 原始 html 保留");
    assert(page.text.includes("爬虫演示页") && !page.text.includes("<a href"), "fetchUrl: text 已抽正文");

    const api = await fetchUrl(`${origin}/api`);
    assert(api.text === '{"ok":true}', "fetchUrl: 非 HTML 原样返回");

    const missing = await fetchUrl(`${origin}/nope`);
    assert(missing.status === 404, "fetchUrl: 404 不抛异常");

    // 4. 注册表端到端：fetch_url(format=html) -> extract_links
    const registry = createDefaultRegistry();
    assert(registry.has("fetch_url") && registry.has("extract_links"), "registry: 抓取与抽取工具已注册");
    assert(registry.has("fetch_many"), "registry: 并发抓取工具已注册");
    assert(registry.list().length === 5, "registry: 共 4 个工具");
    assert(registry.has("websearch"), "registry: websearch 已注册");

    const fetched = await registry.invoke("fetch_url", { url: `${origin}/page`, format: "html" });
    assert(fetched.ok && fetched.output.includes("status: 200"), "e2e: fetch_url 成功");

    const chained = await registry.invoke("extract_links", { html: fetched.output, baseUrl: origin });
    assert(chained.ok && chained.output.includes(`${origin}/detail/1`), "e2e: 跟随抓到详情链接");

    const bad = await registry.invoke("extract_links", { html: "   " });
    assert(!bad.ok, "e2e: 空 html 收敛为 ok:false");

    // 5. 并发抓取：顺序一致 + 单点失败不影响整批
    const batch = await fetchMany([`${origin}/page`, "http://127.0.0.1:1/nope", `${origin}/api`], { concurrency: 2 });
    assert(batch.length === 3, "fetchMany: 结果数量与入参一致");
    assert(batch[0]?.ok === true && batch[0]?.status === 200, "fetchMany: 首项成功");
    assert(batch[1]?.ok === false && typeof batch[1]?.error === "string", "fetchMany: 连接失败收敛为 ok:false");
    assert(batch[2]?.ok === true && batch[2]?.text === '{"ok":true}', "fetchMany: 顺序与入参一致");

    const many = await registry.invoke("fetch_many", { urls: [`${origin}/page`, `${origin}/api`], concurrency: 2 });
    assert(many.ok && many.output.includes("ok=2, failed=0"), "e2e: fetch_many 汇总正确");
    assert(many.output.indexOf(`${origin}/page`) < many.output.indexOf(`${origin}/api`), "e2e: fetch_many 保持入参顺序");

    const emptyBatch = await registry.invoke("fetch_many", { urls: [] });
    assert(!emptyBatch.ok, "e2e: 空 urls 收敛为 ok:false");

    const unknown = await registry.invoke("nope", {});
    assert(!unknown.ok && unknown.output.includes("unknown tool"), "e2e: 未注册工具收敛为 ok:false");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log("tools tests passed: fetch_url + extract_links + fetch_many, 4 tools registered");
}

main().catch((error: unknown) => {
  console.error("tools tests failed:", error);
  process.exit(1);
});

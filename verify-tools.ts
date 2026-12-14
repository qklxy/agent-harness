import { fetchUrlTool } from "./src/tools/fetch-url.js";

async function main() {
  const pdf = "https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0826/2026082600681_c.pdf";
  console.log("=== PDF + query 上市開支 ===");
  const r = await fetchUrlTool.run({ url: pdf, query: "上市開支" });
  console.log(r.slice(0, 1200));

  console.log("\n=== HTML with browser UA (百度百科) ===");
  const r2 = await fetchUrlTool.run({ url: "https://baike.baidu.com/item/北京中轴线", maxChars: 300 });
  console.log(r2.split("\n").slice(0, 6).join("\n"));
}
main().catch((e) => {
  console.error("ERR", e);
  process.exit(1);
});

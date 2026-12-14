import { webSearch } from "./src/tools/websearch.js";

async function main() {
  const qs = [
    "喝大水 练薄肌 睡大觉 最早提出者",
    "赵泠 知乎 回答数",
  ];
  for (const q of qs) {
    console.log("=====", q);
    const r = await webSearch(q, { limit: 5, order: ["so360"] });
    console.log("provider:", r.provider, "results:", r.results.length, "attempts:", JSON.stringify(r.attempts));
    for (const x of r.results) {
      console.log(" -", x.title.slice(0, 60), "|", x.url.slice(0, 80));
      console.log("   ", x.snippet.slice(0, 160));
    }
  }
}
main().catch((e) => {
  console.error("ERR", e);
  process.exit(1);
});

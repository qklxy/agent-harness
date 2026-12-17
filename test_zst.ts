import { fetchUrlTool } from "/home/hadoop/agent-harness/src/tools/fetch-url.js";

const out = await fetchUrlTool.run({
  url: "https://hf-mirror.com/datasets/KrisTHL181/zhihu-qa/resolve/main/meta/authors.jsonl.zst",
  query: "MarryMea",
});
console.log(out.slice(0, 800));

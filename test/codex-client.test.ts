import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  CodexClient,
  CodexHttpError,
  CodexTimeoutError,
} from "../src/llm/codex-client.js";
import { SSE_DONE, SseParser } from "../src/llm/sse.js";

type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => Promise<void> | void;

interface MockServer {
  baseUrl: string;
  errors: unknown[];
  close(): Promise<void>;
}

async function startServer(handler: Handler): Promise<MockServer> {
  const errors: unknown[] = [];
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      errors.push(error);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    errors,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function assertNoServerErrors(mock: MockServer): void {
  if (mock.errors.length > 0) throw mock.errors[0];
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 直接单测增量解析：跨分片、CRLF、注释行与 [DONE]。 */
function testSseParser(): void {
  const parser = new SseParser();
  assert.deepEqual(parser.feed('data: {"n":1}\n'), ['{"n":1}']);
  assert.deepEqual(parser.feed("data: par"), []);
  assert.deepEqual(parser.feed("tial\r\n\r\n"), ["partial"]);
  assert.deepEqual(parser.feed(": keep-alive\n\n"), []);
  assert.deepEqual(parser.feed(`data: ${SSE_DONE}\n\n`), []);
  assert.equal(parser.done, true);
  assert.deepEqual(parser.feed('data: {"late":true}\n'), []);
  assert.deepEqual(parser.end(), []);

  const tail = new SseParser();
  assert.deepEqual(tail.feed("data: tail"), []);
  assert.deepEqual(tail.end(), ["tail"], "末尾无换行时应在 end() 中产出");
}

/** 本地 mock 按 SSE 返回，同时校验请求体与鉴权头；首块故意切断 JSON。 */
async function testStreaming(): Promise<void> {
  const mock = await startServer(async (req, res) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer test-key");
    assert.equal(req.headers.accept, "text/event-stream");

    const body = JSON.parse(await readBody(req)) as {
      model: string;
      stream: boolean;
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(body.stream, true);
    assert.equal(body.model, "codex-test");
    assert.deepEqual(body.messages, [
      { role: "system", content: "be helpful" },
      { role: "user", content: "hi" },
    ]);

    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"Hel');
    await delay(5);
    res.write('lo"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":", world"}}]}\n\n');
    res.write(`data: ${SSE_DONE}\n\n`);
    res.end();
  });

  try {
    const client = new CodexClient({
      baseUrl: mock.baseUrl,
      apiKey: "test-key",
      model: "codex-test",
      timeoutMs: 2_000,
      maxRetries: 0,
    });
    const result = await client.complete({
      system: "be helpful",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.deepEqual(result, { text: "Hello, world" });
    assertNoServerErrors(mock);
  } finally {
    await mock.close();
  }
}

/** 500 后重试成功；指数退避只用于延迟，不改变结果。 */
async function testRetryOnServerError(): Promise<void> {
  let attempts = 0;
  const mock = await startServer(async (req, res) => {
    attempts += 1;
    await readBody(req);
    if (attempts === 1) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"temporary"}');
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
    );
  });

  try {
    const client = new CodexClient({
      baseUrl: mock.baseUrl,
      timeoutMs: 2_000,
      maxRetries: 1,
      retryDelayMs: 5,
    });
    const result = await client.complete({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(result.text, "ok");
    assert.equal(attempts, 2, "5xx 应重试一次");
    assertNoServerErrors(mock);
  } finally {
    await mock.close();
  }
}

/** 400 不应重试。 */
async function testNonRetryableClientError(): Promise<void> {
  let attempts = 0;
  const mock = await startServer(async (req, res) => {
    attempts += 1;
    await readBody(req);
    res.writeHead(400, { "content-type": "application/json" });
    res.end('{"error":"bad request"}');
  });

  try {
    const client = new CodexClient({
      baseUrl: mock.baseUrl,
      timeoutMs: 2_000,
      maxRetries: 3,
      retryDelayMs: 1,
    });
    await assert.rejects(
      client.complete({ system: "sys", messages: [] }),
      (error: unknown) =>
        error instanceof CodexHttpError &&
        error.status === 400 &&
        error.retryable === false,
    );
    assert.equal(attempts, 1, "4xx 不应重试");
    assertNoServerErrors(mock);
  } finally {
    await mock.close();
  }
}

/** 超时后按 maxRetries 重试，最终抛 CodexTimeoutError。 */
async function testTimeoutRetries(): Promise<void> {
  let attempts = 0;
  const mock = await startServer((req, res) => {
    attempts += 1;
    const timer = setTimeout(() => {
      if (!res.destroyed) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"choices":[{"delta":{"content":"late"}}]}\n\ndata: [DONE]\n\n',
        );
      }
    }, 200);
    res.on("close", () => clearTimeout(timer));
  });

  try {
    const client = new CodexClient({
      baseUrl: mock.baseUrl,
      timeoutMs: 30,
      maxRetries: 1,
      retryDelayMs: 5,
    });
    await assert.rejects(
      client.complete({ system: "sys", messages: [] }),
      (error: unknown) => error instanceof CodexTimeoutError,
    );
    assert.equal(attempts, 2, "超时后应重试一次");
    assertNoServerErrors(mock);
  } finally {
    await mock.close();
  }
}

async function main(): Promise<void> {
  testSseParser();
  await testStreaming();
  await testRetryOnServerError();
  await testNonRetryableClientError();
  await testTimeoutRetries();
  console.log("codex-client tests passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

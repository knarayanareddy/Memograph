import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { WebSocketServer } from "ws";

import { MemographClient } from "./client.js";
import { MemographError } from "./validation.js";

interface CapturedRequest {
  url: string;
  method: string;
  body: unknown;
  apiKey: string | null;
}

function stubFetch(
  captured: CapturedRequest[],
  respond: (request: CapturedRequest) => Response,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: CapturedRequest = {
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      apiKey: new Headers(init?.headers).get("X-API-Key"),
    };
    captured.push(request);
    return respond(request);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("client sends the API key and parses JSON", async () => {
  const captured: CapturedRequest[] = [];
  const client = new MemographClient({
    baseUrl: "https://example.test/api/",
    apiKey: "test-key",
    fetchImpl: stubFetch(captured, () =>
      jsonResponse({ status: "ok", version: "0.2.0" }),
    ),
  });
  const health = await client.health();
  assert.equal(health.status, "ok");
  assert.equal(captured.length, 1);
  assert.match(captured[0]!.url, /\/api\/health$/);
  assert.equal(captured[0]!.apiKey, "test-key");
});

test("client validates constructor options", () => {
  assert.throws(
    () => new MemographClient({ baseUrl: "", apiKey: "k" }),
    MemographError,
  );
  assert.throws(
    () => new MemographClient({ baseUrl: "not a url", apiKey: "k" }),
    MemographError,
  );
  assert.throws(
    () => new MemographClient({ baseUrl: "ftp://example.test", apiKey: "k" }),
    MemographError,
  );
  assert.throws(
    () => new MemographClient({ baseUrl: "https://example.test", apiKey: "  " }),
    MemographError,
  );
});

test("client posts JSON bodies", async () => {
  const captured: CapturedRequest[] = [];
  const client = new MemographClient({
    baseUrl: "https://example.test",
    apiKey: "k",
    fetchImpl: stubFetch(captured, () =>
      jsonResponse({
        success: true,
        skipped: false,
        skip_reason: null,
        error: null,
        fact_id: "fact_123",
      }),
    ),
  });
  const result = await client.remember({
    topic_id: "project_stack",
    content: "Uses FastAPI",
    source: "sdk",
  });
  assert.equal(result.fact_id, "fact_123");
  assert.equal(captured[0]!.method, "POST");
  assert.deepEqual(captured[0]!.body, {
    topic_id: "project_stack",
    content: "Uses FastAPI",
    source: "sdk",
  });
});

test("client maps every REST endpoint to the contract in api/app.py", async () => {
  const captured: CapturedRequest[] = [];
  const client = new MemographClient({
    baseUrl: "https://example.test",
    apiKey: "k",
    fetchImpl: stubFetch(captured, (request) => {
      if (request.url.endsWith("/recall?query=what+framework%3F&top_k=5&verify=true")) {
        return jsonResponse([]);
      }
      if (request.url.endsWith("/forget")) return jsonResponse({ forgotten: true });
      if (request.url.endsWith("/update")) return jsonResponse({ updated: true });
      if (request.url.endsWith("/context")) {
        return jsonResponse({
          text: "ctx",
          total_tokens: 3,
          index_tokens: 1,
          topic_tokens: 2,
          topics_loaded: [],
          pressure_level: "low",
          available_input: 6144,
        });
      }
      if (request.url.endsWith("/dream")) {
        return jsonResponse({
          run_id: "dream_1",
          skipped: true,
          skip_reason: "interval",
          status: "skipped",
          operations_applied: 0,
          facts_created: 0,
          facts_merged: 0,
          contradictions_resolved: 0,
          confidence_promoted: 0,
          error: null,
          duration_ms: 0,
          gate_report: null,
        });
      }
      if (request.url.endsWith("/prune")) return jsonResponse({ pointers_removed: 0 });
      if (request.url.endsWith("/index")) return jsonResponse({ index: "# Memograph Index" });
      if (request.url.endsWith("/grep")) return jsonResponse([]);
      if (request.url.endsWith("/openapi.json")) return jsonResponse({ openapi: "3.1.0" });
      return jsonResponse({ status: "ok" });
    }),
  });

  assert.deepEqual(await client.recall("what framework?", 5, true), []);
  assert.deepEqual(await client.forget("project_stack"), { forgotten: true });
  assert.deepEqual(await client.forget("project_stack", "fact_1"), { forgotten: true });
  assert.deepEqual(
    await client.update({ topic_id: "project_stack", fact_id: "fact_1", new_content: "x" }),
    { updated: true },
  );
  assert.equal((await client.context({ query: "FastAPI", max_topics: 2 })).text, "ctx");
  assert.equal((await client.dream(true)).status, "skipped");
  assert.deepEqual(await client.prune(), { pointers_removed: 0 });
  assert.equal((await client.index()).index, "# Memograph Index");
  assert.deepEqual(await client.grep({ pattern: "fastapi", regex: false }), []);
  assert.deepEqual(await client.openapi(), { openapi: "3.1.0" });

  const forget = captured.find((request) => request.url.endsWith("/forget"));
  assert.deepEqual(forget?.body, { topic_id: "project_stack", fact_id: null });
  const dream = captured.find((request) => request.url.endsWith("/dream"));
  assert.deepEqual(dream?.body, { force: true });
  const grep = captured.find((request) => request.url.endsWith("/grep"));
  assert.deepEqual(grep?.body, { pattern: "fastapi", regex: false });
  const context = captured.find((request) => request.url.endsWith("/context"));
  assert.deepEqual(context?.body, { query: "FastAPI", max_topics: 2 });
  for (const request of captured) {
    assert.equal(request.apiKey, "k");
  }
});

test("client raises a typed error on non-2xx responses", async () => {
  const client = new MemographClient({
    baseUrl: "https://example.test",
    apiKey: "bad",
    fetchImpl: async () => new Response("unauthorized", { status: 401 }),
  });
  await assert.rejects(
    () => client.status(),
    (error: unknown) => {
      assert.ok(error instanceof MemographError);
      assert.equal(error.status, 401);
      assert.equal(error.body, "unauthorized");
      assert.match(error.message, /401/);
      return true;
    },
  );
});

test("client raises a typed error on non-JSON error bodies", async () => {
  const client = new MemographClient({
    baseUrl: "https://example.test",
    apiKey: "k",
    fetchImpl: async () =>
      new Response("<html>bad gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
  });
  await assert.rejects(
    () => client.health(),
    (error: unknown) => {
      assert.ok(error instanceof MemographError);
      assert.equal(error.status, 502);
      assert.equal(error.body, "<html>bad gateway</html>");
      assert.match(error.message, /bad gateway/);
      return true;
    },
  );
});

interface WsServerHandle {
  baseUrl: string;
  closed: Promise<{ code: number; reason: string }>;
  close(): Promise<void>;
}

async function startEventsServer(
  onConnection: (
    key: string | undefined,
    ws: import("ws").WebSocket,
  ) => void,
): Promise<WsServerHandle> {
  let resolveClosed!: (value: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClosed = resolve;
  });
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ server, path: "/events" });
  wss.on("connection", (ws, request) => {
    ws.on("close", (code, reason) => {
      resolveClosed({ code, reason: reason.toString("utf8") });
    });
    onConnection(request.headers["x-api-key"] as string | undefined, ws);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    closed,
    async close() {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("breaking out of for await closes the WebSocket", async () => {
  const handle = await startEventsServer((key, ws) => {
    if (key !== "good-key") {
      ws.close(1008, "Invalid API key");
      return;
    }
    ws.send(JSON.stringify({ type: "memory.remembered", payload: { topic: "a" }, timestamp: "t" }));
    ws.send(JSON.stringify({ type: "memory.remembered", payload: { topic: "b" }, timestamp: "t" }));
  });
  try {
    const client = new MemographClient({ baseUrl: handle.baseUrl, apiKey: "good-key" });
    const seen: string[] = [];
    for await (const event of client.events()) {
      seen.push(event.type);
      break;
    }
    assert.deepEqual(seen, ["memory.remembered"]);
    const closed = await Promise.race([
      handle.closed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("socket was not closed")), 2000),
      ),
    ]);
    assert.ok(closed.code === 1000 || closed.code === 1005);
  } finally {
    await handle.close();
  }
});

test("an auth rejection surfaces as a MemographError from the iterator", async () => {
  const handle = await startEventsServer((key, ws) => {
    if (key !== "good-key") {
      ws.close(1008, "Invalid API key");
    }
  });
  try {
    const client = new MemographClient({ baseUrl: handle.baseUrl, apiKey: "bad-key" });
    const subscription = client.events();
    await assert.rejects(
      () => subscription.next(),
      (error: unknown) => {
        assert.ok(error instanceof MemographError);
        assert.match(error.message, /1008/);
        assert.match(error.message, /Invalid API key/);
        return true;
      },
    );
    assert.equal(subscription.closeCode, 1008);
    assert.equal(subscription.closeReason, "Invalid API key");
  } finally {
    await handle.close();
  }
});

test("events() yields queued messages and closes cleanly", async () => {
  const handle = await startEventsServer((_key, ws) => {
    ws.send(JSON.stringify({ type: "memory.remembered", payload: {}, timestamp: "t" }));
    ws.close(1000, "done");
  });
  try {
    const client = new MemographClient({ baseUrl: handle.baseUrl, apiKey: "good-key" });
    const types: string[] = [];
    for await (const event of client.events()) {
      types.push(event.type);
    }
    assert.deepEqual(types, ["memory.remembered"]);
  } finally {
    await handle.close();
  }
});

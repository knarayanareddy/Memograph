# TypeScript SDK

The [`memograph-sdk` package](https://github.com/knarayanareddy/Memograph/tree/main/sdk/typescript)
lives in `sdk/typescript`. It requires Node.js 22.5+ because `LocalMemograph`
uses experimental `node:sqlite`.

## Install

```bash
npm install memograph-sdk
```

## REST and WebSocket client

```ts
import { MemographClient } from "memograph-sdk";

const client = new MemographClient({
  baseUrl: "https://memograph.example.com",
  apiKey: process.env.MEMOGRAPH_API_KEY!,
});

const health = await client.health();
await client.remember({
  topic_id: "project_stack",
  content: "Uses FastAPI",
  source: "sdk",
});
const context = await client.context({ query: "FastAPI" });
console.log(context.text);

const events = client.events();
for await (const event of events) {
  console.log(event.type);
  if (event.type === "memory.remembered") events.close();
}
```

`MemographClient` covers every REST endpoint, accepts an injected `fetch`
implementation for testing, and raises `MemographError` on non-2xx responses.
The constructor rejects an empty `baseUrl` (non-http(s) values are refused) or
an empty `apiKey`. The WebSocket client sends the API key in handshake headers,
not the URL.

`events()` returns an async iterator. Breaking out of `for await` (or throwing
inside the loop body) calls `return()`/`throw()`, which closes the WebSocket.
A clean server close (code 1000) ends the iteration; an abnormal close such as
authentication rejection (code 1008) rejects `next()` with a `MemographError`.
`subscription.closeCode` and `subscription.closeReason` expose the close
frame details.

## Local SQLite store

```ts
import { LocalMemograph } from "memograph-sdk";

const mg = new LocalMemograph({ basePath: ".memograph" });
await mg.open();
const result = await mg.remember("project_stack", "Uses FastAPI", "app");
console.log(result.fact_id, await mg.status());
await mg.close();
```

Run local-store programs with:

```bash
node --experimental-sqlite your-script.js
```

`LocalMemograph` implements topics, facts, generated JSON/Markdown views, index
limits, keyword recall, context budgeting, transcript archiving, grep, offline
consolidation, SHA-256 stable IDs, and startup reconciliation. It is offline and
does not call an LLM provider.

It follows the Python store's validation rules: fact content must be non-empty,
free of NUL bytes, and at most 1000 characters; confidence must be `verified`,
`observed`, `inferred`, or `stale`; topic names are kept on one line; existing
topics keep their name and merge tags; `recall` rejects non-finite `topK` and
clamps it to 1-50; `grepTranscripts` rejects an empty pattern and its regex mode
is case-insensitive. `open()` on a store that is already open throws, and a
failed `open()` closes its database handle. Local `grepTranscripts` returns
`{ session_id, role, content, created_at }` while the REST `POST /grep` returns
`{ session_id, line, snippet }` records for transcript lines.

## Development

```bash
cd sdk/typescript
npm ci
npm test
npm run typecheck
```

`npm test` compiles TypeScript and runs `node:test` suites for the REST/WebSocket
client and the local SQLite store. CI runs `npm ci` and `npm test` on Node.js
22. See [Releasing](RELEASING.md) for npm publishing.

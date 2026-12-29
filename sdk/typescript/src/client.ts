import WebSocket from "ws";

import type {
  ContextRequest,
  ContextResult,
  DreamResult,
  EventSubscription,
  GrepRequest,
  HealthResponse,
  IndexResponse,
  MemographEvent,
  PruneResponse,
  RememberRequest,
  Status,
  TopicFile,
  UpdateRequest,
  WriteResult,
} from "./types.js";
import { MemographError } from "./validation.js";

export interface MemographClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface PendingNext {
  resolve: (result: IteratorResult<MemographEvent>) => void;
  reject: (error: Error) => void;
}

class WsEventSubscription implements EventSubscription {
  private readonly queue: MemographEvent[] = [];
  private readonly waiters: PendingNext[] = [];
  private closed = false;
  private closedByCaller = false;
  private socketError: string | null = null;
  private failure: MemographError | null = null;
  private code: number | null = null;
  private reason: string | null = null;

  constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => {
      try {
        const event = JSON.parse(String(data)) as MemographEvent;
        this.push(event);
      } catch {
        // Ignore malformed frames; the server only emits JSON events.
      }
    });
    ws.on("close", (code: number, reason: Buffer) => {
      this.code = code;
      this.reason = reason.toString("utf8") || null;
      const abnormal = !this.closedByCaller && code !== 1005 && code !== 1000;
      if (abnormal) {
        const detail = this.reason ? `: ${this.reason}` : "";
        const cause = this.socketError ? ` (${this.socketError})` : "";
        this.failure = new MemographError(`WebSocket closed (${code})${detail}${cause}`);
      }
      this.close(false);
    });
    ws.on("error", (error: Error) => {
      this.socketError = error.message;
    });
  }

  get closeCode(): number | null {
    return this.code;
  }

  get closeReason(): string | null {
    return this.reason;
  }

  private push(event: MemographEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: event });
    } else {
      this.queue.push(event);
    }
  }

  async next(): Promise<IteratorResult<MemographEvent>> {
    const queued = this.queue.shift();
    if (queued) return { done: false, value: queued };
    if (this.closed) {
      if (this.failure) throw this.failure;
      return { done: true, value: undefined };
    }
    return new Promise<IteratorResult<MemographEvent>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<MemographEvent> {
    return this;
  }

  /** Releases the socket when a `for await` loop breaks or returns early. */
  async return(): Promise<IteratorResult<MemographEvent>> {
    this.close();
    return { done: true, value: undefined };
  }

  /** Releases the socket and rethrows when a `for await` body throws. */
  async throw(error?: unknown): Promise<IteratorResult<MemographEvent>> {
    this.close();
    throw error instanceof Error ? error : new MemographError(String(error ?? "iterator aborted"));
  }

  close(terminate = true): void {
    if (terminate) this.closedByCaller = true;
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      if (this.failure) {
        waiter.reject(this.failure);
      } else {
        waiter.resolve({ done: true, value: undefined });
      }
    }
    if (
      terminate &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      this.ws.close();
    }
  }
}

export class MemographClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: MemographClientOptions) {
    if (!options.baseUrl || !options.baseUrl.trim()) {
      throw new MemographError("baseUrl must be a non-empty http(s) URL");
    }
    let parsed: URL;
    try {
      parsed = new URL(options.baseUrl);
    } catch {
      throw new MemographError(`Invalid baseUrl ${JSON.stringify(options.baseUrl)}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new MemographError("baseUrl must use http or https");
    }
    if (typeof options.apiKey !== "string" || !options.apiKey.trim()) {
      throw new MemographError("apiKey must be a non-empty string");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "") + "/";
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const url = new URL(path.replace(/^\//, ""), this.baseUrl).toString();
    const headers = new Headers(init.headers);
    headers.set("X-API-Key", this.apiKey);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const response = await this.fetchImpl(url, {
      ...init,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let body: unknown = text;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        // Keep the raw text for error reporting.
      }
    }
    if (!response.ok) {
      throw new MemographError(
        `Memograph API returned ${response.status}: ${text}`,
        response.status,
        body,
      );
    }
    return body as T;
  }

  private jsonBody(value: unknown): string {
    return JSON.stringify(value);
  }

  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>("health");
  }

  openapi(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("openapi.json");
  }

  status(): Promise<Status> {
    return this.request<Status>("status");
  }

  remember(payload: RememberRequest): Promise<WriteResult> {
    return this.request<WriteResult>("remember", {
      method: "POST",
      body: this.jsonBody(payload),
    });
  }

  recall(query: string, topK = 3, verify = false): Promise<TopicFile[]> {
    const params = new URLSearchParams({ query, top_k: String(topK), verify: String(verify) });
    return this.request<TopicFile[]>(`recall?${params.toString()}`);
  }

  forget(topicId: string, factId?: string): Promise<{ forgotten: boolean }> {
    return this.request<{ forgotten: boolean }>("forget", {
      method: "POST",
      body: this.jsonBody({ topic_id: topicId, fact_id: factId ?? null }),
    });
  }

  update(payload: UpdateRequest): Promise<{ updated: boolean }> {
    return this.request<{ updated: boolean }>("update", {
      method: "POST",
      body: this.jsonBody(payload),
    });
  }

  context(payload: ContextRequest): Promise<ContextResult> {
    return this.request<ContextResult>("context", {
      method: "POST",
      body: this.jsonBody(payload),
    });
  }

  dream(force = false): Promise<DreamResult> {
    return this.request<DreamResult>("dream", {
      method: "POST",
      body: this.jsonBody({ force }),
    });
  }

  prune(): Promise<PruneResponse> {
    return this.request<PruneResponse>("prune", { method: "POST" });
  }

  index(): Promise<IndexResponse> {
    return this.request<IndexResponse>("index");
  }

  grep(payload: GrepRequest): Promise<Array<Record<string, unknown>>> {
    return this.request<Array<Record<string, unknown>>>("grep", {
      method: "POST",
      body: this.jsonBody(payload),
    });
  }

  events(): EventSubscription {
    const url = new URL("events", this.baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url.toString(), {
      headers: { "X-API-Key": this.apiKey },
    });
    return new WsEventSubscription(ws);
  }
}

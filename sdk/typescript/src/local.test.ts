import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { LocalMemograph } from "./local.js";
import { MemographError, assertTopicId, stableId } from "./validation.js";

async function withStore(fn: (mg: LocalMemograph, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "memograph-ts-"));
  const mg = new LocalMemograph({ basePath: dir });
  await mg.open();
  try {
    await fn(mg, dir);
  } finally {
    await mg.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("local store persists facts, views, context, and dream state", async () => {
  await withStore(async (mg, dir) => {
    const result = await mg.remember(
      "project_stack",
      "Uses FastAPI and SQLite",
      "test",
    );
    assert.equal(result.success, true);
    assert.ok(result.fact_id?.startsWith("fact_"));

    const status = await mg.status();
    assert.equal(status.provider, "none");
    assert.equal(status.topics.total, 1);
    assert.equal(status.topics.total_facts, 1);

    const topics = await mg.recall("FastAPI");
    assert.equal(topics.length, 1);
    assert.equal(topics[0]?.topic_id, "project_stack");

    const context = await mg.buildContext("FastAPI");
    assert.match(context.text, /FastAPI/);
    assert.ok(context.topics_loaded.includes("project_stack"));

    const index = await mg.index();
    assert.match(index, /project_stack/);
    assert.ok(existsSync(join(dir, "MEMORY.md")));
    assert.ok(existsSync(join(dir, "topics", "project_stack.json")));
    assert.ok(existsSync(join(dir, "topics", "project_stack.md")));

    const dream = await mg.dreamNow(true);
    assert.equal(dream.status, "completed");
    assert.notEqual((await mg.status()).last_consolidated, null);

    const updated = await mg.update("project_stack", result.fact_id!, {
      newContent: "Uses FastAPI and PostgreSQL",
    });
    assert.equal(updated, true);
    assert.match((await mg.recall("PostgreSQL"))[0]?.facts[0]?.content ?? "", /PostgreSQL/);

    assert.equal(await mg.forget("project_stack"), true);
    assert.equal((await mg.status()).topics.total, 0);
  });
});

test("local store archives transcripts and validates grep patterns", async () => {
  await withStore(async (mg) => {
    await mg.startSession("session_1");
    await mg.archiveTurn("user", "Uses FastAPI");
    await mg.archiveTurn("assistant", "SQLite is canonical");
    assert.equal((await mg.recentSignals()).length, 2);
    assert.equal((await mg.grepTranscripts("FastAPI")).length, 1);
    // Regex grep is case-insensitive, matching Python re.IGNORECASE.
    assert.equal((await mg.grepTranscripts("fastapi", 20, true)).length, 1);
    assert.equal((await mg.grepTranscripts("FASTAPI", 20, true)).length, 1);
    await assert.rejects(
      () => mg.grepTranscripts("[", 20, true),
      MemographError,
    );
    await assert.rejects(() => mg.grepTranscripts(""), MemographError);
    assert.deepEqual(await mg.grepTranscripts("FastAPI", 0), []);
    await mg.endSession();
  });
});

test("close ends the open session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memograph-ts-"));
  const mg = new LocalMemograph({ basePath: dir });
  await mg.open();
  try {
    await mg.startSession("session_close");
    await mg.archiveTurn("user", "hello");
  } finally {
    await mg.close();
  }
  const raw = new DatabaseSync(join(dir, "memograph.db"));
  try {
    const row = raw
      .prepare("SELECT ended_at, turn_count FROM sessions WHERE session_id = ?")
      .get("session_close") as { ended_at: string | null; turn_count: number } | undefined;
    assert.ok(row?.ended_at);
    assert.equal(row?.turn_count, 1);
  } finally {
    raw.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("remember validates content, confidence, and topic names like Python", async () => {
  await withStore(async (mg, dir) => {
    await assert.rejects(
      () => mg.remember("project_stack", "x", "s", { confidence: "bogus" as never }),
      MemographError,
    );
    await assert.rejects(() => mg.remember("project_stack", "bad\x00byte"), MemographError);
    await assert.rejects(() => mg.remember("project_stack", "x".repeat(1001)), MemographError);
    await assert.rejects(() => mg.remember("project_stack", "   "), MemographError);

    const ok = await mg.remember("project_stack", "a".repeat(1000), "s");
    assert.equal(ok.success, true);

    await mg.remember("other_topic", "value", "s", { topicName: "Evil\n# injected" });
    const index = readFileSync(join(dir, "MEMORY.md"), "utf8");
    assert.ok(!index.split("\n").some((line) => line.startsWith("# injected")));
    const md = readFileSync(join(dir, "topics", "other_topic.md"), "utf8");
    assert.match(md, /^# Topic: Evil # injected$/m);
  });
});

test("existing topics merge tags and keep their name", async () => {
  await withStore(async (mg) => {
    await mg.remember("project_stack", "first", "s", {
      tags: ["zeta", "alpha"],
      topicName: "My Stack",
    });
    await mg.remember("project_stack", "second", "s", {
      tags: ["beta", "alpha"],
      topicName: "Other Name",
    });
    const topics = await mg.recall("Stack");
    assert.equal(topics.length, 1);
    assert.equal(topics[0]?.topic_name, "My Stack");
    assert.deepEqual(topics[0]?.tags, ["alpha", "beta", "zeta"]);
  });
});

test("identical writes in the same tick do not collide on fact_id", async () => {
  await withStore(async (mg) => {
    const first = await mg.remember("project_stack", "same content", "s");
    const second = await mg.remember("project_stack", "same content", "s");
    assert.notEqual(first.fact_id, second.fact_id);
    assert.equal((await mg.status()).topics.total_facts, 2);
  });
});

test("open() is not reentrant and releases the handle when reconcile fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memograph-ts-"));
  try {
    const mg = new LocalMemograph({ basePath: dir });
    await mg.open();
    await assert.rejects(() => mg.open(), /already open/);
    await mg.close();

    // Block MEMORY.md with a non-empty directory so reconcile cannot write it.
    rmSync(join(dir, "MEMORY.md"), { force: true });
    mkdirSync(join(dir, "MEMORY.md", "blocker"), { recursive: true });
    writeFileSync(join(dir, "MEMORY.md", "blocker", "file"), "x");
    const broken = new LocalMemograph({ basePath: dir });
    await assert.rejects(() => broken.open());
    await assert.rejects(
      () => broken.open(),
      (error: unknown) => error instanceof Error && !/already open/.test(error.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed view write keeps the original error and the fact stays in SQLite", async () => {
  await withStore(async (mg, dir) => {
    const topicsDir = join(dir, "topics");
    // Remove the directory and put a file in its place; mkdir/write must fail.
    await rm(topicsDir, { recursive: true, force: true });
    writeFileSync(topicsDir, "not a directory");
    await assert.rejects(() => mg.remember("project_stack", "stored anyway", "s"));
    await rm(topicsDir, { force: true });
    mkdirSync(topicsDir, { recursive: true });
    mg.reconcile();
    assert.equal((await mg.status()).topics.total_facts, 1);
    assert.ok(existsSync(join(topicsDir, "project_stack.md")));
  });
});

test("recall clamps topK and rejects non-finite values", async () => {
  await withStore(async (mg) => {
    await mg.remember("project_stack", "Uses FastAPI", "s");
    await mg.remember("other_topic", "Also FastAPI", "s");
    await assert.rejects(() => mg.recall("FastAPI", Number.NaN), MemographError);
    await assert.rejects(() => mg.recall("FastAPI", Number.POSITIVE_INFINITY), MemographError);
    assert.equal((await mg.recall("FastAPI", 0)).length, 1);
    assert.equal((await mg.recall("FastAPI", -5)).length, 1);
    assert.equal((await mg.recall("FastAPI", 10_000)).length, 2);
  });
});

test("update validates content and confidence", async () => {
  await withStore(async (mg) => {
    const result = await mg.remember("project_stack", "Uses FastAPI", "s");
    await assert.rejects(
      () =>
        mg.update("project_stack", result.fact_id!, {
          newConfidence: "bogus" as never,
        }),
      MemographError,
    );
    await assert.rejects(
      () =>
        mg.update("project_stack", result.fact_id!, {
          newContent: "bad\x00byte",
        }),
      MemographError,
    );
    assert.equal(
      await mg.update("project_stack", result.fact_id!, { newContent: "Uses Redis" }),
      true,
    );
  });
});

test("validation helpers are deterministic and strict", () => {
  assert.throws(() => assertTopicId("../escape"), MemographError);
  assert.equal(assertTopicId("project_stack"), "project_stack");
  assert.equal(stableId("same-input"), stableId("same-input"));
  assert.notEqual(stableId("a"), stableId("b"));
});

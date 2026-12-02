import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AmuxConfigSchema, type AmuxPaths } from "../src/config.js";
import { AmuxEngine } from "../src/core/engine.js";
import { handoffSession } from "../src/core/handoff.js";
import { openDatabase } from "../src/store/db.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../tests/fixtures");

function setupTestEngine(logFile?: string) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "amux-engine-test-"));
  const paths: AmuxPaths = {
    homeDir,
    configPath: path.join(homeDir, "config.json"),
    dbPath: path.join(homeDir, "amux.db"),
    runsDir: path.join(homeDir, "runs"),
  };

  const mockCli = path.join(FIXTURES_DIR, "mock-cli.mjs");
  const extraLogArgs = logFile ? ["--log-file", logFile] : [];

  const config = AmuxConfigSchema.parse({
    defaultHarness: "custom:mock",
    defaultWaitMs: 5000,
    maxConcurrency: 4,
    maxDepth: 1,
    adapters: {
      "custom:mock": {
        type: "custom",
        command: process.execPath,
        promptMode: "arg",
        outputFormat: "json",
        createArgs: [mockCli, ...extraLogArgs, "-p", "{{prompt}}"],
        resumeArgs: [mockCli, ...extraLogArgs, "-p", "{{prompt}}", "--resume", "{{sessionId}}"],
        permissionArgs: {},
        extract: {
          sessionId: "$.session_id",
          resultText: "$.result",
        },
        env: {},
      },
    },
  });

  const db = openDatabase(paths.dbPath);
  const engine = new AmuxEngine(db, config, paths);
  return {
    homeDir,
    db,
    engine,
    cleanup: () => {
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    },
  };
}

test("engine: per-session FIFO serialization & cross-session concurrency", async () => {
  const tmpLog = path.join(os.tmpdir(), `amux-fifo-${Date.now()}.jsonl`);
  const { engine, cleanup } = setupTestEngine(tmpLog);

  try {
    // 1. Create initial session
    const first = await engine.dispatch({
      newSession: { title: "FIFO test", cwd: process.cwd() },
      prompt: "init",
    });
    assert.equal(first.run.status, "completed");

    // 2. Dispatch two concurrent requests to the SAME session with delay
    const p1 = engine.dispatch({
      sessionId: first.session.id,
      prompt: "[slow] task-A",
      waitMs: 5000,
    });
    const p2 = engine.dispatch({
      sessionId: first.session.id,
      prompt: "task-B",
      waitMs: 5000,
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.run.status, "completed");
    assert.equal(r2.run.status, "completed");

    const lines = fs
      .readFileSync(tmpLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { phase: string; prompt: string; ts: number });

    const aEnd = lines.find((e) => e.prompt.includes("task-A") && e.phase === "end")!;
    const bStart = lines.find((e) => e.prompt === "task-B" && e.phase === "start")!;
    assert.ok(bStart.ts >= aEnd.ts, `Expected task-B to start after task-A ended (${bStart.ts} >= ${aEnd.ts})`);

    // 3. Dispatch two slow requests to DIFFERENT sessions in parallel -> total time < 700ms (each is 400ms)
    const t0 = Date.now();
    const [d1, d2] = await Promise.all([
      engine.dispatch({
        newSession: { title: "Parallel 1", cwd: process.cwd() },
        prompt: "[slow] p1",
        waitMs: 5000,
      }),
      engine.dispatch({
        newSession: { title: "Parallel 2", cwd: process.cwd() },
        prompt: "[slow] p2",
        waitMs: 5000,
      }),
    ]);
    const elapsed = Date.now() - t0;
    assert.equal(d1.run.status, "completed");
    assert.equal(d2.run.status, "completed");
    assert.ok(elapsed < 750, `Expected parallel execution under 750ms, took ${elapsed}ms`);
  } finally {
    await engine.drainAll();
    cleanup();
    fs.rmSync(tmpLog, { force: true });
  }
});

test("engine: hybrid wait_ms timeout, polling, cancellation, handoff, and recursion guard", async () => {
  const { engine, cleanup } = setupTestEngine();

  try {
    // 1. Hybrid timeout -> returns running, then getRun completes
    const asyncRes = await engine.dispatch({
      newSession: { title: "Async job", cwd: process.cwd() },
      prompt: "[slow] background work",
      waitMs: 40,
    });
    assert.ok(asyncRes.run.status === "queued" || asyncRes.run.status === "running");

    const finished = await engine.getRun(asyncRes.run.id, 5000);
    assert.equal(finished.run.status, "completed");
    assert.match(finished.run.resultText ?? "", /background work/);

    // 2. Cancellation
    const toCancel = await engine.dispatch({
      sessionId: asyncRes.session.id,
      prompt: "[slow] cancel me",
      waitMs: 30,
    });
    const cancelRes = engine.cancelRun(toCancel.run.id);
    assert.equal(cancelRes.cancelled, true);
    const afterCancel = await engine.getRun(toCancel.run.id, 3000);
    assert.equal(afterCancel.run.status, "cancelled");

    // 3. Handoff archives source and injects context into target
    const handoffRes = await handoffSession(engine, {
      sourceSessionId: asyncRes.session.id,
      targetHarness: "custom:mock",
      handoffSummary: "Auth service migrated to JWT",
      initialPrompt: "Write integration tests",
      waitMs: 5000,
    });
    assert.equal(handoffRes.sourceSession.status, "archived");
    assert.equal(handoffRes.targetSession.parentSessionId, asyncRes.session.id);
    assert.equal(handoffRes.dispatch?.run.status, "completed");
    assert.match(handoffRes.dispatch?.run.resultText ?? "", /Auth service migrated to JWT/);

    // 4. Recursion depth guard
    const prevDepth = process.env.AMUX_DEPTH;
    process.env.AMUX_DEPTH = "1";
    try {
      await assert.rejects(
        engine.dispatch({
          newSession: { title: "Nested", cwd: process.cwd() },
          prompt: "should fail",
        }),
        /Recursion guard triggered/,
      );
    } finally {
      if (prevDepth === undefined) {
        delete process.env.AMUX_DEPTH;
      } else {
        process.env.AMUX_DEPTH = prevDepth;
      }
    }
  } finally {
    await engine.drainAll();
    cleanup();
  }
});

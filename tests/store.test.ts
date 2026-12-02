import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openDatabase, recoverInterruptedRuns } from "../src/store/db.js";
import { createRun, getRun, markRunStarted } from "../src/store/runs.js";
import {
  bindNativeSession,
  createSession,
  getSession,
  listSessions,
  updateSession,
} from "../src/store/sessions.js";

test("store: session CRUD, hybrid FTS5 + CJK search, and interrupted run recovery", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amux-store-test-"));
  const dbPath = path.join(tmpDir, "amux.db");
  const runsDir = path.join(tmpDir, "runs");
  const db = openDatabase(dbPath);

  try {
    const s1 = createSession(db, {
      title: "支付模块 OAuth 重构",
      summary: "完成了 refresh token 轮换逻辑，待补充单元测试",
      tags: ["auth", "payment"],
      cwd: "/repo/payments",
      harness: "claude",
    });

    const s2 = createSession(db, {
      title: "Frontend dashboard chart polish",
      summary: "Fixed responsive SVG tooltip clipping on mobile",
      tags: ["ui", "charts"],
      cwd: "/repo/web",
      harness: "codex",
    });

    assert.ok(s1.id.startsWith("ses_"));
    assert.equal(getSession(db, s1.id)?.title, "支付模块 OAuth 重构");

    // English FTS5 search
    const engHits = listSessions(db, { query: "tooltip" });
    assert.equal(engHits.length, 1);
    assert.equal(engHits[0]?.id, s2.id);

    // Chinese unsegmented substring search
    const cjkHits1 = listSessions(db, { query: "支付" });
    assert.equal(cjkHits1.length, 1);
    assert.equal(cjkHits1[0]?.id, s1.id);

    const cjkHits2 = listSessions(db, { query: "单元测试" });
    assert.equal(cjkHits2.length, 1);
    assert.equal(cjkHits2[0]?.id, s1.id);

    // Update & archive filtering
    bindNativeSession(db, s1.id, "native_123");
    assert.equal(getSession(db, s1.id)?.nativeSessionId, "native_123");

    updateSession(db, { sessionId: s2.id, status: "archived" });
    assert.equal(listSessions(db, { status: "active" }).length, 1);
    assert.equal(listSessions(db, { status: "archived" }).length, 1);
    assert.equal(listSessions(db, { status: "all" }).length, 2);

    // Interrupted runs recovery
    const rQueued = createRun(db, {
      sessionId: s1.id,
      harness: "claude",
      prompt: "run 1",
      runsDir,
    });
    const rRunning = createRun(db, {
      sessionId: s1.id,
      harness: "claude",
      prompt: "run 2",
      runsDir,
    });
    markRunStarted(db, rRunning.id);

    const recovered = recoverInterruptedRuns(db);
    assert.equal(recovered, 2);
    assert.equal(getRun(db, rQueued.id)?.status, "failed");
    assert.equal(getRun(db, rRunning.id)?.status, "failed");
    assert.match(getRun(db, rRunning.id)?.errorMessage ?? "", /restart/i);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

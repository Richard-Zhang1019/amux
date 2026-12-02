import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpAdapter } from "../src/adapters/acp.js";
import { buildAgyArgs, parseAgyStreamEvent } from "../src/adapters/agy.js";
import { buildClaudeArgs } from "../src/adapters/claude.js";
import { buildCodexArgs } from "../src/adapters/codex.js";
import { CustomCliAdapter } from "../src/adapters/custom.js";
import type { NormalizedEvent, RunRequest } from "../src/adapters/types.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../tests/fixtures");

function makeBaseReq(overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    runId: "run_test",
    cwd: process.cwd(),
    prompt: "hello",
    permissionPolicy: "accept-edits",
    nextDepth: 1,
    signal: new AbortController().signal,
    onEvent: () => undefined,
    ...overrides,
  };
}

test("adapters: builtin CLI argument builders", () => {
  const claudeCreate = buildClaudeArgs(makeBaseReq({ model: "sonnet", addDirs: ["/extra"] }));
  assert.deepEqual(claudeCreate, [
    "-p",
    "hello",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompts",
    "none",
    "--model",
    "sonnet",
    "--permission-mode",
    "acceptEdits",
    "--add-dir",
    "/extra",
  ]);

  const claudeResume = buildClaudeArgs(
    makeBaseReq({ nativeSessionId: "cid_1", permissionPolicy: "readonly" }),
  );
  assert.ok(claudeResume.includes("--resume"));
  assert.ok(claudeResume.includes("cid_1"));
  assert.ok(claudeResume.includes("--restricted"));

  const codexCreate = buildCodexArgs(makeBaseReq({ cwd: "/repo", permissionPolicy: "full-auto" }));
  assert.deepEqual(codexCreate, ["exec", "--json", "-C", "/repo", "--full-auto", "hello"]);

  const codexResume = buildCodexArgs(
    makeBaseReq({ nativeSessionId: "tid_9", permissionPolicy: "readonly" }),
  );
  assert.deepEqual(codexResume, ["exec", "resume", "--json", "-s", "read-only", "tid_9", "hello"]);

  const agyResume = buildAgyArgs(makeBaseReq({ nativeSessionId: "agy_1", permissionPolicy: "accept-edits" }));
  assert.deepEqual(agyResume, [
    "-p",
    "hello",
    "--output-format",
    "stream-json",
    "--resume",
    "agy_1",
    "--mode",
    "accept-edits",
    "--sandbox",
  ]);
});

test("adapters: AgyAdapter stream-json event parser", () => {
  const initEv = parseAgyStreamEvent({
    event: "init",
    conversation_id: "conv_123",
    init: { cwd: "/repo" },
  });
  assert.equal(initEv.nativeSessionId, "conv_123");

  const deltaEv = parseAgyStreamEvent({
    event: "step_update",
    step_update: {
      conversation_id: "conv_123",
      step_index: 4,
      state: "ACTIVE",
      step_type: "agent_response",
      text_delta: "SILVER-HAWK-99",
    },
  });
  assert.equal(deltaEv.nativeSessionId, "conv_123");
  assert.equal(deltaEv.textDelta, "SILVER-HAWK-99");

  const resultEv = parseAgyStreamEvent({
    event: "result",
    result: {
      conversation_id: "conv_123",
      status: "SUCCESS",
      response: "SILVER-HAWK-99\n",
      usage: { input_tokens: 15810, output_tokens: 103 },
    },
  });
  assert.equal(resultEv.nativeSessionId, "conv_123");
  assert.equal(resultEv.finalResultText, "SILVER-HAWK-99");
  assert.deepEqual(resultEv.usage, {
    inputTokens: 15810,
    outputTokens: 103,
    costUsd: undefined,
  });
});

test("adapters: CustomCliAdapter create, capture session_id, and resume", async () => {
  const mockCli = path.join(FIXTURES_DIR, "mock-cli.mjs");
  const adapter = new CustomCliAdapter("custom:mock", {
    type: "custom",
    command: process.execPath,
    promptMode: "arg",
    outputFormat: "json",
    createArgs: [mockCli, "-p", "{{prompt}}"],
    resumeArgs: [mockCli, "-p", "{{prompt}}", "--resume", "{{sessionId}}"],
    permissionArgs: {},
    extract: {
      sessionId: "$.session_id",
      resultText: "$.result",
    },
    env: {},
  });

  const events1: NormalizedEvent[] = [];
  const out1 = await adapter.execute(
    makeBaseReq({
      prompt: "first turn",
      onEvent: (e) => events1.push(e),
    }),
  );

  assert.ok(out1.nativeSessionId?.startsWith("mock_ses_"));
  assert.match(out1.resultText, /\[created:/);
  assert.match(out1.resultText, /depth=1/);
  assert.ok(events1.some((e) => e.type === "session_bound"));

  const out2 = await adapter.execute(
    makeBaseReq({
      prompt: "second turn",
      nativeSessionId: out1.nativeSessionId,
    }),
  );
  assert.equal(out2.nativeSessionId, out1.nativeSessionId);
  assert.match(out2.resultText, new RegExp(`\\[resumed:${out1.nativeSessionId}\\]`));
});

test("adapters: AcpAdapter initialize, permission policy, session/load resume, and cancel", async () => {
  const mockAcp = path.join(FIXTURES_DIR, "mock-acp.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amux-acp-test-"));

  try {
    const adapter = new AcpAdapter("acp:mock", {
      type: "acp",
      command: process.execPath,
      args: [mockAcp],
      env: {},
    });

    // 1. readonly denies edit permission
    const roOut = await adapter.execute(
      makeBaseReq({
        cwd: tmpDir,
        prompt: "turn 1",
        permissionPolicy: "readonly",
      }),
    );
    assert.ok(roOut.nativeSessionId?.startsWith("acp_ses_"));
    assert.match(roOut.resultText, /editAllowed=false/);

    // 2. accept-edits allows edit permission and resumes via session/load
    const rwOut = await adapter.execute(
      makeBaseReq({
        cwd: tmpDir,
        prompt: "turn 2",
        nativeSessionId: roOut.nativeSessionId,
        permissionPolicy: "accept-edits",
      }),
    );
    assert.equal(rwOut.nativeSessionId, roOut.nativeSessionId);
    assert.match(rwOut.resultText, /editAllowed=true/);

    // 3. cancellation sends session/cancel and aborts cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    await assert.rejects(
      adapter.execute(
        makeBaseReq({
          cwd: tmpDir,
          prompt: "[slow] long task",
          signal: ac.signal,
        }),
      ),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureAmuxDirs, loadConfig } from "../src/config.js";
import { AmuxEngine } from "../src/core/engine.js";
import { syncAntigravityConversations } from "../src/core/sync.js";
import { openDatabase } from "../src/store/db.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_ENTRY = path.join(ROOT_DIR, "dist/src/index.js");
const MOCK_CLI = path.join(ROOT_DIR, "tests/fixtures/mock-cli.mjs");

function parseToolJson(res: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.notEqual(res.isError, true, `Unexpected MCP tool error: ${JSON.stringify(res.content)}`);
  const content = res.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text;
  assert.ok(text, "Expected text content from MCP tool");
  return JSON.parse(text) as Record<string, unknown>;
}

test("mcp e2e: stdio server tools list, dispatch, resume, update, and handoff", async () => {
  const amuxHome = fs.mkdtempSync(path.join(os.tmpdir(), "amux-mcp-e2e-"));
  fs.writeFileSync(
    path.join(amuxHome, "config.json"),
    JSON.stringify({
      defaultHarness: "custom:mock",
      defaultWaitMs: 5000,
      adapters: {
        "custom:mock": {
          type: "custom",
          command: process.execPath,
          promptMode: "arg",
          outputFormat: "json",
          createArgs: [MOCK_CLI, "-p", "{{prompt}}"],
          resumeArgs: [MOCK_CLI, "-p", "{{prompt}}", "--resume", "{{sessionId}}"],
          permissionArgs: {},
          extract: {
            sessionId: "$.session_id",
            resultText: "$.result",
          },
        },
      },
    }),
    "utf8",
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_ENTRY, "mcp"],
    env: {
      ...process.env,
      AMUX_HOME: amuxHome,
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "amux-e2e-test", version: "0.1.0" });

  try {
    await client.connect(transport);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "amux_cancel_run",
      "amux_dispatch",
      "amux_get_run",
      "amux_handoff_session",
      "amux_list_adapters",
      "amux_list_sessions",
      "amux_register_session",
      "amux_sync_sessions",
      "amux_update_session",
    ]);

    const adaptersRes = parseToolJson(await client.callTool({ name: "amux_list_adapters", arguments: {} }));
    assert.equal(adaptersRes.defaultHarness, "custom:mock");

    // 1. Create and dispatch
    const createRes = parseToolJson(
      await client.callTool({
        name: "amux_dispatch",
        arguments: {
          new_session: {
            title: "订单服务性能优化",
            cwd: ROOT_DIR,
            tags: ["orders", "perf"],
          },
          prompt: "Profile slow SQL query",
        },
      }),
    );
    const session1 = createRes.session as { id: string; nativeSessionId: string };
    const run1 = createRes.run as { id: string; status: string; resultText: string };
    assert.equal(run1.status, "completed");
    assert.match(run1.resultText, /\[created:/);

    // 2. Search session via amux_list_sessions
    const listRes = parseToolJson(
      await client.callTool({
        name: "amux_list_sessions",
        arguments: { query: "订单" },
      }),
    );
    const listed = listRes.sessions as Array<{ id: string }>;
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, session1.id);

    // 3. Resume same session
    const resumeRes = parseToolJson(
      await client.callTool({
        name: "amux_dispatch",
        arguments: {
          session_id: session1.id,
          prompt: "Add composite index",
        },
      }),
    );
    const run2 = resumeRes.run as { id: string; status: string; resultText: string };
    assert.equal(run2.status, "completed");
    assert.match(run2.resultText, new RegExp(`\\[resumed:${session1.nativeSessionId}\\]`));

    // 4. Update rolling summary
    const updateRes = parseToolJson(
      await client.callTool({
        name: "amux_update_session",
        arguments: {
          session_id: session1.id,
          summary: "Added composite index on orders(user_id, created_at)",
        },
      }),
    );
    assert.match((updateRes.session as { summary: string }).summary, /composite index/);

    // 5. Inspect run via amux_get_run
    const getRunRes = parseToolJson(
      await client.callTool({
        name: "amux_get_run",
        arguments: { run_id: run2.id },
      }),
    );
    assert.equal((getRunRes.run as { status: string }).status, "completed");

    // 6. Handoff session
    const handoffRes = parseToolJson(
      await client.callTool({
        name: "amux_handoff_session",
        arguments: {
          source_session_id: session1.id,
          target_harness: "custom:mock",
          handoff_summary: "Index added; next verify query plan",
          initial_prompt: "Run EXPLAIN ANALYZE",
        },
      }),
    );
    assert.equal((handoffRes.sourceSession as { status: string }).status, "archived");
    const handoffDispatch = handoffRes.dispatch as { run: { status: string; resultText: string } };
    assert.equal(handoffDispatch.run.status, "completed");
    assert.match(handoffDispatch.run.resultText, /Run EXPLAIN ANALYZE/);

    // 7. Register host-native session, increment turn, verify dispatch guard, and handoff to CLI
    const regRes = parseToolJson(
      await client.callTool({
        name: "amux_register_session",
        arguments: {
          title: "Antigravity 原生鉴权排查",
          cwd: ROOT_DIR,
          harness: "antigravity-native",
          native_session_id: "conv_native_123",
          summary: "Investigating OAuth token refresh",
          tags: ["auth", "native"],
        },
      }),
    );
    const nativeSession = regRes.session as {
      id: string;
      harness: string;
      nativeSessionId: string;
      turnCount: number;
    };
    assert.equal(nativeSession.harness, "antigravity-native");
    assert.equal(nativeSession.nativeSessionId, "conv_native_123");
    assert.equal(nativeSession.turnCount, 1);

    const nativeSearch = parseToolJson(
      await client.callTool({
        name: "amux_list_sessions",
        arguments: { query: "鉴权" },
      }),
    );
    const nativeListed = nativeSearch.sessions as Array<{ id: string }>;
    assert.equal(nativeListed.length, 1);
    assert.equal(nativeListed[0]?.id, nativeSession.id);

    const nativeUpdated = parseToolJson(
      await client.callTool({
        name: "amux_update_session",
        arguments: {
          session_id: nativeSession.id,
          summary: "Located race condition in refresh lock",
          increment_turn: true,
        },
      }),
    );
    assert.equal((nativeUpdated.session as { turnCount: number }).turnCount, 2);

    const guardRes = await client.callTool({
      name: "amux_dispatch",
      arguments: {
        session_id: nativeSession.id,
        prompt: "Try CLI dispatch on native session",
      },
    });
    assert.equal(guardRes.isError, true);

    const nativeHandoff = parseToolJson(
      await client.callTool({
        name: "amux_handoff_session",
        arguments: {
          source_session_id: nativeSession.id,
          target_harness: "custom:mock",
          handoff_summary: "Found refresh lock race; handoff to CLI for patch",
          initial_prompt: "Apply lock fix",
        },
      }),
    );
    assert.equal((nativeHandoff.sourceSession as { status: string }).status, "archived");
    const nativeHandoffDispatch = nativeHandoff.dispatch as {
      run: { status: string; resultText: string };
    };
    assert.equal(nativeHandoffDispatch.run.status, "completed");
    assert.match(nativeHandoffDispatch.run.resultText, /Apply lock fix/);

    // 8. Bulk sync via amux_sync_sessions (idempotent + preserves richer summary)
    const sync1 = parseToolJson(
      await client.callTool({
        name: "amux_sync_sessions",
        arguments: {
          sessions: [
            {
              title: "PR Review Assistant Setup",
              cwd: ROOT_DIR,
              native_session_id: "conv_sync_1",
              summary: "PR review session",
              tags: ["pr"],
            },
            {
              title: "WiFi 优化",
              cwd: "outside-of-project",
              native_session_id: "conv_sync_2",
              summary: "WiFi latency troubleshooting",
            },
          ],
        },
      }),
    );
    assert.equal(sync1.created, 2);
    assert.equal(sync1.updated, 0);

    const syncedSessions = sync1.sessions as Array<{ id: string; nativeSessionId: string }>;
    const syncedPrId = syncedSessions.find((s) => s.nativeSessionId === "conv_sync_1")!.id;

    // Enrich summary manually
    parseToolJson(
      await client.callTool({
        name: "amux_update_session",
        arguments: {
          session_id: syncedPrId,
          summary: "Rich custom summary about PR #42 review",
        },
      }),
    );

    // Re-sync same native IDs: must be idempotent and preserve richer summary
    const sync2 = parseToolJson(
      await client.callTool({
        name: "amux_sync_sessions",
        arguments: {
          sessions: [
            {
              title: "PR Review Assistant Setup",
              cwd: ROOT_DIR,
              native_session_id: "conv_sync_1",
              summary: "Short raw summary",
              tags: ["extra"],
            },
            {
              title: "WiFi 优化",
              cwd: "outside-of-project",
              native_session_id: "conv_sync_2",
              summary: "WiFi latency troubleshooting",
            },
          ],
        },
      }),
    );
    assert.equal(sync2.created, 0);
    assert.equal(sync2.updated, 2);
    const reSyncedPr = (sync2.sessions as Array<{ nativeSessionId: string; summary: string; tags: string[] }>).find(
      (s) => s.nativeSessionId === "conv_sync_1",
    )!;
    assert.equal(reSyncedPr.summary, "Rich custom summary about PR #42 review");
    assert.ok(reSyncedPr.tags.includes("pr") && reSyncedPr.tags.includes("extra"));
  } finally {
    await client.close();
    fs.rmSync(amuxHome, { recursive: true, force: true });
  }
});

test("sync: syncAntigravityConversations paginates, filters frontdesk/excluded IDs, and upserts idempotently", async () => {
  const prevHome = process.env.AMUX_HOME;
  const amuxHome = fs.mkdtempSync(path.join(os.tmpdir(), "amux-sync-test-"));
  process.env.AMUX_HOME = amuxHome;

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as { pageToken?: string };
      res.writeHead(200, { "Content-Type": "application/json" });
      if (!body.pageToken) {
        res.end(
          JSON.stringify({
            conversations: [
              {
                id: "conv_frontdesk",
                metadata: { projectId: "outside-of-project" },
                annotations: { title: "Amux Single Entry Controller Setup" },
                state: { summary: "/amux 这条会话作为单入口总控" },
              },
              {
                id: "conv_excluded",
                metadata: { projectId: "proj_amux" },
                annotations: { title: "Current Self" },
                state: { summary: "Exclude me" },
              },
              {
                id: "conv_pr",
                metadata: { projectId: "proj_other", tags: ["review"] },
                annotations: { title: "PR Review Assistant Setup" },
                state: { summary: "Review PRs via /pr-review" },
              },
            ],
            nextPageToken: "page2",
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            conversations: [
              {
                id: "conv_amux_project",
                metadata: { projectId: "proj_amux" },
                annotations: { title: "Feature Work" },
                state: { summary: "Implement feature X" },
              },
            ],
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const lsAddress = `127.0.0.1:${addr.port}`;

  const paths = {
    homeDir: amuxHome,
    configPath: path.join(amuxHome, "config.json"),
    dbPath: path.join(amuxHome, "amux.db"),
    runsDir: path.join(amuxHome, "runs"),
  };
  ensureAmuxDirs(paths);
  const config = loadConfig(paths);
  const db = openDatabase(paths.dbPath);
  const engine = new AmuxEngine(db, config, paths);

  try {
    const first = await syncAntigravityConversations(engine, {
      lsAddress,
      csrfToken: "test-token",
      excludeIds: ["conv_excluded"],
      currentProjectId: "proj_amux",
      currentProjectCwd: "/repo/amux",
    });
    assert.equal(first.total, 2);
    assert.equal(first.created, 2);
    assert.equal(first.updated, 0);
    assert.equal(first.skipped, 2);

    const amuxProj = first.sessions.find((s) => s.nativeSessionId === "conv_amux_project");
    assert.equal(amuxProj?.cwd, "/repo/amux");
    const prProj = first.sessions.find((s) => s.nativeSessionId === "conv_pr");
    assert.equal(prProj?.cwd, "project:proj_other");

    // Second sync should be idempotent
    const second = await syncAntigravityConversations(engine, {
      lsAddress,
      csrfToken: "test-token",
      excludeIds: ["conv_excluded"],
      currentProjectId: "proj_amux",
      currentProjectCwd: "/repo/amux",
    });
    assert.equal(second.total, 2);
    assert.equal(second.created, 0);
    assert.equal(second.updated, 2);
  } finally {
    db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(amuxHome, { recursive: true, force: true });
    if (prevHome === undefined) {
      delete process.env.AMUX_HOME;
    } else {
      process.env.AMUX_HOME = prevHome;
    }
  }
});

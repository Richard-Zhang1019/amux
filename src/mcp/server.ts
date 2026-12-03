import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { PermissionPolicySchema, ensureAmuxDirs, getAmuxPaths, loadConfig } from "../config.js";
import { AmuxEngine } from "../core/engine.js";
import { handoffSession } from "../core/handoff.js";
import { syncAntigravityConversations } from "../core/sync.js";
import { openDatabase } from "../store/db.js";

function okResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: message,
      },
    ],
  };
}

export function createAmuxMcpServer(engine: AmuxEngine): McpServer {
  const server = new McpServer({
    name: "amux",
    version: "0.1.0",
  });

  server.registerTool(
    "amux_list_adapters",
    {
      description:
        "Probe available local agent harness adapters (claude, codex, agy, acp:*, custom:*) and return the default harness.",
      inputSchema: {},
    },
    async () => {
      try {
        const data = await engine.listAdapters();
        return okResult(data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "amux_list_sessions",
    {
      description:
        "List or search existing amux work sessions by semantic keywords (hybrid FTS5 + substring), cwd, harness, or status. Returns both host-native sessions (e.g. harness='antigravity-native', with nativeSessionId for send_message and conversation:// links) and CLI/ACP sessions (claude, codex, agy, etc.).",
      inputSchema: {
        query: z.string().optional().describe("Search keywords across title, summary, tags, and cwd"),
        cwd: z.string().optional().describe("Filter by exact working directory path"),
        harness: z.string().optional().describe("Filter by harness adapter ID"),
        status: z.enum(["active", "archived", "all"]).optional().default("active"),
        limit: z.number().int().min(1).max(100).optional().default(20),
      },
    },
    async (args) => {
      try {
        const sessions = engine.listSessions({
          query: args.query,
          cwd: args.cwd,
          harness: args.harness,
          status: args.status,
          limit: args.limit,
        });
        return okResult({ sessions });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "amux_register_session",
    {
      description:
        "Register a host-native worker session (such as an Antigravity subagent created via invoke_subagent) in amux's SQLite index so it supports FTS5/CJK search, rolling summaries, archiving, and cross-harness handoff.",
      inputSchema: {
        title: z.string().min(1).describe("Concise descriptive title for the topic/task"),
        cwd: z.string().min(1).describe("Absolute working directory path for this session"),
        harness: z
          .string()
          .min(1)
          .optional()
          .default("antigravity-native")
          .describe("Host-native harness identifier (defaults to 'antigravity-native')"),
        native_session_id: z
          .string()
          .min(1)
          .describe("Native conversation or subagent ID returned by the host"),
        summary: z.string().optional().describe("Initial semantic summary of the session scope"),
        tags: z.array(z.string()).optional().describe("Topic/domain tags for future search"),
        parent_session_id: z
          .string()
          .optional()
          .describe("Optional parent amux session ID when handing off from an existing session"),
        turn_count: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(1)
          .describe("Initial turn count (defaults to 1)"),
      },
    },
    async (args) => {
      try {
        const session = engine.registerSession({
          title: args.title,
          cwd: args.cwd,
          harness: args.harness,
          nativeSessionId: args.native_session_id,
          summary: args.summary,
          tags: args.tags,
          parentSessionId: args.parent_session_id,
          turnCount: args.turn_count,
        });
        return okResult({ session });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "amux_sync_sessions",
    {
      description:
        "Bulk-register or sync existing host-native sessions (such as Antigravity conversations) idempotently into amux's SQLite index. Deduplicates by (harness, native_session_id) and preserves richer existing summaries.",
      inputSchema: {
        sessions: z
          .array(
            z.object({
              title: z.string().min(1),
              cwd: z.string().min(1),
              harness: z.string().min(1).optional().default("antigravity-native"),
              native_session_id: z.string().min(1),
              summary: z.string().optional(),
              tags: z.array(z.string()).optional(),
              parent_session_id: z.string().optional(),
              turn_count: z.number().int().min(0).optional().default(1),
            }),
          )
          .optional()
          .describe("Batch of host-native sessions to upsert idempotently"),
        from_antigravity: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "When true, query Antigravity ConversationService/ListConversations automatically using environment variables",
          ),
        exclude_ids: z
          .array(z.string())
          .optional()
          .describe("Native conversation IDs to skip (such as the current front-desk conversation)"),
        include_frontdesk: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include conversations whose title/summary looks like an /amux front-desk chat"),
      },
    },
    async (args) => {
      try {
        if (args.from_antigravity) {
          const res = await syncAntigravityConversations(engine, {
            excludeIds: args.exclude_ids,
            includeFrontdesk: args.include_frontdesk,
          });
          return okResult(res);
        }
        if (!args.sessions || args.sessions.length === 0) {
          return errorResult(
            new Error("Provide 'sessions' array or set 'from_antigravity: true'."),
          );
        }
        const res = engine.syncSessions(
          args.sessions.map((s) => ({
            title: s.title,
            cwd: s.cwd,
            harness: s.harness,
            nativeSessionId: s.native_session_id,
            summary: s.summary,
            tags: s.tags,
            parentSessionId: s.parent_session_id,
            turnCount: s.turn_count,
          })),
        );
        return okResult({ ...res, skipped: 0 });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "amux_dispatch",
    {
      description:
        "Dispatch a user request either to an existing session (via session_id) or to a brand-new session (via new_session). Waits up to wait_ms (default 15000ms) for completion; if still running, returns run status 'running' and run.id so you can poll with amux_get_run.",
      inputSchema: {
        session_id: z.string().optional().describe("Existing amux session ID to resume (mutually exclusive with new_session)"),
        new_session: z
          .object({
            title: z.string().min(1).describe("Concise descriptive title for the topic/task"),
            cwd: z.string().min(1).describe("Absolute working directory path for this session"),
            harness: z.string().optional().describe("Harness adapter ID (defaults to config.defaultHarness)"),
            model: z.string().optional().describe("Optional model override"),
            permission_policy: PermissionPolicySchema.optional().describe("Permission level for headless execution"),
            tags: z.array(z.string()).optional().describe("Topic/domain tags for future search"),
            initial_summary: z.string().optional().describe("Initial semantic summary of the session scope"),
          })
          .optional()
          .describe("Specification for creating a new session (mutually exclusive with session_id)"),
        prompt: z.string().min(1).describe("Complete, self-contained task prompt to send to the target session"),
        wait_ms: z
          .number()
          .int()
          .min(0)
          .max(120000)
          .optional()
          .describe("Milliseconds to wait before returning running status (0 for immediate async)"),
      },
    },
    async (args) => {
      try {
        const result = await engine.dispatch({
          sessionId: args.session_id,
          newSession: args.new_session
            ? {
                title: args.new_session.title,
                cwd: args.new_session.cwd,
                harness: args.new_session.harness,
                model: args.new_session.model,
                permissionPolicy: args.new_session.permission_policy,
                tags: args.new_session.tags,
                initialSummary: args.new_session.initial_summary,
              }
            : undefined,
          prompt: args.prompt,
          waitMs: args.wait_ms,
        });
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "amux_get_run",
    {
      description:
        "Check status, recent progress events, and final result of an amux run. Optionally waits up to wait_ms if still running.",
      inputSchema: {
        run_id: z.string().min(1).describe("Run ID returned by amux_dispatch or amux_handoff_session"),
        wait_ms: z.number().int().min(0).max(120000).optional().default(0),
        tail_events: z.number().int().min(0).max(100).optional().default(10),
      },
    },
    async (args) => {
      try {
        const result = await engine.getRun(args.run_id, args.wait_ms, args.tail_events);
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "amux_update_session",
    {
      description:
        "Update a session's rolling semantic summary, title, tags, native_session_id, turn count, or archive/reactivate status. Always refresh summary after meaningful progress to keep future routing accurate.",
      inputSchema: {
        session_id: z.string().min(1),
        title: z.string().optional(),
        summary: z.string().optional(),
        tags: z.array(z.string()).optional(),
        status: z.enum(["active", "archived"]).optional(),
        native_session_id: z.string().optional(),
        increment_turn: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const session = engine.updateSession({
          sessionId: args.session_id,
          title: args.title,
          summary: args.summary,
          tags: args.tags,
          status: args.status,
          nativeSessionId: args.native_session_id,
          incrementTurn: args.increment_turn,
        });
        if (!session) {
          return errorResult(new Error(`Session '${args.session_id}' not found.`));
        }
        return okResult({ session });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "amux_cancel_run",
    {
      description: "Cancel a queued or running amux run.",
      inputSchema: {
        run_id: z.string().min(1),
      },
    },
    async (args) => {
      try {
        const result = engine.cancelRun(args.run_id);
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "amux_handoff_session",
    {
      description:
        "Hand off context from an existing session into a fresh session (optionally switching harness or cwd), archive the source session by default, and optionally dispatch an initial prompt.",
      inputSchema: {
        source_session_id: z.string().min(1),
        target_harness: z.string().optional(),
        target_cwd: z.string().optional(),
        target_model: z.string().optional(),
        target_permission_policy: PermissionPolicySchema.optional(),
        handoff_summary: z.string().min(1).describe("Distilled context, changed files, and pending items"),
        title: z.string().optional(),
        archive_source: z.boolean().optional().default(true),
        initial_prompt: z.string().optional(),
        wait_ms: z.number().int().min(0).max(120000).optional(),
      },
    },
    async (args) => {
      try {
        const result = await handoffSession(engine, {
          sourceSessionId: args.source_session_id,
          targetHarness: args.target_harness,
          targetCwd: args.target_cwd,
          targetModel: args.target_model,
          targetPermissionPolicy: args.target_permission_policy,
          handoffSummary: args.handoff_summary,
          title: args.title,
          archiveSource: args.archive_source,
          initialPrompt: args.initial_prompt,
          waitMs: args.wait_ms,
        });
        return okResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

export async function runMcpStdioServer(): Promise<void> {
  const paths = getAmuxPaths();
  ensureAmuxDirs(paths);
  const config = loadConfig(paths);
  const db = openDatabase(paths.dbPath);
  const engine = new AmuxEngine(db, config, paths);
  const server = createAmuxMcpServer(engine);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await engine.drainAll();
      await server.close();
    } catch {
      // Ignore cleanup errors on exit
    } finally {
      try {
        db.close();
      } catch {
        // Ignore
      }
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await server.connect(transport);
}

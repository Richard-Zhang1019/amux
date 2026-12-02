import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { NormalizedEvent } from "../adapters/types.js";

export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface RunUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface RunRecord {
  id: string;
  sessionId: string;
  harness: string;
  prompt: string;
  status: RunStatus;
  resultText: string | null;
  errorMessage: string | null;
  exitCode: number | null;
  usage: RunUsage | null;
  logPath: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

interface RunRow {
  id: string;
  session_id: string;
  harness: string;
  prompt: string;
  status: string;
  result_text: string | null;
  error_message: string | null;
  exit_code: number | null;
  usage_json: string | null;
  log_path: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

function rowToRun(row: RunRow): RunRecord {
  let usage: RunUsage | null = null;
  if (row.usage_json) {
    try {
      usage = JSON.parse(row.usage_json) as RunUsage;
    } catch {
      usage = null;
    }
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    harness: row.harness,
    prompt: row.prompt,
    status: row.status as RunStatus,
    resultText: row.result_text,
    errorMessage: row.error_message,
    exitCode: row.exit_code !== null ? Number(row.exit_code) : null,
    usage,
    logPath: row.log_path,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function generateRunId(): string {
  return `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function createRun(
  db: DatabaseSync,
  input: {
    id?: string;
    sessionId: string;
    harness: string;
    prompt: string;
    runsDir: string;
  },
): RunRecord {
  const id = input.id ?? generateRunId();
  const now = new Date().toISOString();
  const logPath = path.join(input.runsDir, `${id}.ndjson`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });

  db.prepare(`
    INSERT INTO runs (
      id, session_id, harness, prompt, status, log_path, created_at
    ) VALUES (?, ?, ?, ?, 'queued', ?, ?)
  `).run(id, input.sessionId, input.harness, input.prompt, logPath, now);

  return getRun(db, id)!;
}

export function getRun(db: DatabaseSync, runId: string): RunRecord | null {
  const row = db
    .prepare("SELECT * FROM runs WHERE id = ?")
    .get(runId) as RunRow | undefined;
  return row ? rowToRun(row) : null;
}

export function markRunStarted(db: DatabaseSync, runId: string): void {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE runs
    SET status = 'running', started_at = ?
    WHERE id = ?
  `).run(now, runId);
}

export function finishRun(
  db: DatabaseSync,
  runId: string,
  outcome: {
    status: "completed" | "failed" | "cancelled";
    resultText?: string | null;
    errorMessage?: string | null;
    exitCode?: number | null;
    usage?: RunUsage | null;
  },
): void {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE runs
    SET status = ?,
        result_text = ?,
        error_message = ?,
        exit_code = ?,
        usage_json = ?,
        finished_at = ?
    WHERE id = ?
  `).run(
    outcome.status,
    outcome.resultText ?? null,
    outcome.errorMessage ?? null,
    outcome.exitCode ?? null,
    outcome.usage ? JSON.stringify(outcome.usage) : null,
    now,
    runId,
  );
}

export function listRunsBySession(
  db: DatabaseSync,
  sessionId: string,
  limit = 20,
): RunRecord[] {
  const rows = db
    .prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(sessionId, limit) as unknown as RunRow[];
  return rows.map(rowToRun);
}

export function appendRunEvent(logPath: string, event: NormalizedEvent): void {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, JSON.stringify(event) + "\n", "utf8");
}

export function readTailRunEvents(logPath: string, tailCount = 10): NormalizedEvent[] {
  if (tailCount <= 0 || !fs.existsSync(logPath)) {
    return [];
  }
  const content = fs.readFileSync(logPath, "utf8");
  const lines = content.split("\n").filter((l) => l.trim().length > 0);
  const sliced = lines.slice(-tailCount);
  const events: NormalizedEvent[] = [];
  for (const line of sliced) {
    try {
      events.push(JSON.parse(line) as NormalizedEvent);
    } catch {
      // Ignore malformed lines
    }
  }
  return events;
}

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openDatabase(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  migrateDatabase(db);
  return db;
}

export function migrateDatabase(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id                TEXT PRIMARY KEY,
      title             TEXT NOT NULL,
      summary           TEXT NOT NULL DEFAULT '',
      tags_json         TEXT NOT NULL DEFAULT '[]',
      cwd               TEXT NOT NULL,
      harness           TEXT NOT NULL,
      model             TEXT,
      permission_policy TEXT NOT NULL DEFAULT 'accept-edits',
      native_session_id TEXT,
      parent_session_id TEXT,
      status            TEXT NOT NULL DEFAULT 'active',
      turn_count        INTEGER NOT NULL DEFAULT 0,
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL,
      last_active_at    TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_status_active
      ON sessions(status, last_active_at DESC);

    CREATE INDEX IF NOT EXISTS idx_sessions_cwd
      ON sessions(cwd);

    CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
      session_id UNINDEXED,
      title,
      summary,
      tags,
      cwd,
      tokenize = 'unicode61'
    );

    CREATE TABLE IF NOT EXISTS runs (
      id                TEXT PRIMARY KEY,
      session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      harness           TEXT NOT NULL,
      prompt            TEXT NOT NULL,
      status            TEXT NOT NULL,
      result_text       TEXT,
      error_message     TEXT,
      exit_code         INTEGER,
      usage_json        TEXT,
      log_path          TEXT NOT NULL,
      created_at        TEXT NOT NULL,
      started_at        TEXT,
      finished_at       TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_runs_session_created
      ON runs(session_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_runs_status
      ON runs(status);

    CREATE TABLE IF NOT EXISTS session_events (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      kind              TEXT NOT NULL,
      payload_json      TEXT NOT NULL,
      created_at        TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_events_session
      ON session_events(session_id, id DESC);
  `);
}

export function recoverInterruptedRuns(db: DatabaseSync): number {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE runs
    SET status = 'failed',
        error_message = COALESCE(error_message, 'Interrupted by amux process restart'),
        finished_at = COALESCE(finished_at, ?)
    WHERE status IN ('queued', 'running')
  `);
  const result = stmt.run(now);
  return Number(result.changes);
}

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PermissionPolicy } from "../config.js";

export type SessionStatus = "active" | "archived";

export interface SessionRecord {
  id: string;
  title: string;
  summary: string;
  tags: string[];
  cwd: string;
  harness: string;
  model: string | null;
  permissionPolicy: PermissionPolicy;
  nativeSessionId: string | null;
  parentSessionId: string | null;
  status: SessionStatus;
  turnCount: number;
  activeRunId: string | null;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string;
}

export interface CreateSessionInput {
  title: string;
  summary?: string;
  tags?: string[];
  cwd: string;
  harness: string;
  model?: string | null;
  permissionPolicy?: PermissionPolicy;
  nativeSessionId?: string | null;
  parentSessionId?: string | null;
  turnCount?: number;
}

export interface UpdateSessionInput {
  sessionId: string;
  title?: string;
  summary?: string;
  tags?: string[];
  status?: SessionStatus;
  model?: string | null;
  permissionPolicy?: PermissionPolicy;
  nativeSessionId?: string | null;
  incrementTurn?: boolean;
}

export interface ListSessionsFilter {
  query?: string;
  cwd?: string;
  harness?: string;
  status?: "active" | "archived" | "all";
  limit?: number;
}

export interface SessionEventRecord {
  id: number;
  sessionId: string;
  kind: string;
  payload: unknown;
  createdAt: string;
}

interface SessionRow {
  id: string;
  title: string;
  summary: string;
  tags_json: string;
  cwd: string;
  harness: string;
  model: string | null;
  permission_policy: string;
  native_session_id: string | null;
  parent_session_id: string | null;
  status: string;
  turn_count: number;
  active_run_id?: string | null;
  created_at: string;
  updated_at: string;
  last_active_at: string;
}

function rowToSession(row: SessionRow): SessionRecord {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags_json);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === "string");
    }
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    tags,
    cwd: row.cwd,
    harness: row.harness,
    model: row.model,
    permissionPolicy: row.permission_policy as PermissionPolicy,
    nativeSessionId: row.native_session_id,
    parentSessionId: row.parent_session_id,
    status: row.status as SessionStatus,
    turnCount: Number(row.turn_count),
    activeRunId: row.active_run_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActiveAt: row.last_active_at,
  };
}

function generateSessionId(): string {
  return `ses_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function syncSessionFts(db: DatabaseSync, session: SessionRecord): void {
  db.prepare("DELETE FROM sessions_fts WHERE session_id = ?").run(session.id);
  db.prepare(
    "INSERT INTO sessions_fts (session_id, title, summary, tags, cwd) VALUES (?, ?, ?, ?, ?)",
  ).run(session.id, session.title, session.summary, session.tags.join(" "), session.cwd);
}

/**
 * Build a safe FTS5 MATCH query from user input by quoting non-empty whitespace tokens.
 */
function buildFtsMatchQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

export function createSession(db: DatabaseSync, input: CreateSessionInput): SessionRecord {
  const id = generateSessionId();
  const now = new Date().toISOString();
  const tags = input.tags ?? [];
  const summary = input.summary ?? "";
  const permissionPolicy = input.permissionPolicy ?? "accept-edits";
  const turnCount = Math.max(0, Math.floor(input.turnCount ?? 0));

  db.prepare(`
    INSERT INTO sessions (
      id, title, summary, tags_json, cwd, harness, model,
      permission_policy, native_session_id, parent_session_id,
      status, turn_count, created_at, updated_at, last_active_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
  `).run(
    id,
    input.title,
    summary,
    JSON.stringify(tags),
    input.cwd,
    input.harness,
    input.model ?? null,
    permissionPolicy,
    input.nativeSessionId ?? null,
    input.parentSessionId ?? null,
    turnCount,
    now,
    now,
    now,
  );

  const created = getSession(db, id)!;
  syncSessionFts(db, created);
  return created;
}

export function getSession(db: DatabaseSync, sessionId: string): SessionRecord | null {
  const row = db
    .prepare(`
      SELECT s.*, (
        SELECT r.id FROM runs r
        WHERE r.session_id = s.id AND r.status IN ('queued', 'running')
        ORDER BY r.created_at DESC
        LIMIT 1
      ) AS active_run_id
      FROM sessions s
      WHERE s.id = ?
    `)
    .get(sessionId) as SessionRow | undefined;
  return row ? rowToSession(row) : null;
}

export function findSessionByNativeId(
  db: DatabaseSync,
  harness: string,
  nativeSessionId: string,
): SessionRecord | null {
  const row = db
    .prepare(`
      SELECT s.*, (
        SELECT r.id FROM runs r
        WHERE r.session_id = s.id AND r.status IN ('queued', 'running')
        ORDER BY r.created_at DESC
        LIMIT 1
      ) AS active_run_id
      FROM sessions s
      WHERE s.harness = ? AND s.native_session_id = ?
      LIMIT 1
    `)
    .get(harness, nativeSessionId) as SessionRow | undefined;
  return row ? rowToSession(row) : null;
}

export interface UpsertNativeSessionInput {
  title: string;
  cwd: string;
  harness: string;
  nativeSessionId: string;
  summary?: string;
  tags?: string[];
  model?: string | null;
  permissionPolicy?: PermissionPolicy;
  parentSessionId?: string | null;
  turnCount?: number;
  overwriteSummary?: boolean;
}

export function upsertNativeSession(
  db: DatabaseSync,
  input: UpsertNativeSessionInput,
): { session: SessionRecord; created: boolean } {
  const existing = findSessionByNativeId(db, input.harness, input.nativeSessionId);
  if (!existing) {
    const created = createSession(db, {
      title: input.title,
      summary: input.summary ?? "",
      tags: input.tags ?? [],
      cwd: input.cwd,
      harness: input.harness,
      model: input.model ?? null,
      permissionPolicy: input.permissionPolicy,
      nativeSessionId: input.nativeSessionId,
      parentSessionId: input.parentSessionId ?? null,
      turnCount: input.turnCount ?? 1,
    });
    return { session: created, created: true };
  }

  const now = new Date().toISOString();
  const title = input.title.trim() ? input.title.trim() : existing.title;
  const incomingSummary = (input.summary ?? "").trim();
  const summary =
    input.overwriteSummary === true
      ? incomingSummary
      : existing.summary.trim().length > 0
        ? existing.summary
        : incomingSummary;

  const mergedTags = Array.from(new Set([...existing.tags, ...(input.tags ?? [])]));
  const cwd =
    (existing.cwd.startsWith("project:") || existing.cwd === "outside-of-project") &&
    input.cwd.startsWith("/")
      ? input.cwd
      : existing.cwd;

  db.prepare(`
    UPDATE sessions
    SET title = ?,
        summary = ?,
        tags_json = ?,
        cwd = ?,
        updated_at = ?
    WHERE id = ?
  `).run(title, summary, JSON.stringify(mergedTags), cwd, now, existing.id);

  const updated = getSession(db, existing.id)!;
  syncSessionFts(db, updated);
  return { session: updated, created: false };
}

export function updateSession(db: DatabaseSync, input: UpdateSessionInput): SessionRecord | null {
  const existing = getSession(db, input.sessionId);
  if (!existing) return null;

  const now = new Date().toISOString();
  const title = input.title ?? existing.title;
  const summary = input.summary ?? existing.summary;
  const tags = input.tags ?? existing.tags;
  const status = input.status ?? existing.status;
  const model = input.model !== undefined ? input.model : existing.model;
  const permissionPolicy = input.permissionPolicy ?? existing.permissionPolicy;
  const nativeSessionId =
    input.nativeSessionId !== undefined ? input.nativeSessionId : existing.nativeSessionId;
  const turnCount = input.incrementTurn ? existing.turnCount + 1 : existing.turnCount;
  const lastActiveAt = input.incrementTurn ? now : existing.lastActiveAt;

  db.prepare(`
    UPDATE sessions
    SET title = ?,
        summary = ?,
        tags_json = ?,
        status = ?,
        model = ?,
        permission_policy = ?,
        native_session_id = ?,
        turn_count = ?,
        updated_at = ?,
        last_active_at = ?
    WHERE id = ?
  `).run(
    title,
    summary,
    JSON.stringify(tags),
    status,
    model,
    permissionPolicy,
    nativeSessionId,
    turnCount,
    now,
    lastActiveAt,
    input.sessionId,
  );

  const updated = getSession(db, input.sessionId)!;
  syncSessionFts(db, updated);
  return updated;
}

export function bindNativeSession(
  db: DatabaseSync,
  sessionId: string,
  nativeSessionId: string,
): void {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE sessions
    SET native_session_id = ?, updated_at = ?
    WHERE id = ?
  `).run(nativeSessionId, now, sessionId);
}

export function incrementTurnCount(db: DatabaseSync, sessionId: string): void {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE sessions
    SET turn_count = turn_count + 1,
        updated_at = ?,
        last_active_at = ?
    WHERE id = ?
  `).run(now, now, sessionId);
}

export function recordSessionEvent(
  db: DatabaseSync,
  sessionId: string,
  kind: string,
  payload: unknown,
): void {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO session_events (session_id, kind, payload_json, created_at)
    VALUES (?, ?, ?, ?)
  `).run(sessionId, kind, JSON.stringify(payload ?? {}), now);
}

export function listSessionEvents(
  db: DatabaseSync,
  sessionId: string,
  limit = 20,
): SessionEventRecord[] {
  const rows = db
    .prepare(`
      SELECT id, session_id, kind, payload_json, created_at
      FROM session_events
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT ?
    `)
    .all(sessionId, limit) as Array<{
    id: number;
    session_id: string;
    kind: string;
    payload_json: string;
    created_at: string;
  }>;

  return rows.map((r) => {
    let payload: unknown = {};
    try {
      payload = JSON.parse(r.payload_json);
    } catch {
      payload = {};
    }
    return {
      id: Number(r.id),
      sessionId: r.session_id,
      kind: r.kind,
      payload,
      createdAt: r.created_at,
    };
  });
}

export function listSessions(db: DatabaseSync, filter: ListSessionsFilter = {}): SessionRecord[] {
  const status = filter.status ?? "active";
  const limit = filter.limit ?? 20;

  const whereClauses: string[] = [];
  const params: Array<string | number> = [];

  if (status !== "all") {
    whereClauses.push("s.status = ?");
    params.push(status);
  }
  if (filter.cwd) {
    whereClauses.push("s.cwd = ?");
    params.push(filter.cwd);
  }
  if (filter.harness) {
    whereClauses.push("s.harness = ?");
    params.push(filter.harness);
  }

  const query = filter.query?.trim();
  if (!query) {
    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const sql = `
      SELECT s.*, (
        SELECT r.id FROM runs r
        WHERE r.session_id = s.id AND r.status IN ('queued', 'running')
        ORDER BY r.created_at DESC
        LIMIT 1
      ) AS active_run_id
      FROM sessions s
      ${whereSql}
      ORDER BY s.last_active_at DESC
      LIMIT ?
    `;
    const rows = db.prepare(sql).all(...params, limit) as unknown as SessionRow[];
    return rows.map(rowToSession);
  }

  // Hybrid search: combine FTS5 rank matches and SQLite LIKE substring matches
  // so both English tokens and unsegmented CJK substrings work reliably.
  const ftsIds = new Map<string, number>();
  const ftsMatch = buildFtsMatchQuery(query);
  if (ftsMatch) {
    try {
      const ftsRows = db
        .prepare(`
          SELECT session_id, bm25(sessions_fts) AS score
          FROM sessions_fts
          WHERE sessions_fts MATCH ?
          ORDER BY score ASC
          LIMIT ?
        `)
        .all(ftsMatch, limit * 2) as Array<{ session_id: string; score: number }>;
      for (const row of ftsRows) {
        ftsIds.set(row.session_id, Number(row.score));
      }
    } catch {
      // Ignore malformed FTS syntax and fall back to LIKE substring matching.
    }
  }

  const terms = query
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const likeSubClauses: string[] = [];
  const likeParams: string[] = [];

  for (const term of terms) {
    const pattern = `%${term}%`;
    likeSubClauses.push(
      "(s.title LIKE ? OR s.summary LIKE ? OR s.tags_json LIKE ? OR s.cwd LIKE ?)",
    );
    likeParams.push(pattern, pattern, pattern, pattern);
  }

  const matchParts: string[] = [];
  const matchParams: Array<string | number> = [];

  if (ftsIds.size > 0) {
    const placeholders = Array.from(ftsIds.keys())
      .map(() => "?")
      .join(", ");
    matchParts.push(`s.id IN (${placeholders})`);
    matchParams.push(...ftsIds.keys());
  }
  if (likeSubClauses.length > 0) {
    matchParts.push(`(${likeSubClauses.join(" OR ")})`);
    matchParams.push(...likeParams);
  }

  if (matchParts.length === 0) {
    return [];
  }

  const allWhere = [...whereClauses, `(${matchParts.join(" OR ")})`];
  const sql = `
    SELECT s.*, (
      SELECT r.id FROM runs r
      WHERE r.session_id = s.id AND r.status IN ('queued', 'running')
      ORDER BY r.created_at DESC
      LIMIT 1
    ) AS active_run_id
    FROM sessions s
    WHERE ${allWhere.join(" AND ")}
    ORDER BY s.last_active_at DESC
    LIMIT ?
  `;

  const rows = db.prepare(sql).all(...params, ...matchParams, limit * 2) as unknown as SessionRow[];
  const sessions = rows.map(rowToSession);

  // Rank FTS hits ahead of pure substring hits, preserving recency within ties.
  sessions.sort((a, b) => {
    const scoreA = ftsIds.get(a.id);
    const scoreB = ftsIds.get(b.id);
    if (scoreA !== undefined && scoreB !== undefined) {
      if (scoreA !== scoreB) return scoreA - scoreB;
    } else if (scoreA !== undefined) {
      return -1;
    } else if (scoreB !== undefined) {
      return 1;
    }
    return b.lastActiveAt.localeCompare(a.lastActiveAt);
  });

  return sessions.slice(0, limit);
}

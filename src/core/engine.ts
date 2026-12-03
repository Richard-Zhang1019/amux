import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { AdapterRegistry, type AdapterSummary } from "../adapters/registry.js";
import { nowIso, type NormalizedEvent } from "../adapters/types.js";
import type { AmuxConfig, AmuxPaths, PermissionPolicy } from "../config.js";
import { recoverInterruptedRuns } from "../store/db.js";
import {
  appendRunEvent,
  createRun,
  finishRun,
  getRun,
  listRunsBySession,
  markRunStarted,
  readTailRunEvents,
  type RunRecord,
} from "../store/runs.js";
import {
  bindNativeSession,
  createSession,
  getSession,
  incrementTurnCount,
  listSessions,
  recordSessionEvent,
  updateSession,
  upsertNativeSession,
  type ListSessionsFilter,
  type SessionRecord,
  type UpdateSessionInput,
} from "../store/sessions.js";

export function isHostNativeHarness(harness: string): boolean {
  return harness.endsWith("-native");
}

export interface RegisterSessionInput {
  title: string;
  cwd: string;
  harness?: string;
  nativeSessionId: string;
  summary?: string;
  tags?: string[];
  model?: string | null;
  permissionPolicy?: PermissionPolicy;
  parentSessionId?: string | null;
  turnCount?: number;
}

export interface NewSessionSpec {
  title: string;
  cwd: string;
  harness?: string;
  model?: string | null;
  permissionPolicy?: PermissionPolicy;
  tags?: string[];
  initialSummary?: string;
}

export interface DispatchInput {
  sessionId?: string;
  newSession?: NewSessionSpec;
  prompt: string;
  waitMs?: number;
  addDirs?: string[];
  extraArgs?: string[];
}

export interface DispatchResult {
  session: SessionRecord;
  run: RunRecord;
  recentEvents: NormalizedEvent[];
}

export interface RunStatusResult {
  run: RunRecord;
  recentEvents: NormalizedEvent[];
}

class ConcurrencySemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.active += 1;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}

export class AmuxEngine {
  readonly db: DatabaseSync;
  readonly config: AmuxConfig;
  readonly paths: AmuxPaths;
  readonly registry: AdapterRegistry;

  private readonly semaphore: ConcurrencySemaphore;
  private readonly sessionQueues = new Map<string, Promise<void>>();
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly cancelledBeforeStart = new Set<string>();
  private readonly completionWaiters = new Map<string, Set<() => void>>();

  constructor(db: DatabaseSync, config: AmuxConfig, paths: AmuxPaths) {
    this.db = db;
    this.config = config;
    this.paths = paths;
    this.registry = new AdapterRegistry(config);
    this.semaphore = new ConcurrencySemaphore(config.maxConcurrency);
    fs.mkdirSync(paths.runsDir, { recursive: true });
    recoverInterruptedRuns(db);
  }

  getCurrentDepth(): number {
    const raw = process.env.AMUX_DEPTH;
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }

  async listAdapters(): Promise<{ defaultHarness: string; adapters: AdapterSummary[] }> {
    const adapters = await this.registry.probeAll();
    return {
      defaultHarness: this.config.defaultHarness,
      adapters,
    };
  }

  listSessions(filter: ListSessionsFilter = {}): SessionRecord[] {
    return listSessions(this.db, filter);
  }

  getSession(sessionId: string): SessionRecord | null {
    return getSession(this.db, sessionId);
  }

  updateSession(input: UpdateSessionInput): SessionRecord | null {
    const updated = updateSession(this.db, input);
    if (updated) {
      recordSessionEvent(this.db, updated.id, "summary_updated", {
        title: updated.title,
        summary: updated.summary,
        status: updated.status,
        turnCount: updated.turnCount,
      });
    }
    return updated;
  }

  registerSession(input: RegisterSessionInput): SessionRecord {
    const harness = input.harness ?? "antigravity-native";
    const { session, created } = upsertNativeSession(this.db, {
      title: input.title,
      summary: input.summary ?? "",
      tags: input.tags ?? [],
      cwd: input.cwd,
      harness,
      model: input.model ?? null,
      permissionPolicy: input.permissionPolicy ?? this.config.defaultPermissionPolicy,
      nativeSessionId: input.nativeSessionId,
      parentSessionId: input.parentSessionId ?? null,
      turnCount: input.turnCount ?? 1,
    });
    if (created) {
      recordSessionEvent(this.db, session.id, "registered", {
        title: session.title,
        harness: session.harness,
        nativeSessionId: session.nativeSessionId,
        cwd: session.cwd,
      });
    }
    return session;
  }

  syncSessions(inputs: RegisterSessionInput[]): {
    total: number;
    created: number;
    updated: number;
    sessions: SessionRecord[];
  } {
    let createdCount = 0;
    let updatedCount = 0;
    const sessions: SessionRecord[] = [];

    for (const input of inputs) {
      const harness = input.harness ?? "antigravity-native";
      const { session, created } = upsertNativeSession(this.db, {
        title: input.title,
        summary: input.summary ?? "",
        tags: input.tags ?? [],
        cwd: input.cwd,
        harness,
        model: input.model ?? null,
        permissionPolicy: input.permissionPolicy ?? this.config.defaultPermissionPolicy,
        nativeSessionId: input.nativeSessionId,
        parentSessionId: input.parentSessionId ?? null,
        turnCount: input.turnCount ?? 1,
      });
      if (created) {
        createdCount += 1;
        recordSessionEvent(this.db, session.id, "registered", {
          title: session.title,
          harness: session.harness,
          nativeSessionId: session.nativeSessionId,
          cwd: session.cwd,
          synced: true,
        });
      } else {
        updatedCount += 1;
      }
      sessions.push(session);
    }

    return {
      total: sessions.length,
      created: createdCount,
      updated: updatedCount,
      sessions,
    };
  }

  listRuns(sessionId: string, limit = 20): RunRecord[] {
    return listRunsBySession(this.db, sessionId, limit);
  }

  async dispatch(input: DispatchInput): Promise<DispatchResult> {
    const depth = this.getCurrentDepth();
    if (depth >= this.config.maxDepth) {
      throw new Error(
        `Recursion guard triggered: AMUX_DEPTH=${depth} reached maxDepth=${this.config.maxDepth}. Sub-sessions cannot dispatch further amux sessions.`,
      );
    }

    const hasSessionId = Boolean(input.sessionId);
    const hasNewSession = Boolean(input.newSession);
    if (hasSessionId === hasNewSession) {
      throw new Error("Provide exactly one of 'session_id' or 'new_session' (mutually exclusive).");
    }

    if (!input.prompt || input.prompt.trim().length === 0) {
      throw new Error("Prompt must not be empty.");
    }

    let session: SessionRecord;
    if (input.sessionId) {
      const existing = getSession(this.db, input.sessionId);
      if (!existing) {
        throw new Error(`Session '${input.sessionId}' not found.`);
      }
      if (existing.status === "archived") {
        throw new Error(
          `Session '${input.sessionId}' is archived. Re-activate it with amux_update_session or create a new session.`,
        );
      }
      session = existing;
    } else {
      const spec = input.newSession!;
      const harness = spec.harness ?? this.config.defaultHarness;
      if (isHostNativeHarness(harness)) {
        throw new Error(
          `Harness '${harness}' is host-native. Spawn the worker using the host's native subagent tool and register it with amux_register_session instead of amux_dispatch.`,
        );
      }
      // Validate adapter exists before creating DB rows
      this.registry.get(harness);
      session = createSession(this.db, {
        title: spec.title,
        summary: spec.initialSummary ?? "",
        tags: spec.tags ?? [],
        cwd: spec.cwd,
        harness,
        model: spec.model ?? null,
        permissionPolicy: spec.permissionPolicy ?? this.config.defaultPermissionPolicy,
      });
      recordSessionEvent(this.db, session.id, "created", {
        title: session.title,
        harness: session.harness,
        cwd: session.cwd,
      });
    }

    if (isHostNativeHarness(session.harness)) {
      throw new Error(
        `Session '${session.id}' uses host-native harness '${session.harness}' (nativeSessionId='${session.nativeSessionId ?? ""}'). Continue it with the host's native messaging tool (e.g. send_message in Antigravity) and record progress with amux_update_session, or transfer it to a CLI harness with amux_handoff_session.`,
      );
    }

    // Validate adapter exists
    this.registry.get(session.harness);

    const run = createRun(this.db, {
      sessionId: session.id,
      harness: session.harness,
      prompt: input.prompt,
      runsDir: this.paths.runsDir,
    });

    const abortController = new AbortController();
    this.activeAbortControllers.set(run.id, abortController);

    // Enqueue strictly per-session FIFO
    const prevChain = this.sessionQueues.get(session.id) ?? Promise.resolve();
    const nextChain = prevChain
      .catch(() => undefined)
      .then(() => this.executeRun(session.id, run.id, input, abortController, depth));

    const trackedChain = nextChain.finally(() => {
      if (this.sessionQueues.get(session.id) === trackedChain) {
        this.sessionQueues.delete(session.id);
      }
    });
    this.sessionQueues.set(session.id, trackedChain);

    const waitMs = input.waitMs ?? this.config.defaultWaitMs;
    if (waitMs > 0) {
      await this.waitForRunOrTimeout(run.id, waitMs);
    }

    const latestSession = getSession(this.db, session.id)!;
    const latestRun = getRun(this.db, run.id)!;
    const recentEvents = readTailRunEvents(latestRun.logPath, 5);

    return {
      session: latestSession,
      run: latestRun,
      recentEvents,
    };
  }

  async getRun(runId: string, waitMs = 0, tailEvents = 10): Promise<RunStatusResult> {
    const existing = getRun(this.db, runId);
    if (!existing) {
      throw new Error(`Run '${runId}' not found.`);
    }

    if (waitMs > 0 && (existing.status === "queued" || existing.status === "running")) {
      await this.waitForRunOrTimeout(runId, waitMs);
    }

    const latest = getRun(this.db, runId)!;
    const recentEvents = readTailRunEvents(latest.logPath, tailEvents);
    return { run: latest, recentEvents };
  }

  cancelRun(runId: string): { runId: string; cancelled: boolean; previousStatus: string } {
    const existing = getRun(this.db, runId);
    if (!existing) {
      throw new Error(`Run '${runId}' not found.`);
    }

    if (existing.status !== "queued" && existing.status !== "running") {
      return {
        runId,
        cancelled: false,
        previousStatus: existing.status,
      };
    }

    this.cancelledBeforeStart.add(runId);
    const controller = this.activeAbortControllers.get(runId);
    controller?.abort();

    if (existing.status === "queued") {
      finishRun(this.db, runId, {
        status: "cancelled",
        errorMessage: "Cancelled while queued",
      });
      this.activeAbortControllers.delete(runId);
      this.notifyRunWaiters(runId);
    }

    return {
      runId,
      cancelled: true,
      previousStatus: existing.status,
    };
  }

  async drainAll(): Promise<void> {
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort();
    }
    const pending = Array.from(this.sessionQueues.values());
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  private async executeRun(
    sessionId: string,
    runId: string,
    input: DispatchInput,
    abortController: AbortController,
    currentDepth: number,
  ): Promise<void> {
    const runAtStart = getRun(this.db, runId);
    if (
      !runAtStart ||
      runAtStart.status === "cancelled" ||
      this.cancelledBeforeStart.has(runId) ||
      abortController.signal.aborted
    ) {
      this.cancelledBeforeStart.delete(runId);
      this.activeAbortControllers.delete(runId);
      if (runAtStart && runAtStart.status === "queued") {
        finishRun(this.db, runId, {
          status: "cancelled",
          errorMessage: "Cancelled before execution started",
        });
      }
      this.notifyRunWaiters(runId);
      return;
    }

    await this.semaphore.acquire();
    try {
      // Re-check cancellation after waiting for semaphore
      if (this.cancelledBeforeStart.has(runId) || abortController.signal.aborted) {
        finishRun(this.db, runId, {
          status: "cancelled",
          errorMessage: "Cancelled before execution started",
        });
        return;
      }

      const freshSession = getSession(this.db, sessionId);
      if (!freshSession) {
        finishRun(this.db, runId, {
          status: "failed",
          errorMessage: `Session '${sessionId}' no longer exists`,
        });
        return;
      }

      const adapter = this.registry.get(freshSession.harness);
      markRunStarted(this.db, runId);
      recordSessionEvent(this.db, sessionId, "dispatched", {
        runId,
        harness: freshSession.harness,
      });

      const onEvent = (ev: NormalizedEvent) => {
        appendRunEvent(runAtStart.logPath, ev);
        if (ev.type === "session_bound" && ev.nativeSessionId) {
          bindNativeSession(this.db, sessionId, ev.nativeSessionId);
        }
      };

      const outcome = await adapter.execute({
        runId,
        cwd: freshSession.cwd,
        prompt: input.prompt,
        nativeSessionId: freshSession.nativeSessionId ?? undefined,
        model: freshSession.model ?? undefined,
        permissionPolicy: freshSession.permissionPolicy,
        addDirs: input.addDirs,
        extraArgs: input.extraArgs,
        nextDepth: currentDepth + 1,
        signal: abortController.signal,
        onEvent,
      });

      if (outcome.nativeSessionId) {
        bindNativeSession(this.db, sessionId, outcome.nativeSessionId);
      }

      finishRun(this.db, runId, {
        status: "completed",
        resultText: outcome.resultText,
        exitCode: outcome.exitCode,
        usage: outcome.usage ?? null,
      });
      incrementTurnCount(this.db, sessionId);
      recordSessionEvent(this.db, sessionId, "completed", {
        runId,
        exitCode: outcome.exitCode,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isCancelled = abortController.signal.aborted || this.cancelledBeforeStart.has(runId);
      appendRunEvent(runAtStart.logPath, {
        ts: nowIso(),
        type: "error",
        text: message,
      });
      finishRun(this.db, runId, {
        status: isCancelled ? "cancelled" : "failed",
        errorMessage: message,
      });
    } finally {
      this.semaphore.release();
      this.cancelledBeforeStart.delete(runId);
      this.activeAbortControllers.delete(runId);
      this.notifyRunWaiters(runId);
    }
  }

  private async waitForRunOrTimeout(runId: string, waitMs: number): Promise<void> {
    const current = getRun(this.db, runId);
    if (!current || (current.status !== "queued" && current.status !== "running")) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.completionWaiters.get(runId);
        if (set) {
          set.delete(done);
          if (set.size === 0) this.completionWaiters.delete(runId);
        }
        resolve();
      };

      let set = this.completionWaiters.get(runId);
      if (!set) {
        set = new Set();
        this.completionWaiters.set(runId, set);
      }
      set.add(done);

      const timer = setTimeout(done, waitMs);

      // Re-check in case completion happened right before listener registration
      const checkAgain = getRun(this.db, runId);
      if (!checkAgain || (checkAgain.status !== "queued" && checkAgain.status !== "running")) {
        done();
      }
    });
  }

  private notifyRunWaiters(runId: string): void {
    const waiters = this.completionWaiters.get(runId);
    if (!waiters) return;
    for (const cb of Array.from(waiters)) {
      cb();
    }
  }
}

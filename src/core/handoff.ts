import type { PermissionPolicy } from "../config.js";
import { createSession, getSession, recordSessionEvent, updateSession, type SessionRecord } from "../store/sessions.js";
import { isHostNativeHarness, type AmuxEngine, type DispatchResult } from "./engine.js";

export interface HandoffInput {
  sourceSessionId: string;
  targetHarness?: string;
  targetCwd?: string;
  targetModel?: string | null;
  targetPermissionPolicy?: PermissionPolicy;
  handoffSummary: string;
  title?: string;
  archiveSource?: boolean;
  initialPrompt?: string;
  waitMs?: number;
}

export interface HandoffResult {
  sourceSession: SessionRecord;
  targetSession: SessionRecord;
  dispatch?: DispatchResult;
}

export async function handoffSession(
  engine: AmuxEngine,
  input: HandoffInput,
): Promise<HandoffResult> {
  const source = getSession(engine.db, input.sourceSessionId);
  if (!source) {
    throw new Error(`Source session '${input.sourceSessionId}' not found.`);
  }

  const targetHarness = input.targetHarness ?? source.harness;
  if (!isHostNativeHarness(targetHarness)) {
    // Validate target CLI/ACP harness exists
    engine.registry.get(targetHarness);
  }

  const targetCwd = input.targetCwd ?? source.cwd;
  const targetTitle = input.title ?? `${source.title} (handoff)`;
  const targetModel = input.targetModel !== undefined ? input.targetModel : source.model;
  const targetPolicy = input.targetPermissionPolicy ?? source.permissionPolicy;

  const target = createSession(engine.db, {
    title: targetTitle,
    summary: input.handoffSummary,
    tags: source.tags,
    cwd: targetCwd,
    harness: targetHarness,
    model: targetModel,
    permissionPolicy: targetPolicy,
    parentSessionId: source.id,
  });

  recordSessionEvent(engine.db, target.id, "handoff", {
    direction: "incoming",
    sourceSessionId: source.id,
    sourceHarness: source.harness,
    targetHarness,
    summary: input.handoffSummary,
  });

  let updatedSource = source;
  if (input.archiveSource !== false) {
    updatedSource =
      updateSession(engine.db, {
        sessionId: source.id,
        status: "archived",
      }) ?? source;
  }

  recordSessionEvent(engine.db, source.id, "handoff", {
    direction: "outgoing",
    targetSessionId: target.id,
    targetHarness,
    archived: input.archiveSource !== false,
  });

  if (isHostNativeHarness(targetHarness) || !input.initialPrompt || input.initialPrompt.trim().length === 0) {
    return {
      sourceSession: updatedSource,
      targetSession: target,
    };
  }

  const contextualPrompt = [
    `[Handoff from amux session ${source.id} (${source.title}) | previous harness: ${source.harness}]`,
    `Context Summary:\n${input.handoffSummary}`,
    `Current Task:\n${input.initialPrompt}`,
  ].join("\n\n");

  const dispatch = await engine.dispatch({
    sessionId: target.id,
    prompt: contextualPrompt,
    waitMs: input.waitMs,
  });

  return {
    sourceSession: updatedSource,
    targetSession: dispatch.session,
    dispatch,
  };
}

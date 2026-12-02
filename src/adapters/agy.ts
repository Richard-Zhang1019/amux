import {
  buildChildEnv,
  nowIso,
  probeCommand,
  spawnLineProcess,
  type AdapterAvailability,
  type HarnessAdapter,
  type PermissionPolicy,
  type RunOutcome,
  type RunRequest,
} from "./types.js";

export function buildAgyArgs(req: RunRequest): string[] {
  const args: string[] = ["-p", req.prompt, "--output-format", "stream-json"];

  if (req.nativeSessionId) {
    args.push("--resume", req.nativeSessionId);
  }
  if (req.model) {
    args.push("--model", req.model);
  }

  args.push(...agyPolicyArgs(req.permissionPolicy));

  if (req.addDirs && req.addDirs.length > 0) {
    for (const dir of req.addDirs) {
      args.push("--add-dir", dir);
    }
  }
  if (req.extraArgs && req.extraArgs.length > 0) {
    args.push(...req.extraArgs);
  }

  return args;
}

function agyPolicyArgs(policy: PermissionPolicy): string[] {
  switch (policy) {
    case "readonly":
      return ["--mode", "plan", "--sandbox"];
    case "accept-edits":
      return ["--mode", "accept-edits", "--sandbox"];
    case "full-auto":
      return ["--dangerously-skip-permissions"];
  }
}

function extractSessionIdFromObject(obj: Record<string, unknown>): string | undefined {
  for (const key of ["conversation_id", "conversationId", "session_id", "sessionId"]) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return undefined;
}

function extractSessionIdFromAgyEvent(obj: Record<string, unknown>): string | undefined {
  const top = extractSessionIdFromObject(obj);
  if (top) return top;
  for (const nestedKey of ["step_update", "result", "init"]) {
    const nested = obj[nestedKey];
    if (nested && typeof nested === "object") {
      const found = extractSessionIdFromObject(nested as Record<string, unknown>);
      if (found) return found;
    }
  }
  return undefined;
}

function parseAgyUsage(raw: unknown): RunOutcome["usage"] {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = typeof u.input_tokens === "number" ? u.input_tokens : undefined;
  const outputTokens = typeof u.output_tokens === "number" ? u.output_tokens : undefined;
  const costUsd =
    typeof u.total_cost_usd === "number"
      ? u.total_cost_usd
      : typeof u.cost_usd === "number"
        ? u.cost_usd
        : undefined;
  if (inputTokens === undefined && outputTokens === undefined && costUsd === undefined) {
    return undefined;
  }
  return { inputTokens, outputTokens, costUsd };
}

function extractTextFromAgyEvent(obj: Record<string, unknown>): string | undefined {
  for (const key of ["result", "text", "delta", "content"]) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  if (obj.message && typeof obj.message === "object") {
    const msg = obj.message as Record<string, unknown>;
    if (typeof msg.content === "string" && msg.content.length > 0) {
      return msg.content;
    }
    if (Array.isArray(msg.content)) {
      const parts = msg.content
        .map((c) => (c && typeof c === "object" && typeof (c as Record<string, unknown>).text === "string" ? String((c as Record<string, unknown>).text) : ""))
        .filter(Boolean);
      if (parts.length > 0) return parts.join("");
    }
  }
  return undefined;
}

export interface ParsedAgyStreamEvent {
  nativeSessionId?: string;
  textDelta?: string;
  finalResultText?: string;
  usage?: RunOutcome["usage"];
  errorMessage?: string;
  toolName?: string;
}

export function parseAgyStreamEvent(obj: Record<string, unknown>): ParsedAgyStreamEvent {
  const parsed: ParsedAgyStreamEvent = {
    nativeSessionId: extractSessionIdFromAgyEvent(obj),
  };

  if (obj.event === "step_update" && obj.step_update && typeof obj.step_update === "object") {
    const step = obj.step_update as Record<string, unknown>;
    if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
      parsed.textDelta = step.text_delta;
    }
    if (typeof step.tool_name === "string" && step.tool_name.length > 0) {
      parsed.toolName = step.tool_name;
    }
    const usage = parseAgyUsage(step.usage);
    if (usage) parsed.usage = usage;
    return parsed;
  }

  if (obj.event === "result" && obj.result && typeof obj.result === "object") {
    const resObj = obj.result as Record<string, unknown>;
    if (typeof resObj.response === "string") {
      parsed.finalResultText = resObj.response.trim();
    } else if (typeof resObj.text === "string") {
      parsed.finalResultText = resObj.text.trim();
    }
    const usage = parseAgyUsage(resObj.usage);
    if (usage) parsed.usage = usage;
    if (typeof resObj.error === "string" && resObj.error.length > 0) {
      parsed.errorMessage = resObj.error;
    }
    return parsed;
  }

  if (obj.event === "error" || obj.type === "error") {
    parsed.errorMessage =
      typeof obj.error === "string"
        ? obj.error
        : typeof obj.message === "string"
          ? obj.message
          : JSON.stringify(obj);
    return parsed;
  }

  if (obj.type === "result" && typeof obj.result === "string") {
    parsed.finalResultText = obj.result.trim();
    const usage = parseAgyUsage(obj.usage);
    if (usage) parsed.usage = usage;
    return parsed;
  }

  const fallbackText = extractTextFromAgyEvent(obj);
  if (fallbackText) {
    parsed.textDelta = fallbackText;
  }
  return parsed;
}

export class AgyAdapter implements HarnessAdapter {
  readonly id = "agy";
  readonly kind = "builtin" as const;

  async checkAvailable(): Promise<AdapterAvailability> {
    const res = await probeCommand("agy", ["--help"]);
    if (!res.available) return res;
    return { available: true, version: "agy CLI" };
  }

  async execute(req: RunRequest): Promise<RunOutcome> {
    const args = buildAgyArgs(req);
    let nativeSessionId = req.nativeSessionId;
    const textChunks: string[] = [];
    let finalResultText: string | undefined;
    let usage: RunOutcome["usage"];

    const parseLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const ev = parseAgyStreamEvent(obj);
      if (ev.nativeSessionId && ev.nativeSessionId !== nativeSessionId) {
        nativeSessionId = ev.nativeSessionId;
        req.onEvent({
          ts: nowIso(),
          type: "session_bound",
          nativeSessionId,
          raw: obj,
        });
      }

      if (ev.toolName) {
        req.onEvent({
          ts: nowIso(),
          type: "tool_start",
          toolName: ev.toolName,
        });
      }

      if (ev.usage) {
        usage = ev.usage;
      }

      if (ev.errorMessage) {
        req.onEvent({
          ts: nowIso(),
          type: "error",
          text: ev.errorMessage,
          raw: obj,
        });
      }

      if (ev.finalResultText !== undefined) {
        finalResultText = ev.finalResultText;
        req.onEvent({
          ts: nowIso(),
          type: "result",
          text: finalResultText,
          usage: ev.usage,
          raw: obj,
        });
        return;
      }

      if (ev.textDelta) {
        textChunks.push(ev.textDelta);
        req.onEvent({
          ts: nowIso(),
          type: "text_delta",
          text: ev.textDelta,
        });
      }
    };

    const res = await spawnLineProcess({
      command: "agy",
      args,
      cwd: req.cwd,
      env: buildChildEnv(req.nextDepth),
      signal: req.signal,
      onStdoutLine: parseLine,
      onStderrLine: (line) => {
        if (line.trim()) {
          req.onEvent({ ts: nowIso(), type: "status", text: line });
        }
      },
    });

    if (res.aborted) {
      throw new Error("Run cancelled");
    }

    const resultText = (finalResultText ?? textChunks.join("").trim()) || res.stdout.trim();
    if (res.exitCode !== 0 && !resultText) {
      throw new Error(res.stderr.trim() || `agy exited with code ${res.exitCode}`);
    }

    return {
      nativeSessionId,
      resultText,
      exitCode: res.exitCode,
      usage,
    };
  }
}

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

function extractSessionIdFromAgyEvent(obj: Record<string, unknown>): string | undefined {
  for (const key of ["conversation_id", "conversationId", "session_id", "sessionId"]) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return undefined;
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

    const parseLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const foundId = extractSessionIdFromAgyEvent(obj);
      if (foundId && foundId !== nativeSessionId) {
        nativeSessionId = foundId;
        req.onEvent({
          ts: nowIso(),
          type: "session_bound",
          nativeSessionId,
          raw: obj,
        });
      }

      if (obj.type === "result" && typeof obj.result === "string") {
        finalResultText = obj.result;
        req.onEvent({
          ts: nowIso(),
          type: "result",
          text: finalResultText,
          raw: obj,
        });
        return;
      }

      const text = extractTextFromAgyEvent(obj);
      if (text) {
        textChunks.push(text);
        req.onEvent({
          ts: nowIso(),
          type: "text_delta",
          text,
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

    const resultText = (finalResultText ?? textChunks.join("")) || res.stdout.trim();
    if (res.exitCode !== 0 && !resultText) {
      throw new Error(res.stderr.trim() || `agy exited with code ${res.exitCode}`);
    }

    return {
      nativeSessionId,
      resultText,
      exitCode: res.exitCode,
    };
  }
}

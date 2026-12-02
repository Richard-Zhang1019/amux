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

export function buildClaudeArgs(req: RunRequest): string[] {
  const args: string[] = [
    "-p",
    req.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompts",
    "none",
  ];

  if (req.nativeSessionId) {
    args.push("--resume", req.nativeSessionId);
  }
  if (req.model) {
    args.push("--model", req.model);
  }

  args.push(...claudePolicyArgs(req.permissionPolicy));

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

function claudePolicyArgs(policy: PermissionPolicy): string[] {
  switch (policy) {
    case "readonly":
      return ["--restricted"];
    case "accept-edits":
      return ["--permission-mode", "acceptEdits"];
    case "full-auto":
      return ["--dangerously-skip-permissions"];
  }
}

export class ClaudeAdapter implements HarnessAdapter {
  readonly id = "claude";
  readonly kind = "builtin" as const;

  async checkAvailable(): Promise<AdapterAvailability> {
    return probeCommand("claude", ["--version"]);
  }

  async execute(req: RunRequest): Promise<RunOutcome> {
    const args = buildClaudeArgs(req);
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

      if (typeof obj.session_id === "string" && obj.session_id && obj.session_id !== nativeSessionId) {
        nativeSessionId = obj.session_id;
        req.onEvent({
          ts: nowIso(),
          type: "session_bound",
          nativeSessionId,
          raw: obj,
        });
      }

      if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
        const msg = obj.message as Record<string, unknown>;
        const content = msg.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) {
              textChunks.push(b.text);
              req.onEvent({
                ts: nowIso(),
                type: "text_delta",
                text: b.text,
              });
            } else if (b.type === "tool_use" && typeof b.name === "string") {
              req.onEvent({
                ts: nowIso(),
                type: "tool_start",
                toolName: b.name,
              });
            }
          }
        }
      } else if (obj.type === "result") {
        if (typeof obj.result === "string") {
          finalResultText = obj.result;
        }
        const rawUsage = obj.usage as Record<string, unknown> | undefined;
        const costUsd = typeof obj.total_cost_usd === "number" ? obj.total_cost_usd : undefined;
        if (rawUsage || costUsd !== undefined) {
          usage = {
            inputTokens: typeof rawUsage?.input_tokens === "number" ? rawUsage.input_tokens : undefined,
            outputTokens: typeof rawUsage?.output_tokens === "number" ? rawUsage.output_tokens : undefined,
            costUsd,
          };
        }
        req.onEvent({
          ts: nowIso(),
          type: "result",
          text: finalResultText,
          usage,
          raw: obj,
        });
      } else if (obj.type === "error") {
        const msg = typeof obj.error === "string" ? obj.error : JSON.stringify(obj);
        req.onEvent({
          ts: nowIso(),
          type: "error",
          text: msg,
          raw: obj,
        });
      }
    };

    const res = await spawnLineProcess({
      command: "claude",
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

    const resultText = (finalResultText ?? textChunks.join("\n")) || res.stdout.trim();
    if (res.exitCode !== 0 && !resultText) {
      throw new Error(res.stderr.trim() || `claude exited with code ${res.exitCode}`);
    }

    return {
      nativeSessionId,
      resultText,
      exitCode: res.exitCode,
      usage,
    };
  }
}

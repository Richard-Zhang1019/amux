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

export function buildCodexArgs(req: RunRequest): string[] {
  const policyArgs = codexPolicyArgs(req.permissionPolicy);
  const modelArgs = req.model ? ["--model", req.model] : [];
  const extraArgs = req.extraArgs ?? [];

  if (req.nativeSessionId) {
    return [
      "exec",
      "resume",
      "--json",
      ...policyArgs,
      ...modelArgs,
      ...extraArgs,
      req.nativeSessionId,
      req.prompt,
    ];
  }

  return [
    "exec",
    "--json",
    "-C",
    req.cwd,
    ...policyArgs,
    ...modelArgs,
    ...extraArgs,
    req.prompt,
  ];
}

function codexPolicyArgs(policy: PermissionPolicy): string[] {
  switch (policy) {
    case "readonly":
      return ["-s", "read-only"];
    case "accept-edits":
      return ["-s", "workspace-write"];
    case "full-auto":
      return ["--full-auto"];
  }
}

export class CodexAdapter implements HarnessAdapter {
  readonly id = "codex";
  readonly kind = "builtin" as const;

  async checkAvailable(): Promise<AdapterAvailability> {
    return probeCommand("codex", ["--version"]);
  }

  async execute(req: RunRequest): Promise<RunOutcome> {
    const args = buildCodexArgs(req);
    let nativeSessionId = req.nativeSessionId;
    const textChunks: string[] = [];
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

      if (obj.type === "thread.started" && typeof obj.thread_id === "string") {
        if (obj.thread_id !== nativeSessionId) {
          nativeSessionId = obj.thread_id;
          req.onEvent({
            ts: nowIso(),
            type: "session_bound",
            nativeSessionId,
            raw: obj,
          });
        }
      } else if (obj.type === "item.started" && obj.item && typeof obj.item === "object") {
        const item = obj.item as Record<string, unknown>;
        if (item.type === "command_execution" || item.type === "mcp_tool_call" || item.type === "file_change") {
          req.onEvent({
            ts: nowIso(),
            type: "tool_start",
            toolName: String(item.type),
          });
        }
      } else if (obj.type === "item.completed" && obj.item && typeof obj.item === "object") {
        const item = obj.item as Record<string, unknown>;
        if (item.type === "agent_message" && typeof item.text === "string" && item.text.length > 0) {
          textChunks.push(item.text);
          req.onEvent({
            ts: nowIso(),
            type: "text_delta",
            text: item.text,
          });
        } else if (item.type === "command_execution" || item.type === "mcp_tool_call" || item.type === "file_change") {
          req.onEvent({
            ts: nowIso(),
            type: "tool_end",
            toolName: String(item.type),
          });
        }
      } else if (obj.type === "turn.completed") {
        const rawUsage = obj.usage as Record<string, unknown> | undefined;
        if (rawUsage) {
          usage = {
            inputTokens: typeof rawUsage.input_tokens === "number" ? rawUsage.input_tokens : undefined,
            outputTokens: typeof rawUsage.output_tokens === "number" ? rawUsage.output_tokens : undefined,
          };
        }
        req.onEvent({
          ts: nowIso(),
          type: "result",
          text: textChunks.join("\n"),
          usage,
          raw: obj,
        });
      } else if (obj.type === "error" || obj.type === "turn.failed") {
        const msg =
          typeof obj.message === "string"
            ? obj.message
            : obj.error && typeof (obj.error as Record<string, unknown>).message === "string"
              ? String((obj.error as Record<string, unknown>).message)
              : JSON.stringify(obj);
        req.onEvent({
          ts: nowIso(),
          type: "error",
          text: msg,
          raw: obj,
        });
      }
    };

    const res = await spawnLineProcess({
      command: "codex",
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

    const resultText = textChunks.join("\n") || res.stdout.trim();
    if (res.exitCode !== 0 && !resultText) {
      throw new Error(res.stderr.trim() || `codex exited with code ${res.exitCode}`);
    }

    return {
      nativeSessionId,
      resultText,
      exitCode: res.exitCode,
      usage,
    };
  }
}

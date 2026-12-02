import type { CustomAdapterConfig } from "../config.js";
import {
  buildChildEnv,
  nowIso,
  probeCommand,
  spawnLineProcess,
  type AdapterAvailability,
  type HarnessAdapter,
  type RunOutcome,
  type RunRequest,
} from "./types.js";

function substituteTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? "");
}

function extractByPathOrRegex(input: unknown, expr?: string): string | undefined {
  if (!expr) return undefined;

  if (expr.startsWith("/") && expr.lastIndexOf("/") > 0) {
    const lastSlash = expr.lastIndexOf("/");
    const pattern = expr.slice(1, lastSlash);
    const flags = expr.slice(lastSlash + 1);
    const regex = new RegExp(pattern, flags);
    const source = typeof input === "string" ? input : JSON.stringify(input);
    const match = source.match(regex);
    return match?.[1] ?? match?.[0];
  }

  if (expr.startsWith("$.")) {
    const parts = expr.slice(2).split(".");
    let cur: unknown = input;
    for (const part of parts) {
      if (cur === null || typeof cur !== "object") return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === "string" ? cur : cur !== undefined ? String(cur) : undefined;
  }

  return undefined;
}

export function buildCustomArgs(cfg: CustomAdapterConfig, req: RunRequest): string[] {
  const vars: Record<string, string> = {
    prompt: req.prompt,
    sessionId: req.nativeSessionId ?? "",
    cwd: req.cwd,
    model: req.model ?? "",
  };

  const baseTemplate =
    req.nativeSessionId && cfg.resumeArgs.length > 0 ? cfg.resumeArgs : cfg.createArgs;
  const resolvedBase = baseTemplate.map((arg) => substituteTemplate(arg, vars));
  const permArgs = cfg.permissionArgs[req.permissionPolicy] ?? [];
  const extraArgs = req.extraArgs ?? [];
  return [...resolvedBase, ...permArgs, ...extraArgs];
}

export class CustomCliAdapter implements HarnessAdapter {
  readonly id: string;
  readonly kind = "custom" as const;
  private readonly cfg: CustomAdapterConfig;

  constructor(id: string, cfg: CustomAdapterConfig) {
    this.id = id;
    this.cfg = cfg;
  }

  async checkAvailable(): Promise<AdapterAvailability> {
    const res = await probeCommand(this.cfg.command, ["--version"]);
    if (res.available) return res;
    const helpRes = await probeCommand(this.cfg.command, ["--help"]);
    if (helpRes.available) return { available: true, version: `custom (${this.cfg.command})` };
    return res;
  }

  async execute(req: RunRequest): Promise<RunOutcome> {
    const args = buildCustomArgs(this.cfg, req);
    let nativeSessionId = req.nativeSessionId;
    const ndjsonLines: unknown[] = [];

    const res = await spawnLineProcess({
      command: this.cfg.command,
      args,
      cwd: req.cwd,
      env: buildChildEnv(req.nextDepth, this.cfg.env),
      stdinText: this.cfg.promptMode === "stdin" ? req.prompt : undefined,
      signal: req.signal,
      onStdoutLine: (line) => {
        if (this.cfg.outputFormat === "ndjson") {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            ndjsonLines.push(parsed);
            const maybeSid = extractByPathOrRegex(parsed, this.cfg.extract.sessionId);
            if (maybeSid && maybeSid !== nativeSessionId) {
              nativeSessionId = maybeSid;
              req.onEvent({ ts: nowIso(), type: "session_bound", nativeSessionId, raw: parsed });
            }
            const maybeText = extractByPathOrRegex(parsed, this.cfg.extract.resultText);
            if (maybeText) {
              req.onEvent({ ts: nowIso(), type: "text_delta", text: maybeText });
            }
          } catch {
            // Non-JSON line
          }
        }
      },
      onStderrLine: (line) => {
        if (line.trim()) {
          req.onEvent({ ts: nowIso(), type: "status", text: line });
        }
      },
    });

    if (res.aborted) {
      throw new Error("Run cancelled");
    }

    let resultText = res.stdout.trim();
    if (this.cfg.outputFormat === "json") {
      try {
        const parsed = JSON.parse(res.stdout) as unknown;
        const extractedSid = extractByPathOrRegex(parsed, this.cfg.extract.sessionId);
        if (extractedSid && extractedSid !== nativeSessionId) {
          nativeSessionId = extractedSid;
          req.onEvent({ ts: nowIso(), type: "session_bound", nativeSessionId, raw: parsed });
        }
        const extractedText = extractByPathOrRegex(parsed, this.cfg.extract.resultText);
        if (extractedText !== undefined) {
          resultText = extractedText;
        }
      } catch {
        // Keep raw stdout
      }
    } else if (this.cfg.outputFormat === "ndjson") {
      const texts = ndjsonLines
        .map((obj) => extractByPathOrRegex(obj, this.cfg.extract.resultText))
        .filter((t): t is string => typeof t === "string" && t.length > 0);
      if (texts.length > 0) {
        resultText = texts.join("\n");
      }
    } else {
      const extractedSid = extractByPathOrRegex(res.stdout, this.cfg.extract.sessionId);
      if (extractedSid && extractedSid !== nativeSessionId) {
        nativeSessionId = extractedSid;
        req.onEvent({ ts: nowIso(), type: "session_bound", nativeSessionId });
      }
      const extractedText = extractByPathOrRegex(res.stdout, this.cfg.extract.resultText);
      if (extractedText !== undefined) {
        resultText = extractedText;
      }
    }

    if (res.exitCode !== 0 && !resultText) {
      throw new Error(res.stderr.trim() || `${this.cfg.command} exited with code ${res.exitCode}`);
    }

    req.onEvent({
      ts: nowIso(),
      type: "result",
      text: resultText,
    });

    return {
      nativeSessionId,
      resultText,
      exitCode: res.exitCode,
    };
  }
}

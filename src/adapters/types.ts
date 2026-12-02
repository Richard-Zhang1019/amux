import { spawn } from "node:child_process";
import type { PermissionPolicy } from "../config.js";

export type { PermissionPolicy };

export interface NormalizedEvent {
  ts: string;
  type:
    | "session_bound"
    | "text_delta"
    | "tool_start"
    | "tool_end"
    | "status"
    | "result"
    | "error";
  nativeSessionId?: string;
  text?: string;
  toolName?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
  };
  raw?: unknown;
}

export interface RunRequest {
  runId: string;
  cwd: string;
  prompt: string;
  nativeSessionId?: string;
  model?: string;
  permissionPolicy: PermissionPolicy;
  addDirs?: string[];
  extraArgs?: string[];
  nextDepth: number;
  signal: AbortSignal;
  onEvent: (ev: NormalizedEvent) => void;
}

export interface RunOutcome {
  nativeSessionId?: string;
  resultText: string;
  exitCode: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
  };
}

export interface AdapterAvailability {
  available: boolean;
  version?: string;
  reason?: string;
}

export interface HarnessAdapter {
  readonly id: string;
  readonly kind: "builtin" | "acp" | "custom";
  checkAvailable(): Promise<AdapterAvailability>;
  execute(req: RunRequest): Promise<RunOutcome>;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function buildChildEnv(
  nextDepth: number,
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...(extraEnv ?? {}),
    AMUX_DEPTH: String(nextDepth),
  };
}

export async function probeCommand(
  command: string,
  args: string[] = ["--version"],
): Promise<AdapterAvailability> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      resolve({
        available: false,
        reason: e.code === "ENOENT" ? `Command '${command}' not found` : e.message,
      });
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolve({ available: false, reason: "Timed out probing command" });
    }, 5000);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        available: false,
        reason: err.code === "ENOENT" ? `Command '${command}' not found` : err.message,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const firstLine = (stdout || stderr).split(/\r?\n/)[0]?.trim();
      if (code === 0) {
        resolve({ available: true, version: firstLine || "available" });
      } else {
        resolve({
          available: false,
          reason: firstLine || `Exited with code ${code ?? -1}`,
        });
      }
    });
  });
}

export interface SpawnLineOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText?: string;
  signal: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface SpawnLineResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  aborted: boolean;
}

export async function spawnLineProcess(opts: SpawnLineOptions): Promise<SpawnLineResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(new Error("Run cancelled before process start"));
      return;
    }

    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutFull = "";
    let stderrFull = "";
    let stdoutBuf = "";
    let stderrBuf = "";
    let aborted = false;
    let termTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanupTimers = () => {
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      try {
        child.kill("SIGINT");
      } catch {
        // Ignore
      }
      termTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
      }, 3000);
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }, 6000);
    };

    opts.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdoutFull += text;
      stdoutBuf += text;
      let idx: number;
      while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, idx).replace(/\r$/, "");
        stdoutBuf = stdoutBuf.slice(idx + 1);
        opts.onStdoutLine?.(line);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderrFull += text;
      stderrBuf += text;
      let idx: number;
      while ((idx = stderrBuf.indexOf("\n")) !== -1) {
        const line = stderrBuf.slice(0, idx).replace(/\r$/, "");
        stderrBuf = stderrBuf.slice(idx + 1);
        opts.onStderrLine?.(line);
      }
    });

    child.on("error", (err) => {
      cleanupTimers();
      reject(err);
    });

    child.on("close", (code) => {
      cleanupTimers();
      if (stdoutBuf.length > 0) {
        opts.onStdoutLine?.(stdoutBuf.replace(/\r$/, ""));
      }
      if (stderrBuf.length > 0) {
        opts.onStderrLine?.(stderrBuf.replace(/\r$/, ""));
      }
      resolve({
        exitCode: code ?? (aborted ? 130 : 1),
        stdout: stdoutFull,
        stderr: stderrFull,
        aborted,
      });
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
  });
}

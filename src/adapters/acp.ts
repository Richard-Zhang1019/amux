import { spawn } from "node:child_process";
import type { AcpAdapterConfig } from "../config.js";
import {
  buildChildEnv,
  nowIso,
  probeCommand,
  type AdapterAvailability,
  type HarnessAdapter,
  type PermissionPolicy,
  type RunOutcome,
  type RunRequest,
} from "./types.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function isReadOnlyToolKind(kind: string): boolean {
  const k = kind.toLowerCase();
  return k === "read" || k === "search" || k === "think" || k === "fetch";
}

function isEditOrReadToolKind(kind: string): boolean {
  const k = kind.toLowerCase();
  return isReadOnlyToolKind(k) || k === "edit" || k === "move" || k === "delete";
}

function shouldAllowTool(policy: PermissionPolicy, toolKind: string): boolean {
  if (policy === "full-auto") return true;
  if (policy === "accept-edits") return isEditOrReadToolKind(toolKind);
  return isReadOnlyToolKind(toolKind);
}

function selectPermissionOption(
  policy: PermissionPolicy,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
  const toolKind = typeof toolCall.kind === "string" ? toolCall.kind : "other";
  const allow = shouldAllowTool(policy, toolKind);

  const options = Array.isArray(params.options)
    ? (params.options as Array<Record<string, unknown>>)
    : [];

  if (allow) {
    const preferred =
      options.find((o) => o.kind === "allow_once") ??
      options.find((o) => o.kind === "allow_always") ??
      options.find((o) => typeof o.optionId === "string" && String(o.kind || "").includes("allow"));
    if (preferred && typeof preferred.optionId === "string") {
      return { outcome: { outcome: "selected", optionId: preferred.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  const rejectOpt =
    options.find((o) => o.kind === "reject_once") ??
    options.find((o) => o.kind === "reject_always") ??
    options.find((o) => typeof o.optionId === "string" && String(o.kind || "").includes("reject"));
  if (rejectOpt && typeof rejectOpt.optionId === "string") {
    return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

export class AcpAdapter implements HarnessAdapter {
  readonly id: string;
  readonly kind = "acp" as const;
  private readonly cfg: AcpAdapterConfig;

  constructor(id: string, cfg: AcpAdapterConfig) {
    this.id = id;
    this.cfg = cfg;
  }

  async checkAvailable(): Promise<AdapterAvailability> {
    const res = await probeCommand(this.cfg.command, ["--help"]);
    if (!res.available) return res;
    return { available: true, version: `acp (${this.cfg.command})` };
  }

  async execute(req: RunRequest): Promise<RunOutcome> {
    if (req.signal.aborted) {
      throw new Error("Run cancelled before ACP start");
    }

    const child = spawn(this.cfg.command, this.cfg.args, {
      cwd: req.cwd,
      env: buildChildEnv(req.nextDepth, this.cfg.env),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let nextId = 1;
    let sessionId = req.nativeSessionId;
    const textChunks: string[] = [];
    const pending = new Map<
      number | string,
      { resolve: (val: unknown) => void; reject: (err: Error) => void }
    >();

    let closed = false;
    let closeReject: ((err: Error) => void) | undefined;

    const sendMessage = (msg: Record<string, unknown>) => {
      if (closed || child.stdin.destroyed) return;
      child.stdin.write(JSON.stringify(msg) + "\n");
    };

    const callRpc = (method: string, params: Record<string, unknown>): Promise<unknown> => {
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error("ACP process already closed"));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        sendMessage({ jsonrpc: "2.0", id, method, params });
      });
    };

    let stdoutBuf = "";
    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        return;
      }

      // Response to our request
      if (msg.id !== undefined && !msg.method) {
        const waiter = pending.get(msg.id);
        if (!waiter) return;
        pending.delete(msg.id);
        if (msg.error) {
          waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          waiter.resolve(msg.result);
        }
        return;
      }

      // Notification from agent
      if (msg.method === "session/update" && msg.params) {
        const update = (msg.params.update ?? msg.params) as Record<string, unknown>;
        const updateType = String(update.sessionUpdate ?? update.type ?? "");
        if (updateType === "agent_message_chunk") {
          const content = update.content as Record<string, unknown> | undefined;
          const text = typeof content?.text === "string" ? content.text : undefined;
          if (text) {
            textChunks.push(text);
            req.onEvent({ ts: nowIso(), type: "text_delta", text });
          }
        } else if (updateType === "tool_call") {
          const toolName = typeof update.title === "string" ? update.title : String(update.kind ?? "tool");
          req.onEvent({ ts: nowIso(), type: "tool_start", toolName });
        } else if (updateType === "tool_call_update") {
          const status = String(update.status ?? "");
          if (status === "completed" || status === "failed") {
            const toolName = typeof update.title === "string" ? update.title : String(update.toolCallId ?? "tool");
            req.onEvent({ ts: nowIso(), type: "tool_end", toolName });
          }
        }
        return;
      }

      // Incoming request from agent (e.g. session/request_permission)
      if (msg.id !== undefined && msg.method === "session/request_permission") {
        const responseResult = selectPermissionOption(req.permissionPolicy, msg.params ?? {});
        sendMessage({ jsonrpc: "2.0", id: msg.id, result: responseResult });
        return;
      }

      // Unknown incoming request: reply method not found so agent doesn't hang
      if (msg.id !== undefined && msg.method) {
        sendMessage({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      let idx: number;
      while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, idx).replace(/\r$/, "");
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        req.onEvent({ ts: nowIso(), type: "status", text });
      }
    });

    const exitPromise = new Promise<number>((resolve) => {
      child.on("error", (err) => {
        closed = true;
        for (const waiter of pending.values()) {
          waiter.reject(err);
        }
        pending.clear();
        closeReject?.(err);
        resolve(1);
      });

      child.on("close", (code) => {
        closed = true;
        if (stdoutBuf.trim()) {
          handleLine(stdoutBuf);
        }
        const err = new Error(`ACP process exited unexpectedly (code ${code ?? -1})`);
        for (const waiter of pending.values()) {
          waiter.reject(err);
        }
        pending.clear();
        resolve(code ?? 0);
      });
    });

    const onAbort = () => {
      if (sessionId) {
        sendMessage({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId },
        });
      }
      setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
      }, 300);
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }, 2000);
    };
    req.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const initResult = (await callRpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "amux", version: "0.1.0" },
      })) as Record<string, unknown> | undefined;

      const agentCaps = (initResult?.agentCapabilities ?? {}) as Record<string, unknown>;
      const supportsLoad = agentCaps.loadSession === true;

      if (sessionId && supportsLoad) {
        await callRpc("session/load", {
          sessionId,
          cwd: req.cwd,
          mcpServers: [],
        });
      } else {
        const newSessionResult = (await callRpc("session/new", {
          cwd: req.cwd,
          mcpServers: [],
        })) as Record<string, unknown>;
        if (typeof newSessionResult?.sessionId !== "string" || !newSessionResult.sessionId) {
          throw new Error("ACP session/new did not return a sessionId");
        }
        sessionId = newSessionResult.sessionId;
        req.onEvent({
          ts: nowIso(),
          type: "session_bound",
          nativeSessionId: sessionId,
          raw: newSessionResult,
        });
      }

      const promptResult = (await callRpc("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: req.prompt }],
      })) as Record<string, unknown> | undefined;

      if (req.signal.aborted) {
        throw new Error("Run cancelled");
      }

      const resultText =
        textChunks.join("") ||
        (typeof promptResult?.text === "string" ? promptResult.text : "");

      req.onEvent({
        ts: nowIso(),
        type: "result",
        text: resultText,
        raw: promptResult,
      });

      child.stdin.end();
      setTimeout(() => {
        if (!closed) {
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore
          }
        }
      }, 250);
      const exitCode = await exitPromise;

      return {
        nativeSessionId: sessionId,
        resultText,
        exitCode,
      };
    } catch (err) {
      if (!closed) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
      }
      throw err;
    } finally {
      req.signal.removeEventListener("abort", onAbort);
    }
  }
}

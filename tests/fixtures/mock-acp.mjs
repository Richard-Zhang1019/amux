#!/usr/bin/env node
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stdout.write("mock-acp server\n");
  process.exit(0);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

const sessions = new Map();
let activeTimer = null;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

let nextServerReqId = 100;
const pendingPermission = new Map();

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to server-initiated request (session/request_permission)
  if (msg.id !== undefined && !msg.method) {
    const cb = pendingPermission.get(msg.id);
    if (cb) {
      pendingPermission.delete(msg.id);
      cb(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "mock-acp", version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sid = `acp_ses_${Date.now()}`;
    sessions.set(sid, { history: [] });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: sid },
    });
    return;
  }

  if (msg.method === "session/load") {
    const sid = msg.params?.sessionId;
    if (!sessions.has(sid)) {
      sessions.set(sid, { history: ["restored"] });
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { loaded: true, sessionId: sid },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const promptItems = msg.params?.prompt ?? [];
    const promptText = promptItems.map((p) => p.text ?? "").join("");
    const state = sessions.get(sid) ?? { history: [] };
    state.history.push(promptText);
    sessions.set(sid, state);

    if (promptText.includes("[slow]")) {
      activeTimer = setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "slow-done" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }, 1500);
      return;
    }

    // Request edit permission to test permission policy enforcement
    const permReqId = nextServerReqId++;
    pendingPermission.set(permReqId, (permRes) => {
      const outcome = permRes?.outcome;
      const allowed = outcome?.outcome === "selected" && outcome?.optionId === "allow_once";
      const reply = `acp(${sid}) turns=${state.history.length} editAllowed=${allowed} prompt=${promptText}`;

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_1",
            title: "Edit file",
            kind: "edit",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
    });

    send({
      jsonrpc: "2.0",
      id: permReqId,
      method: "session/request_permission",
      params: {
        sessionId: sid,
        toolCall: { toolCallId: "tc_1", kind: "edit", title: "Edit file" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      },
    });
  }
});

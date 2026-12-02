#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mock-cli 1.0.0\n");
  process.exit(0);
}

let prompt = "";
let resumeId = "";
let delayMs = 0;
let logFile = "";

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "-p" && args[i + 1] !== undefined) {
    prompt = args[i + 1];
    i += 1;
  } else if (a === "--resume" && args[i + 1] !== undefined) {
    resumeId = args[i + 1];
    i += 1;
  } else if (a === "--delay-ms" && args[i + 1] !== undefined) {
    delayMs = Number.parseInt(args[i + 1], 10) || 0;
    i += 1;
  } else if (a === "--log-file" && args[i + 1] !== undefined) {
    logFile = args[i + 1];
    i += 1;
  }
}

const sessionId = resumeId || `mock_ses_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
const effectiveDelay = prompt.includes("[slow]") && delayMs === 0 ? 400 : delayMs;

const recordEvent = (phase) => {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(
    logFile,
    JSON.stringify({ ts: Date.now(), phase, prompt, sessionId, amuxDepth: process.env.AMUX_DEPTH }) + "\n",
    "utf8",
  );
};

recordEvent("start");

const finish = () => {
  recordEvent("end");
  const mode = resumeId ? "resumed" : "created";
  process.stdout.write(
    JSON.stringify({
      session_id: sessionId,
      result: `[${mode}:${sessionId}] depth=${process.env.AMUX_DEPTH ?? "unset"} echo=${prompt}`,
    }) + "\n",
  );
  process.exit(0);
};

if (effectiveDelay > 0) {
  const timer = setTimeout(finish, effectiveDelay);
  process.on("SIGINT", () => {
    clearTimeout(timer);
    recordEvent("sigint");
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    clearTimeout(timer);
    recordEvent("sigterm");
    process.exit(143);
  });
} else {
  finish();
}

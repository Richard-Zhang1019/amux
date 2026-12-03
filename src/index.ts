#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PermissionPolicySchema,
  ensureAmuxDirs,
  getAmuxPaths,
  loadConfig,
  writeDefaultConfig,
} from "./config.js";
import { AmuxEngine } from "./core/engine.js";
import { handoffSession } from "./core/handoff.js";
import { syncAntigravityConversations } from "./core/sync.js";
import { runMcpStdioServer } from "./mcp/server.js";
import { openDatabase } from "./store/db.js";
import { listSessionEvents } from "./store/sessions.js";

const VERSION = "0.1.0";

function printHelp(): void {
  const text = `amux v${VERSION} — Cross-harness Agent Session Multiplexer

Usage:
  amux <command> [options]

Commands:
  mcp                         Start the stdio MCP server
  init [--force]              Create starter config in $AMUX_HOME/config.json
  doctor [--json]             Check availability of local harness adapters
  sessions <subcommand>       Manage sessions (list | show | register | sync | update | archive)
  dispatch [options] <prompt> Dispatch a prompt to an existing or new session
  run <run_id> [options]      Inspect or wait on a run
  cancel <run_id>             Cancel a queued or running run
  handoff [options]           Hand off a session to a new session/harness
  install-skill [options]     Install portable SKILL.md for supported harnesses

Global options:
  -h, --help                  Show help
  -v, --version               Show version

Examples:
  amux init
  amux doctor
  amux dispatch --new --title "Auth refactor" --cwd /repo --harness claude "Audit JWT refresh"
  amux dispatch --session ses_1234 "Add unit tests for token rotation"
  amux install-skill --target all
`;
  process.stdout.write(text);
}

interface ParsedArgs {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

function parseFlags(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === "-h") {
      flags.help = true;
    } else if (token === "-v") {
      flags.version = true;
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === "string" ? val : undefined;
}

function numFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const raw = strFlag(flags, name);
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid integer for --${name}: ${raw}`);
  }
  return parsed;
}

async function withEngine<T>(fn: (engine: AmuxEngine) => Promise<T>): Promise<T> {
  const paths = getAmuxPaths();
  ensureAmuxDirs(paths);
  const config = loadConfig(paths);
  const db = openDatabase(paths.dbPath);
  const engine = new AmuxEngine(db, config, paths);
  try {
    return await fn(engine);
  } finally {
    await engine.drainAll();
    db.close();
  }
}

function resolveSkillSourcePath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../skills/amux/SKILL.md"),
    path.resolve(here, "../../skills/amux/SKILL.md"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Bundled SKILL.md not found. Checked: ${candidates.join(", ")}`);
}

function installSkill(argv: string[]): void {
  const { flags } = parseFlags(argv);
  const target = strFlag(flags, "target") ?? "all";
  const customDir = strFlag(flags, "dir");
  const home = os.homedir();
  const srcPath = resolveSkillSourcePath();
  const content = fs.readFileSync(srcPath, "utf8");

  const targets: Record<string, string> = {
    antigravity: path.join(home, ".gemini", "config", "skills", "amux", "SKILL.md"),
    claude: path.join(home, ".claude", "skills", "amux", "SKILL.md"),
    codex: path.join(home, ".codex", "skills", "amux", "SKILL.md"),
    agents: path.join(home, ".agents", "skills", "amux", "SKILL.md"),
  };

  const destPaths: string[] = [];
  if (customDir) {
    destPaths.push(path.join(path.resolve(customDir), "amux", "SKILL.md"));
  } else if (target === "all") {
    destPaths.push(...Object.values(targets));
  } else if (targets[target]) {
    destPaths.push(targets[target]!);
  } else {
    throw new Error(
      `Unknown --target '${target}'. Valid targets: antigravity, claude, codex, agents, all`,
    );
  }

  for (const dest of destPaths) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, "utf8");
    process.stdout.write(`Installed skill -> ${dest}\n`);
  }
}

async function handleDoctor(argv: string[]): Promise<void> {
  const { flags } = parseFlags(argv);
  const asJson = Boolean(flags.json);
  const paths = getAmuxPaths();

  const data = await withEngine(async (engine) => engine.listAdapters());
  if (asJson) {
    process.stdout.write(JSON.stringify({ paths, ...data }, null, 2) + "\n");
    return;
  }

  process.stdout.write(`amux home:       ${paths.homeDir}\n`);
  process.stdout.write(`config file:     ${paths.configPath}${fs.existsSync(paths.configPath) ? "" : " (using defaults)"}\n`);
  process.stdout.write(`default harness: ${data.defaultHarness}\n\n`);
  process.stdout.write("Adapters:\n");
  for (const a of data.adapters) {
    const status = a.available ? "OK" : "UNAVAILABLE";
    const detail = a.available ? a.version ?? "" : a.reason ?? "";
    process.stdout.write(`  - ${a.id.padEnd(18)} [${a.kind.padEnd(7)}] ${status.padEnd(12)} ${detail}\n`);
  }
}

async function handleSessions(argv: string[]): Promise<void> {
  const sub = argv[0] && !argv[0].startsWith("-") ? argv[0] : "list";
  const rest = argv[0] && !argv[0].startsWith("-") ? argv.slice(1) : argv;
  const { flags, positionals } = parseFlags(rest);

  await withEngine(async (engine) => {
    if (sub === "list") {
      const status = (strFlag(flags, "status") ?? "active") as "active" | "archived" | "all";
      const sessions = engine.listSessions({
        query: strFlag(flags, "query"),
        cwd: strFlag(flags, "cwd"),
        harness: strFlag(flags, "harness"),
        status,
        limit: numFlag(flags, "limit") ?? 20,
      });
      if (flags.json) {
        process.stdout.write(JSON.stringify({ sessions }, null, 2) + "\n");
        return;
      }
      if (sessions.length === 0) {
        process.stdout.write("No matching sessions.\n");
        return;
      }
      for (const s of sessions) {
        process.stdout.write(
          `${s.id}  [${s.status}]  (${s.harness})  ${s.title}  | cwd=${s.cwd} | turns=${s.turnCount}\n`,
        );
        if (s.summary) {
          process.stdout.write(`  summary: ${s.summary}\n`);
        }
      }
      return;
    }

    if (sub === "show") {
      const id = positionals[0] ?? strFlag(flags, "id");
      if (!id) throw new Error("Usage: amux sessions show <session_id>");
      const session = engine.getSession(id);
      if (!session) throw new Error(`Session '${id}' not found.`);
      const runs = engine.listRuns(id, 10);
      const events = listSessionEvents(engine.db, id, 20);
      process.stdout.write(JSON.stringify({ session, runs, events }, null, 2) + "\n");
      return;
    }

    if (sub === "register") {
      const title = strFlag(flags, "title");
      const nativeSessionId = strFlag(flags, "native-id");
      if (!title || !nativeSessionId) {
        throw new Error(
          "Usage: amux sessions register --title <title> --native-id <id> [--cwd <dir>] [--harness antigravity-native] [--summary ...] [--tags a,b] [--parent <id>] [--turns <n>]",
        );
      }
      const tagsRaw = strFlag(flags, "tags");
      const session = engine.registerSession({
        title,
        cwd: path.resolve(strFlag(flags, "cwd") ?? process.cwd()),
        harness: strFlag(flags, "harness"),
        nativeSessionId,
        summary: strFlag(flags, "summary"),
        tags: tagsRaw ? tagsRaw.split(",").map((t) => t.trim()).filter(Boolean) : undefined,
        parentSessionId: strFlag(flags, "parent"),
        turnCount: numFlag(flags, "turns"),
      });
      process.stdout.write(JSON.stringify({ session }, null, 2) + "\n");
      return;
    }

    if (sub === "sync") {
      const source = strFlag(flags, "source") ?? "antigravity";
      if (source !== "antigravity") {
        throw new Error(`Unsupported sync --source '${source}'. Supported: antigravity`);
      }
      const excludeRaw = strFlag(flags, "exclude");
      const excludeIds = excludeRaw
        ? excludeRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      if (process.env.ANTIGRAVITY_CONVERSATION_ID) {
        excludeIds.push(process.env.ANTIGRAVITY_CONVERSATION_ID);
      }
      const res = await syncAntigravityConversations(engine, {
        lsAddress: strFlag(flags, "ls-address"),
        csrfToken: strFlag(flags, "csrf-token"),
        excludeIds,
        currentProjectId: process.env.ANTIGRAVITY_PROJECT_ID,
        currentProjectCwd: process.cwd(),
        includeFrontdesk: Boolean(flags["include-frontdesk"]),
      });
      if (flags.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
        return;
      }
      process.stdout.write(
        `Synced ${res.total} session(s) from antigravity (created=${res.created}, updated=${res.updated}, skipped=${res.skipped})\n`,
      );
      for (const s of res.sessions) {
        process.stdout.write(`  - ${s.id}  (${s.nativeSessionId})  ${s.title}\n`);
      }
      return;
    }

    if (sub === "update") {
      const id = positionals[0] ?? strFlag(flags, "id");
      if (!id) throw new Error("Usage: amux sessions update <session_id> [--title ...] [--summary ...] [--tags a,b] [--status active|archived] [--native-id <id>] [--increment-turn]");
      const tagsRaw = strFlag(flags, "tags");
      const statusRaw = strFlag(flags, "status") as "active" | "archived" | undefined;
      const updated = engine.updateSession({
        sessionId: id,
        title: strFlag(flags, "title"),
        summary: strFlag(flags, "summary"),
        tags: tagsRaw !== undefined ? tagsRaw.split(",").map((t) => t.trim()).filter(Boolean) : undefined,
        status: statusRaw,
        nativeSessionId: strFlag(flags, "native-id"),
        incrementTurn: Boolean(flags["increment-turn"]),
      });
      if (!updated) throw new Error(`Session '${id}' not found.`);
      process.stdout.write(JSON.stringify({ session: updated }, null, 2) + "\n");
      return;
    }

    if (sub === "archive") {
      const id = positionals[0] ?? strFlag(flags, "id");
      if (!id) throw new Error("Usage: amux sessions archive <session_id>");
      const updated = engine.updateSession({ sessionId: id, status: "archived" });
      if (!updated) throw new Error(`Session '${id}' not found.`);
      process.stdout.write(JSON.stringify({ session: updated }, null, 2) + "\n");
      return;
    }

    throw new Error(`Unknown sessions subcommand '${sub}'. Use: list | show | register | sync | update | archive`);
  });
}

async function handleDispatch(argv: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(argv);
  const prompt = positionals.join(" ").trim() || strFlag(flags, "prompt");
  if (!prompt) {
    throw new Error(
      "Usage: amux dispatch (--session <id> | --new --title <title> [--cwd <dir>] [--harness <h>]) [--wait <ms>] <prompt>",
    );
  }

  const sessionId = strFlag(flags, "session");
  const isNew = Boolean(flags.new);

  if (!sessionId && !isNew) {
    throw new Error("Specify either --session <id> or --new.");
  }

  const policyRaw = strFlag(flags, "policy");
  const policy = policyRaw ? PermissionPolicySchema.parse(policyRaw) : undefined;
  const tagsRaw = strFlag(flags, "tags");
  const tags = tagsRaw ? tagsRaw.split(",").map((t) => t.trim()).filter(Boolean) : undefined;

  await withEngine(async (engine) => {
    const result = await engine.dispatch({
      sessionId,
      newSession: isNew
        ? {
            title: strFlag(flags, "title") ?? prompt.slice(0, 60),
            cwd: path.resolve(strFlag(flags, "cwd") ?? process.cwd()),
            harness: strFlag(flags, "harness"),
            model: strFlag(flags, "model"),
            permissionPolicy: policy,
            tags,
            initialSummary: strFlag(flags, "summary"),
          }
        : undefined,
      prompt,
      waitMs: numFlag(flags, "wait"),
    });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  });
}

async function handleRun(argv: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(argv);
  const runId = positionals[0] ?? strFlag(flags, "id");
  if (!runId) {
    throw new Error("Usage: amux run <run_id> [--wait <ms>] [--tail <n>]");
  }
  await withEngine(async (engine) => {
    const result = await engine.getRun(
      runId,
      numFlag(flags, "wait") ?? 0,
      numFlag(flags, "tail") ?? 10,
    );
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  });
}

async function handleCancel(argv: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(argv);
  const runId = positionals[0] ?? strFlag(flags, "id");
  if (!runId) {
    throw new Error("Usage: amux cancel <run_id>");
  }
  await withEngine(async (engine) => {
    const result = engine.cancelRun(runId);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  });
}

async function handleHandoff(argv: string[]): Promise<void> {
  const { flags } = parseFlags(argv);
  const sourceSessionId = strFlag(flags, "source");
  const handoffSummary = strFlag(flags, "summary");
  if (!sourceSessionId || !handoffSummary) {
    throw new Error(
      "Usage: amux handoff --source <session_id> --summary <text> [--harness <h>] [--cwd <dir>] [--no-archive] [--prompt <text>] [--wait <ms>]",
    );
  }
  const policyRaw = strFlag(flags, "policy");
  const targetPermissionPolicy = policyRaw ? PermissionPolicySchema.parse(policyRaw) : undefined;

  await withEngine(async (engine) => {
    const result = await handoffSession(engine, {
      sourceSessionId,
      targetHarness: strFlag(flags, "harness"),
      targetCwd: strFlag(flags, "cwd") ? path.resolve(strFlag(flags, "cwd")!) : undefined,
      targetModel: strFlag(flags, "model"),
      targetPermissionPolicy,
      handoffSummary,
      title: strFlag(flags, "title"),
      archiveSource: !Boolean(flags["no-archive"]),
      initialPrompt: strFlag(flags, "prompt"),
      waitMs: numFlag(flags, "wait"),
    });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const rest = argv.slice(1);
  switch (cmd) {
    case "mcp":
      await runMcpStdioServer();
      return;
    case "init": {
      const { flags } = parseFlags(rest);
      const res = writeDefaultConfig(Boolean(flags.force));
      process.stdout.write(
        res.created
          ? `Created config at ${res.path}\n`
          : `Config already exists at ${res.path} (pass --force to overwrite)\n`,
      );
      return;
    }
    case "doctor":
      await handleDoctor(rest);
      return;
    case "sessions":
      await handleSessions(rest);
      return;
    case "dispatch":
      await handleDispatch(rest);
      return;
    case "run":
      await handleRun(rest);
      return;
    case "cancel":
      await handleCancel(rest);
      return;
    case "handoff":
      await handleHandoff(rest);
      return;
    case "install-skill":
      installSkill(rest);
      return;
    default:
      throw new Error(`Unknown command '${cmd}'. Run 'amux --help' for usage.`);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

export const PermissionPolicySchema = z.enum(["readonly", "accept-edits", "full-auto"]);
export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;

export const AcpAdapterConfigSchema = z.object({
  type: z.literal("acp"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).default({}),
});
export type AcpAdapterConfig = z.infer<typeof AcpAdapterConfigSchema>;

export const CustomAdapterConfigSchema = z.object({
  type: z.literal("custom"),
  command: z.string().min(1),
  promptMode: z.enum(["arg", "stdin"]).default("arg"),
  outputFormat: z.enum(["json", "ndjson", "text"]).default("text"),
  createArgs: z.array(z.string()).default([]),
  resumeArgs: z.array(z.string()).default([]),
  permissionArgs: z
    .object({
      readonly: z.array(z.string()).optional(),
      "accept-edits": z.array(z.string()).optional(),
      "full-auto": z.array(z.string()).optional(),
    })
    .default({}),
  extract: z
    .object({
      sessionId: z.string().optional(),
      resultText: z.string().optional(),
    })
    .default({}),
  env: z.record(z.string()).default({}),
});
export type CustomAdapterConfig = z.infer<typeof CustomAdapterConfigSchema>;

export const AdapterConfigSchema = z.discriminatedUnion("type", [
  AcpAdapterConfigSchema,
  CustomAdapterConfigSchema,
]);
export type AdapterConfig = z.infer<typeof AdapterConfigSchema>;

export const AmuxConfigSchema = z.object({
  defaultHarness: z.string().min(1).default("claude"),
  defaultPermissionPolicy: PermissionPolicySchema.default("accept-edits"),
  defaultWaitMs: z.number().int().min(0).default(15000),
  maxConcurrency: z.number().int().min(1).default(6),
  maxDepth: z.number().int().min(1).default(1),
  adapters: z.record(AdapterConfigSchema).default({}),
});
export type AmuxConfig = z.infer<typeof AmuxConfigSchema>;

export interface AmuxPaths {
  homeDir: string;
  configPath: string;
  dbPath: string;
  runsDir: string;
}

export function getAmuxPaths(): AmuxPaths {
  const homeDir = process.env.AMUX_HOME
    ? path.resolve(process.env.AMUX_HOME)
    : path.join(os.homedir(), ".amux");
  return {
    homeDir,
    configPath: path.join(homeDir, "config.json"),
    dbPath: path.join(homeDir, "amux.db"),
    runsDir: path.join(homeDir, "runs"),
  };
}

export function ensureAmuxDirs(paths: AmuxPaths = getAmuxPaths()): void {
  fs.mkdirSync(paths.homeDir, { recursive: true });
  fs.mkdirSync(paths.runsDir, { recursive: true });
}

export function loadConfig(paths: AmuxPaths = getAmuxPaths()): AmuxConfig {
  if (!fs.existsSync(paths.configPath)) {
    return AmuxConfigSchema.parse({});
  }
  const raw = fs.readFileSync(paths.configPath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  return AmuxConfigSchema.parse(parsed);
}

export function createStarterConfig(): AmuxConfig {
  return AmuxConfigSchema.parse({
    defaultHarness: "claude",
    defaultPermissionPolicy: "accept-edits",
    defaultWaitMs: 15000,
    maxConcurrency: 6,
    maxDepth: 1,
    adapters: {
      "acp:agy": {
        type: "acp",
        command: "agy",
        args: ["acp", "--stdio"],
        env: {},
      },
      "custom:deepseek-code": {
        type: "custom",
        command: "deepseek-code",
        promptMode: "arg",
        outputFormat: "json",
        createArgs: ["-p", "{{prompt}}", "--json"],
        resumeArgs: ["-p", "{{prompt}}", "--resume", "{{sessionId}}", "--json"],
        permissionArgs: {
          readonly: ["--readonly"],
          "accept-edits": ["--auto-edit"],
          "full-auto": ["--yes"],
        },
        extract: {
          sessionId: "$.session_id",
          resultText: "$.result",
        },
        env: {},
      },
    },
  });
}

export function writeDefaultConfig(
  force = false,
  paths: AmuxPaths = getAmuxPaths(),
): { path: string; created: boolean } {
  ensureAmuxDirs(paths);
  if (fs.existsSync(paths.configPath) && !force) {
    return { path: paths.configPath, created: false };
  }
  const config = createStarterConfig();
  fs.writeFileSync(paths.configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  return { path: paths.configPath, created: true };
}

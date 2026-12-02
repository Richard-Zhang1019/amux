# amux

**Agent Session Multiplexer** (`amux`) lets you talk inside a single front-desk conversation while automatically matching your requests to persistent, topic-isolated worker sessions across **Claude Code**, **Codex CLI**, **Antigravity CLI (`agy`)**, **ACP** agents, and custom CLIs (such as **DeepSeek Code**).

- **Zero extra LLM API key**: `amux` stores state locally in SQLite (Node 22+ `node:sqlite` + FTS5) and lets your active front-desk agent perform semantic routing using `amux_list_sessions`.
- **Hybrid sync/async dispatch**: Fast turns return immediately within `wait_ms`; long-running coding tasks seamlessly continue in the background with NDJSON event logs (`~/.amux/runs/<run_id>.ndjson`) and `amux_get_run` polling.
- **Per-session FIFO serialization**: Requests targeting the same session execute strictly in order; requests across different sessions run concurrently.
- **Cross-harness handoff**: Transfer a session's distilled context to another harness (`claude` -> `codex` -> `agy`) with `amux_handoff_session`.

## Requirements

- Node.js `>= 22.5.0` (uses built-in `node:sqlite` with FTS5)
- At least one installed agent harness CLI (`claude`, `codex`, `agy`, or a custom/ACP CLI)

## Quickstart

```bash
npm install
npm run build
node dist/src/index.js init
node dist/src/index.js doctor
```

Install the portable front-desk skill for your agents:

```bash
node dist/src/index.js install-skill --target all
```

## MCP Configuration

Add `amux` to Antigravity, Claude Code, Codex, or Cursor:

```json
{
  "mcpServers": {
    "amux": {
      "command": "node",
      "args": ["/path/to/amux/dist/src/index.js", "mcp"]
    }
  }
}
```

## Custom & ACP Adapters (`~/.amux/config.json`)

Running `amux init` creates a starter `~/.amux/config.json` with `acp:agy` and a `custom:deepseek-code` template:

```json
{
  "defaultHarness": "claude",
  "defaultPermissionPolicy": "accept-edits",
  "defaultWaitMs": 15000,
  "maxConcurrency": 6,
  "maxDepth": 1,
  "adapters": {
    "acp:agy": {
      "type": "acp",
      "command": "agy",
      "args": ["acp", "--stdio"]
    },
    "custom:deepseek-code": {
      "type": "custom",
      "command": "deepseek-code",
      "promptMode": "arg",
      "outputFormat": "json",
      "createArgs": ["-p", "{{prompt}}", "--json"],
      "resumeArgs": ["-p", "{{prompt}}", "--resume", "{{sessionId}}", "--json"],
      "permissionArgs": {
        "readonly": ["--readonly"],
        "accept-edits": ["--auto-edit"],
        "full-auto": ["--yes"]
      },
      "extract": {
        "sessionId": "$.session_id",
        "resultText": "$.result"
      }
    }
  }
}
```

## MCP Tools

1. `amux_list_adapters` — Probe available harnesses and return the default harness.
2. `amux_list_sessions` — Hybrid FTS5 + substring search across active/archived sessions.
3. `amux_dispatch` — Resume an existing session (`session_id`) or create a new one (`new_session`).
4. `amux_get_run` — Check run status, tail NDJSON events, and fetch final output.
5. `amux_update_session` — Refresh rolling summary, title, tags, or archive status.
6. `amux_cancel_run` — Cancel a queued or running job.
7. `amux_handoff_session` — Hand off distilled context to a fresh session/harness.

## Testing

```bash
npm test
```

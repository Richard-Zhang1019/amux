import type { AmuxConfig } from "../config.js";
import { AcpAdapter } from "./acp.js";
import { AgyAdapter } from "./agy.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { CustomCliAdapter } from "./custom.js";
import type { AdapterAvailability, HarnessAdapter } from "./types.js";

export interface AdapterSummary extends AdapterAvailability {
  id: string;
  kind: "builtin" | "acp" | "custom";
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, HarnessAdapter>();

  constructor(config: AmuxConfig) {
    this.register(new ClaudeAdapter());
    this.register(new CodexAdapter());
    this.register(new AgyAdapter());

    // Built-in ACP shortcut for agy unless overridden in config.adapters
    if (!config.adapters["acp:agy"]) {
      this.register(
        new AcpAdapter("acp:agy", {
          type: "acp",
          command: "agy",
          args: ["acp", "--stdio"],
          env: {},
        }),
      );
    }

    for (const [id, adapterCfg] of Object.entries(config.adapters)) {
      if (adapterCfg.type === "acp") {
        this.register(new AcpAdapter(id, adapterCfg));
      } else if (adapterCfg.type === "custom") {
        this.register(new CustomCliAdapter(id, adapterCfg));
      }
    }
  }

  register(adapter: HarnessAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): HarnessAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) {
      const availableIds = Array.from(this.adapters.keys()).join(", ");
      throw new Error(`Unknown harness adapter '${id}'. Registered adapters: ${availableIds}`);
    }
    return adapter;
  }

  list(): HarnessAdapter[] {
    return Array.from(this.adapters.values());
  }

  async probeAll(): Promise<AdapterSummary[]> {
    const list = this.list();
    return Promise.all(
      list.map(async (adapter) => {
        const status = await adapter.checkAvailable();
        return {
          id: adapter.id,
          kind: adapter.kind,
          ...status,
        };
      }),
    );
  }
}

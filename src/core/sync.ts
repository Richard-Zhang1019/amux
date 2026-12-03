import type { SessionRecord } from "../store/sessions.js";
import type { AmuxEngine, RegisterSessionInput } from "./engine.js";

export interface SyncAntigravityOptions {
  lsAddress?: string;
  csrfToken?: string;
  excludeIds?: string[];
  currentProjectId?: string;
  currentProjectCwd?: string;
  includeFrontdesk?: boolean;
  maxConversations?: number;
}

export interface SyncAntigravityResult {
  total: number;
  created: number;
  updated: number;
  skipped: number;
  sessions: SessionRecord[];
}

interface AntigravityConversation {
  id: string;
  metadata?: {
    projectId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    tags?: string[];
    archived?: boolean;
  };
  state?: {
    summary?: string;
  };
}

interface ListConversationsResponse {
  conversations?: AntigravityConversation[];
  nextPageToken?: string;
}

function isFrontdeskConversation(conv: AntigravityConversation): boolean {
  const summary = (conv.state?.summary ?? "").trim().toLowerCase();
  if (summary.startsWith("/amux")) {
    return true;
  }
  const title = (conv.annotations?.title ?? "").trim();
  if (/amux\s+(single\s+entry|master\s+control|front[- ]?desk)/i.test(title)) {
    return true;
  }
  return false;
}

function resolveConversationCwd(
  projectId: string | undefined,
  opts: SyncAntigravityOptions,
): string {
  if (projectId && opts.currentProjectId && projectId === opts.currentProjectId && opts.currentProjectCwd) {
    return opts.currentProjectCwd;
  }
  if (projectId && projectId !== "outside-of-project") {
    return `project:${projectId}`;
  }
  return "outside-of-project";
}

export async function syncAntigravityConversations(
  engine: AmuxEngine,
  opts: SyncAntigravityOptions = {},
): Promise<SyncAntigravityResult> {
  const lsAddress = (opts.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? "").trim();
  const csrfToken = (opts.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? "").trim();
  if (!lsAddress || !csrfToken) {
    throw new Error(
      "Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN. Run inside an Antigravity agent shell or pass --ls-address and --csrf-token.",
    );
  }

  const maxConversations = Math.max(1, opts.maxConversations ?? 200);
  const collected: AntigravityConversation[] = [];
  let pageToken: string | undefined;

  while (collected.length < maxConversations) {
    const pageSize = Math.min(50, maxConversations - collected.length);
    const body: Record<string, unknown> = {
      pageSize,
      includeArchived: false,
    };
    if (pageToken) {
      body.pageToken = pageToken;
    }

    const res = await fetch(
      `http://${lsAddress}/product.v1.ConversationService/ListConversations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        body: JSON.stringify(body),
      },
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`ConversationService/ListConversations failed (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as ListConversationsResponse;
    const items = Array.isArray(data.conversations) ? data.conversations : [];
    collected.push(...items);

    if (!data.nextPageToken || items.length === 0) {
      break;
    }
    pageToken = data.nextPageToken;
  }

  const excludeSet = new Set(opts.excludeIds ?? []);
  const toSync: RegisterSessionInput[] = [];
  let skipped = 0;

  for (const conv of collected) {
    if (!conv || typeof conv.id !== "string" || !conv.id) {
      skipped += 1;
      continue;
    }
    if (excludeSet.has(conv.id) || conv.annotations?.archived === true) {
      skipped += 1;
      continue;
    }
    if (!opts.includeFrontdesk && isFrontdeskConversation(conv)) {
      skipped += 1;
      continue;
    }

    const rawSummary = (conv.state?.summary ?? "").trim();
    const rawTitle = (conv.annotations?.title ?? "").trim();
    const title = rawTitle || (rawSummary ? rawSummary.slice(0, 60) : conv.id);
    const tags = Array.from(
      new Set([
        ...(conv.metadata?.tags ?? []),
        ...(conv.annotations?.tags ?? []),
        "antigravity",
        "imported",
      ]),
    );

    toSync.push({
      title,
      summary: rawSummary,
      cwd: resolveConversationCwd(conv.metadata?.projectId, opts),
      harness: "antigravity-native",
      nativeSessionId: conv.id,
      tags,
      turnCount: 1,
    });
  }

  const syncRes = engine.syncSessions(toSync);
  return {
    total: syncRes.total,
    created: syncRes.created,
    updated: syncRes.updated,
    skipped,
    sessions: syncRes.sessions,
  };
}

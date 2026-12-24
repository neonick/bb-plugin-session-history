import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { clip, oneLine, TranscriptBuilder, type SessionSummary, type Transcript } from "./types.js";

type Threads = Pick<BbPluginApi["sdk"]["threads"], "list" | "timeline">;

/** With no archived filter the SDK returns both active and archived threads. */
export async function listBbSessions(threads: Threads): Promise<SessionSummary[]> {
  const sessions = new Map<string, SessionSummary>();
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const page = await threads.list({ limit, offset, includeHidden: false });
    for (const thread of page) {
      if (thread.deletedAt !== null || thread.visibility === "hidden") continue;
      const firstPrompt = oneLine(thread.titleFallback ?? "");
      sessions.set(thread.id, {
        agent: "bb", id: thread.id, projectId: thread.projectId,
        title: clip(oneLine(thread.title || firstPrompt || thread.id), 200), firstPrompt,
        cwd: thread.environmentPath ?? "", gitBranch: thread.environmentBranchName,
        createdAt: thread.createdAt, updatedAt: thread.updatedAt, archived: thread.archivedAt !== null,
        model: null, file: "", sizeBytes: 0,
      });
    }
    if (page.length < limit) return [...sessions.values()];
  }
}

/** The UI opens the native thread. The CLI reads the same visible conversation via the SDK. */
export async function readBbTranscript(threads: Threads, threadId: string): Promise<Transcript> {
  const builder = new TranscriptBuilder();
  const cursor: { beforeAnchorId?: string; beforeAnchorSeq?: string } = {};
  do {
    const page = await threads.timeline({ threadId, includeNestedRows: "true", ...cursor });
    // Walk newest first so a very long thread still shows its latest messages.
    function visit(rows: typeof page.rows): void {
      for (let i = rows.length - 1; i >= 0 && !builder.full; i--) {
        const row = rows[i]!;
        if (row.kind === "turn" && row.children) visit(row.children);
        if (row.kind === "conversation" && (row.role === "assistant" || row.initiator !== "system")) {
          builder.push(row.role, row.text, row.createdAt);
        } else if (row.kind === "work" && (row.workKind === "tool" || row.workKind === "command")) {
          builder.push("tool", row.workKind === "tool" ? row.toolName : row.command, row.createdAt);
        }
      }
    }
    visit(page.rows);
    const older = page.timelinePage.olderCursor;
    if (!older) break;
    cursor.beforeAnchorId = older.anchorId;
    cursor.beforeAnchorSeq = String(older.anchorSeq);
  } while (!builder.full);
  builder.entries.reverse();
  return builder.result();
}

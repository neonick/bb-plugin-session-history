import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { addMessage, FileCache, listDirs, listJsonl, mapLimit, readDb, scanJsonl } from "./files.js";
import { clip, oneLine, toMs, TranscriptBuilder, type SessionSummary, type Transcript } from "./types.js";

const cache = new FileCache<SessionSummary>();

function ompMessage(builder: TranscriptBuilder, record: Record<string, unknown>) {
  if (record.type === "message") {
    addMessage(builder, record);
  } else if (record.type === "custom_message" && record.customType === "skill-prompt") {
    const details = record.details as { name?: string; args?: string } | undefined;
    const prompt = details?.name ? `/${details.name} ${details.args ?? ""}`
      : typeof record.content === "string" ? record.content.split("\nUser:").at(1) : null;
    if (prompt) builder.push("user", prompt, toMs(record.timestamp));
  }
}

async function summarize(file: string, info: { mtimeMs: number; size: number }): Promise<SessionSummary | null> {
  const first = new TranscriptBuilder();
  let id = "", cwd = "", title = "", firstPrompt = "";
  let createdAt = info.mtimeMs;
  let model: string | null = null;
  await scanJsonl(file, null, (row) => {
    if (row.type === "session") {
      if (typeof row.id === "string") id = row.id;
      if (typeof row.cwd === "string") cwd = row.cwd;
      if (!title && typeof row.title === "string") title = row.title;
      createdAt = toMs(row.timestamp) ?? createdAt;
    } else if (row.type === "title" || row.type === "title_change") {
      if (typeof row.title === "string") title = row.title;
    } else if (row.type === "model_change" && typeof row.model === "string" && (!row.role || row.role === "default")) {
      model = row.model;
    } else if (!firstPrompt) {
      ompMessage(first, row);
      const prompt = first.entries.find((entry) => entry.role === "user");
      if (prompt) firstPrompt = clip(oneLine(prompt.text), 300);
    }
    // OMP keeps the current title at the head. Small legacy logs may only have title_change.
    if (firstPrompt && info.size > 64 * 1024) return false;
  });
  if (!id || !firstPrompt) return null;
  return {
    agent: "omp", id, cwd, title: clip(oneLine(title), 200), firstPrompt, model, gitBranch: null,
    createdAt, updatedAt: info.mtimeMs, archived: false, file, sizeBytes: info.size,
  };
}

export async function listOmpSessions(warn: (reason: string) => void, home = homedir(), env = process.env) {
  const root = path.join(home, ".omp");
  const candidates = [env.PI_CODING_AGENT_DIR, env.OMP_AGENT_DIR, path.join(root, "agent"),
    ...(await listDirs(path.join(root, "profiles"))).map((dir) => path.join(dir, "agent"))];
  const dirs = new Set<string>();
  for (const dir of candidates) {
    if (!dir) continue;
    const resolved = await realpath(dir.startsWith("~/") ? path.join(home, dir.slice(2)) : dir).catch(() => null);
    if (resolved) dirs.add(resolved);
  }
  const sessions = new Map<string, SessionSummary>();
  for (const dir of dirs) {
    const titles = new Map<string, string>();
    await readDb(path.join(dir, "history.db"), (db) => {
      for (const row of db.prepare("SELECT session_id, title FROM session_titles").iterate()) {
        if (typeof row.session_id === "string" && typeof row.title === "string") titles.set(row.session_id, row.title);
      }
    }).catch((error) => warn(`OMP titles: ${error.message}`));
    // Only main sessions: nested directories contain subagents, not independent conversations.
    const buckets = await listDirs(path.join(dir, "sessions"));
    const files = (await mapLimit(buckets, 8, listJsonl)).flat();
    await mapLimit(files, 8, async (file) => {
      const row = await cache.get(file, (info) => summarize(file, info)).catch(() => null);
      if (!row || (sessions.get(row.id)?.updatedAt ?? -1) >= row.updatedAt) return;
      const title = row.title || oneLine(titles.get(row.id) ?? "") || row.firstPrompt;
      sessions.set(row.id, { ...row, title: clip(title, 200) });
    });
  }
  return [...sessions.values()];
}

export async function readOmpTranscript(file: string, complete = false): Promise<Transcript> {
  const builder = new TranscriptBuilder(complete);
  await scanJsonl(file, ['"message"', '"custom_message"'], (row) => {
    ompMessage(builder, row);
    return !builder.full;
  });
  return builder.result();
}

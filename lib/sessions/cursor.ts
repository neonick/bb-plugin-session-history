import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { addMessage, FileCache, listDirs, listJsonl, mapLimit, readDb, scanJsonl } from "./files.js";
import { clip, oneLine, toMs, TranscriptBuilder, type SessionSummary, type Transcript } from "./types.js";

const cache = new FileCache<SessionSummary>();
const home = homedir();
const config = process.platform === "darwin" ? path.join(home, "Library/Application Support")
  : process.platform === "win32" ? process.env.APPDATA || path.join(home, "AppData/Roaming")
  : process.env.XDG_CONFIG_HOME || path.join(home, ".config");

function parseObject(value: unknown) {
  if (typeof value !== "string") return;
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch { /* Cursor may still be writing a record. */ }
}

// A slug alone can't distinguish a path separator from a dash in a project name.
export function cursorSlug(folder: string): string {
  return folder.replace(/^[/\\]+|[/\\]+$/g, "").replace(/[^a-zA-Z0-9-]/g, "-");
}

async function workspaceFolders(user: string) {
  const folders = new Map<string, string>();
  await mapLimit(await listDirs(path.join(user, "workspaceStorage")), 8, async (dir) => {
    try {
      const uri = parseObject(await readFile(path.join(dir, "workspace.json"), "utf8"))?.folder;
      if (typeof uri !== "string" || !uri.startsWith("file:")) return;
      const folder = fileURLToPath(uri);
      const slug = cursorSlug(folder);
      folders.set(slug, folders.has(slug) && folders.get(slug) !== folder ? "" : folder);
    } catch { /* Deleted and multi-root workspaces may have no local folder. */ }
  });
  return folders;
}

async function fromFiles(projects: string, folders: Map<string, string>) {
  const sessions = new Map<string, SessionSummary>();
  const roots = (await listDirs(projects)).map((dir) => path.join(dir, "agent-transcripts"));
  const dirs = (await mapLimit(roots, 8, listDirs)).flat().filter((dir) => path.basename(dir) !== "subagents");
  const files = (await mapLimit([...roots, ...dirs], 8, listJsonl)).flat();
  await mapLimit(files, 8, async (file) => {
    const id = path.basename(file, ".jsonl");
    const parent = path.dirname(file);
    const root = path.basename(parent) === "agent-transcripts" ? parent : path.dirname(parent);
    const slug = path.basename(path.dirname(root));
    const summary = await cache.get(file, async (info) => {
      const first = new TranscriptBuilder();
      let cwd = "";
      await scanJsonl(file, null, (row) => {
        if (typeof row.cwd === "string") cwd = row.cwd;
        if (row.role !== "user" && !row.message) return;
        addMessage(first, row);
        return !first.entries.some((entry) => entry.role === "user");
      });
      const prompt = first.entries.find((entry) => entry.role === "user");
      if (!prompt) return null;
      const text = oneLine(prompt.text);
      return {
        agent: "cursor", id, cwd, title: clip(text, 200), firstPrompt: clip(text, 300),
        createdAt: prompt.timestamp ?? info.mtimeMs, updatedAt: info.mtimeMs, file, sizeBytes: info.size,
        gitBranch: null, model: null, archived: false,
      };
    }).catch(() => null);
    if (summary && (sessions.get(id)?.updatedAt ?? -1) < summary.updatedAt) {
      sessions.set(id, { ...summary, cwd: summary.cwd || folders.get(slug) || slug });
    }
  });
  return sessions;
}

export async function listCursorSessions(
  warn: (reason: string) => void,
  projects = path.join(home, ".cursor/projects"),
  user = path.join(config, "Cursor/User"),
): Promise<SessionSummary[]> {
  const sessions = await fromFiles(projects, await workspaceFolders(user));
  const state = path.join(user, "globalStorage/state.vscdb");
  const index = path.join(user, "globalStorage/conversation-search.db");
  // Older IDE chats have no JSONL. Read only their preview here; fetch bubbles on open.
  const ide = new Map<string, SessionSummary>();
  await readDb(index, (db) => {
    const preview = db.prepare("SELECT substr(body, 1, 500) AS text FROM conversation_fts WHERE rowid = ?");
    for (const row of db.prepare("SELECT id, title, updated_at, is_archived, fts_rowid FROM conversations WHERE source = 'local' AND title <> ''").iterate()) {
      if (typeof row.id !== "string" || typeof row.title !== "string") continue;
      const file = sessions.get(row.id);
      const title = clip(oneLine(row.title), 200);
      const updatedAt = toMs(row.updated_at) ?? file?.updatedAt ?? 0;
      if (file) {
        file.title = title;
        file.updatedAt = updatedAt;
        file.archived = row.is_archived === 1;
      } else {
        const text = preview.get(row.fts_rowid)?.text;
        ide.set(row.id, {
          agent: "cursor", id: row.id, title, firstPrompt: typeof text === "string" ? clip(oneLine(text), 300) : "",
          createdAt: updatedAt, updatedAt, cwd: "", archived: row.is_archived === 1,
          file: state, sizeBytes: 0, gitBranch: null, model: null,
        });
      }
    }
  }).catch((error) => warn(`Cursor index: ${error.message}`));
  await readDb(state, (db) => {
    // Composer metadata can outlive the messages. Probe the indexed bubble-key
    // range rather than parsing the entire conversation for every search.
    const bubbles = db.prepare("SELECT 1 FROM cursorDiskKV WHERE key >= ? AND key < ? AND value IS NOT NULL LIMIT 1");
    const legacy = db.prepare("SELECT CAST(value AS TEXT) AS json FROM cursorDiskKV WHERE key = ?");
    function hasMessages(id: string) {
      if (bubbles.get(`bubbleId:${id}:`, `bubbleId:${id};`)) return true;
      const inline = parseObject(legacy.get(`composerData:${id}`)?.json)?.conversation;
      return Array.isArray(inline) && inline.length > 0;
    }
    for (const [id, session] of ide) {
      if (hasMessages(id)) sessions.set(id, session);
    }
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='composerHeaders'").get()) return;
    for (const row of db.prepare("SELECT composerId, isSubagent, value FROM composerHeaders").iterate()) {
      if (typeof row.composerId !== "string") continue;
      const id = row.composerId;
      const meta = parseObject(row.value);
      if (row.isSubagent || meta?.isDraft) { sessions.delete(id); continue; }
      const previous = sessions.get(id);
      const title = typeof meta?.name === "string" ? clip(oneLine(meta.name), 200) : "";
      if (!previous && (!title || !hasMessages(id))) continue;
      const workspace = meta?.workspaceIdentifier as { uri?: { scheme?: string; fsPath?: string } } | undefined;
      const folder = workspace?.uri?.scheme === "file" ? workspace.uri.fsPath : null;
      const createdAt = toMs(meta?.createdAt) ?? previous?.createdAt ?? 0;
      sessions.set(id, {
        agent: "cursor", id, title: title || previous?.title || id, firstPrompt: previous?.firstPrompt ?? "",
        cwd: typeof folder === "string" ? folder : previous?.cwd ?? "", createdAt,
        updatedAt: toMs(meta?.lastUpdatedAt) ?? previous?.updatedAt ?? createdAt,
        file: previous?.file ?? state, sizeBytes: previous?.sizeBytes ?? 0,
        archived: meta?.isArchived === true || !!previous?.archived, gitBranch: null, model: null,
      });
    }
  }).catch((e) => warn(`Cursor IDE: ${e.message}`));
  return [...sessions.values()];
}

export async function readCursorTranscript(session: SessionSummary, complete = false): Promise<Transcript> {
  const builder = new TranscriptBuilder(complete);
  if (session.file.endsWith(".jsonl")) {
    await scanJsonl(session.file, null, (row) => {
      addMessage(builder, row);
      return !builder.full;
    });
  } else {
    await readDb(session.file, async (db) => {
      const query = db.prepare("SELECT CAST(value AS TEXT) AS json FROM cursorDiskKV WHERE key = ?");
      const get = (key: string) => parseObject(query.get(key)?.json);
      const composer = get(`composerData:${session.id}`);
      const headers = composer?.fullConversationHeadersOnly;
      let messages = Array.isArray(headers) && headers.length ? headers : composer?.conversation;
      if (!Array.isArray(messages) || !messages.length) {
        // Newer Cursor builds can store bubbles without a header list.
        const rows = db.prepare(`SELECT CAST(value AS TEXT) AS json FROM cursorDiskKV
          WHERE key >= ? AND key < ? AND value IS NOT NULL ORDER BY rowid`);
        messages = rows.all(`bubbleId:${session.id}:`, `bubbleId:${session.id};`)
          .map((row) => parseObject(row.json))
          .sort((a, b) => (toMs(a?.createdAt) ?? 0) - (toMs(b?.createdAt) ?? 0));
      }
      if (!Array.isArray(messages)) return;
      let count = 0;
      for (const item of messages) {
        if (builder.full) break;
        if (++count % 100 === 0) await setImmediate();
        const bubble = messages === headers ? get(`bubbleId:${session.id}:${item?.bubbleId}`) : item;
        if (!bubble || (bubble.type !== 1 && bubble.type !== 2)) continue;
        const timestamp = toMs(bubble.createdAt ?? item.createdAt);
        if (typeof bubble.text === "string") builder.push(bubble.type === 1 ? "user" : "assistant", bubble.text, timestamp);
        if (typeof bubble.toolFormerData?.name === "string") builder.push("tool", bubble.toolFormerData.name, timestamp);
      }
    });
    if (complete && !builder.entries.length) throw new Error("Cursor conversation is no longer available locally");
  }
  return builder.result();
}

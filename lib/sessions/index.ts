import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isAbsolute } from "node:path";
import { listBbSessions, readBbTranscript } from "./bb.js";
import { listClaudeSessions, readClaudeTranscript } from "./claude.js";
import { listCodexSessions, readCodexTranscript } from "./codex.js";
import { cursorSlug, listCursorSessions, readCursorTranscript } from "./cursor.js";
import { listOmpSessions, readOmpTranscript } from "./omp.js";
import { listQwenSessions, readQwenTranscript } from "./qwen.js";
import { AGENTS, AGENT_NAMES, enabledAgents, type Agent, type SessionSummary, type Transcript } from "./types.js";

export * from "./types.js";

const FRESH_MS = 5_000;

/** Per-activation and per-source: a disabled agent is never scanned, even on a cache miss. */
export function createSessionIndex(bb: BbPluginApi) {
  const settings = bb.settings.define(Object.fromEntries(AGENTS.map((agent) => [agent, {
    type: "boolean", label: `Search ${AGENT_NAMES[agent]}`, default: true,
  } as const])));
  const warn = (message: string) => bb.log.warn(message);
  const sources = {
    claude: listClaudeSessions,
    codex: listCodexSessions,
    qwen: listQwenSessions,
    cursor: () => listCursorSessions(warn),
    bb: () => listBbSessions(bb.sdk.threads),
    omp: () => listOmpSessions(warn),
  };
  const cache = new Map<Agent, { until: number; rows: Promise<SessionSummary[]> }>();
  settings.onChange((next) => {
    for (const agent of cache.keys()) if (next[agent] === false) cache.delete(agent);
    bb.realtime.publish("sources-changed", {});
  });

  function scan(agent: Agent) {
    const cached = cache.get(agent);
    if (cached && cached.until > Date.now()) return cached.rows;
    const entry = {
      until: Infinity,
      rows: sources[agent]().catch((error) => {
        warn(`${agent}: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }).finally(() => { entry.until = Date.now() + FRESH_MS; }),
    };
    cache.set(agent, entry);
    return entry.rows;
  }

  async function listSessions(only?: Agent) {
    const requested = enabledAgents(await settings.get()).filter((agent) => !only || only === agent);
    const results = await Promise.all(requested.map(scan));
    // A setting can change while the first, cold filesystem scan is in flight.
    const current = await settings.get();
    const agents = requested.filter((agent) => current[agent] !== false);
    const sessions = results.flatMap((rows, i) => current[requested[i]!] === false ? [] : rows);
    return { agents, sessions: sessions.sort((a, b) => b.updatedAt - a.updatedAt) };
  }

  async function findSession(agent: Agent, id: string) {
    if ((await settings.get())[agent] === false) return null;
    const match = (session: SessionSummary) => session.id === id;
    const cached = cache.get(agent);
    const rows = scan(agent);
    let found = (await rows).find(match);
    // A newly created session may be missing from an otherwise fresh cached list.
    if (!found && rows === cached?.rows && (await settings.get())[agent] !== false) {
      if (cache.get(agent) === cached) cache.delete(agent);
      found = (await scan(agent)).find(match);
    }
    return (await settings.get())[agent] === false ? null : found ?? null;
  }

  function readTranscript(session: SessionSummary, complete = false): Promise<Transcript> {
    switch (session.agent) {
      case "claude": return readClaudeTranscript(session.file, complete);
      case "codex": return readCodexTranscript(session.file, complete);
      case "qwen": return readQwenTranscript(session.file, complete);
      case "cursor": return readCursorTranscript(session, complete);
      case "bb": return readBbTranscript(bb.sdk.threads, session.id);
      case "omp": return readOmpTranscript(session.file, complete);
    }
  }
  return { listSessions, findSession, readTranscript };
}

export function isUnder(cwd: string, root: string): boolean {
  const base = root.replace(/\/+$/, "");
  return cwd === base || cwd.startsWith(`${base}/`);
}

export function sessionsForProject(sessions: SessionSummary[], projectId: string | null | undefined, roots: string[]) {
  if (projectId == null) return sessions;
  return sessions.filter((session) => session.agent === "bb"
    ? session.projectId === projectId
    : roots.some((root) => root !== "" && inFolder(session, root)));
}

export function inFolder(session: SessionSummary, root: string): boolean {
  if (session.agent === "cursor" && session.cwd && !isAbsolute(session.cwd)) {
    return cursorSlug(root) === session.cwd;
  }
  return isUnder(session.cwd, root);
}

/** Shell commands are copied from local, potentially untrusted session metadata. */
export function resumeCommand(session: SessionSummary): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const id = quote(session.id);
  const cd = isAbsolute(session.cwd) ? `cd ${quote(session.cwd)} && ` : "";
  switch (session.agent) {
    case "claude": return `${cd}claude --resume ${id}`;
    case "codex": return `${cd}codex resume ${id}`;
    case "qwen": return `${cd}qwen --resume ${id}`;
    case "cursor": return `${cd}cursor-agent --resume ${id}`;
    case "bb": return `bb thread open ${id}`;
    case "omp": return `${cd}omp --resume=${quote(session.file)}`;
  }
}

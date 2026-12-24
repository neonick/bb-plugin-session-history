import { codexSessionTitle } from "../lib/sessions/titles.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { listCursorSessions, readCursorTranscript } from "../lib/sessions/cursor.js";
import { listOmpSessions, readOmpTranscript } from "../lib/sessions/omp.js";
import { createSessionIndex, sessionsForProject } from "../lib/sessions/index.js";
import { readBbTranscript } from "../lib/sessions/bb.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { continuationContext, fullTranscript, transcriptParts, CONTEXT_PART_SIZE } from "../lib/sessions/context.js";
import { readClaudeTranscript } from "../lib/sessions/claude.js";
import { readCodexTranscript } from "../lib/sessions/codex.js";
import { readQwenTranscript } from "../lib/sessions/qwen.js";
import type { SessionSummary } from "../lib/sessions/types.js";

test("Cursor merges IDE titles with JSONL, reads DB-only messages in order and ignores subagents", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "cursor-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = path.join(dir, "projects/test/agent-transcripts/a");
  await mkdir(path.join(folder, "subagents"), { recursive: true });
  const user = JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<timestamp>1</timestamp><user_query>Find me</user_query>" }] } });
  await writeFile(path.join(folder, "a.jsonl"), `${user}\n{broken`);
  await writeFile(path.join(folder, "subagents/child.jsonl"), user);
  await mkdir(path.join(dir, "globalStorage"));
  const db = new DatabaseSync(path.join(dir, "globalStorage/state.vscdb"));
  try {
    db.exec(`CREATE TABLE composerHeaders(composerId, isSubagent, value);
      CREATE TABLE cursorDiskKV(key PRIMARY KEY, value);
      INSERT INTO composerHeaders VALUES ('a',0,'{"name":"IDE title"}'), ('b',0,'{"name":"Old chat"}'),
        ('c',0,'{"name":"New chat"}'), ('d',0,'{"name":"Empty chat"}');
      INSERT INTO cursorDiskKV VALUES ('composerData:b','{"fullConversationHeadersOnly":[{"bubbleId":"x"},{"bubbleId":"y"}]}'),
        ('bubbleId:b:y','{"type":2,"text":"Answer"}'), ('bubbleId:b:x','{"type":1,"text":"Question"}'),
        ('composerData:c','{"fullConversationHeadersOnly":[]}'), ('composerData:d','{}'),
        ('bubbleId:c:z','{"type":2,"text":"Second","createdAt":200}'), ('bubbleId:c:p','{"type":1,"text":"First","createdAt":100}');`);
  } finally { db.close(); }
  const list = await listCursorSessions(assert.fail, path.join(dir, "projects"), dir);
  assert.deepEqual(list.map((s) => [s.id, s.title, s.firstPrompt]), [["a", "IDE title", "Find me"], ["b", "Old chat", ""], ["c", "New chat", ""]]);
  assert.deepEqual((await readCursorTranscript(list[2]!)).entries.map((e) => e.text), ["First", "Second"]);
  assert.equal((await readCursorTranscript(list[0]!)).entries[0]?.text, "Find me");
  assert.deepEqual((await readCursorTranscript(list[1]!)).entries.map((e) => e.text), ["Question", "Answer"]);
});

test("OMP profile sessions keep their own titles, skill prompts and text, not internal messages", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "omp-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = path.join(dir, ".omp/profiles/dev/agent");
  const bucket = path.join(profile, "sessions/repo");
  await mkdir(bucket, { recursive: true });
  await writeFile(path.join(bucket, "s.jsonl"), [
    { type: "title", title: "Updated name" },
    { type: "session", id: "s", title: "Old name", cwd: "/a-b" },
    { type: "custom_message", customType: "skill-prompt", details: { name: "review", args: "branch" } },
    { type: "custom_message", customType: "advisor", content: "ignore" },
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", text: "ignore" }, { type: "toolCall", name: "read", arguments: { path: "a" } }, { type: "text", text: "Done" }] } },
  ].map((row) => JSON.stringify(row)).join("\n"));
  const list = await listOmpSessions(assert.fail, dir, { OMP_AGENT_DIR: profile });
  assert.deepEqual(list.map((s) => [s.title, s.firstPrompt, s.cwd]), [["Updated name", "/review branch", "/a-b"]]);
  assert.deepEqual((await readOmpTranscript(list[0]!.file)).entries.map((e) => e.text), ["/review branch", "read: a", "Done"]);
});

test("BB paginates nested turns in chronological order without system messages", async () => {
  const conversation = { kind: "conversation", createdAt: 12, role: "user" };
  const timeline = async ({ beforeAnchorId, beforeAnchorSeq }: { beforeAnchorId?: string; beforeAnchorSeq?: string }) => {
    if (beforeAnchorId === undefined) return {
      rows: [{ kind: "turn", children: [{ ...conversation, role: "assistant", text: "Answer" }] }],
      timelinePage: { olderCursor: { anchorId: "older", anchorSeq: 0 } },
    };
    assert.deepEqual([beforeAnchorId, beforeAnchorSeq], ["older", "0"]);
    return {
      rows: [{ ...conversation, initiator: "system", text: "ignore" }, { ...conversation, initiator: "user", text: "Question" }],
      timelinePage: { olderCursor: null },
    };
  };
  const result = await readBbTranscript({ timeline } as unknown as Parameters<typeof readBbTranscript>[0], "thr_test");
  assert.deepEqual(result.entries.map((row) => row.text), ["Question", "Answer"]);
});

test("switching BB off excludes a cached or in-flight result and skips subsequent scans", async () => {
  let scans = 0;
  const values: Record<string, boolean> = { cursor: false, claude: false, codex: false, qwen: false, omp: false };
  let disableDuringScan = false;
  let change: (values: Record<string, boolean>) => void;
  const index = createSessionIndex({
    settings: { define: () => ({ get: async () => ({ ...values }), onChange: (listener: typeof change) => { change = listener; } }) },
    realtime: { publish() {} }, log: { warn: assert.fail },
    sdk: { threads: { list: async () => {
      scans++;
      if (disableDuringScan) {
        values.bb = false;
        change(values);
      }
      return [{ id: "thr_one", titleFallback: "First question", archivedAt: 10, deletedAt: null, visibility: "visible" },
        { id: "thr_two", deletedAt: 11 }, { id: "thr_three", visibility: "hidden", deletedAt: null }];
    } } },
  } as unknown as Parameters<typeof createSessionIndex>[0]);
  assert.deepEqual((await index.listSessions()).sessions.map((s) => [s.id, s.title, s.archived]), [["thr_one", "First question", true]]);
  values.bb = false;
  change!(values);
  assert.deepEqual(await index.listSessions("bb"), { agents: [], sessions: [] });
  assert.equal(await index.findSession("bb", "thr_one"), null);
  assert.equal(scans, 1);
  values.bb = true;
  change!(values);
  disableDuringScan = true;
  assert.deepEqual(await index.listSessions(), { agents: [], sessions: [] });
  assert.equal(scans, 2);
});

const session: SessionSummary = {
  agent: "codex", id: "fixture", title: "Full session", firstPrompt: "start", cwd: "/tmp/project",
  createdAt: 0, updatedAt: 0, gitBranch: null, model: null, archived: false, file: "/tmp/source.jsonl", sizeBytes: 0,
};

test("a project without folders shows only its own BB threads, not all local sessions", () => {
  const own = { ...session, agent: "bb" as const, projectId: "p1", id: "thr_one" };
  const other = { ...own, projectId: "p2", id: "thr_two" };
  const sessions = [session, own, other];
  assert.deepEqual(sessionsForProject(sessions, "p1", []), [own]);
  assert.deepEqual(sessionsForProject(sessions, "p1", [""]), [own]);
  assert.deepEqual(sessionsForProject(sessions, "p1", [session.cwd]), [session, own]);
  assert.deepEqual(sessionsForProject(sessions, null, []), sessions);
});

for (const agent of ["claude", "codex", "qwen"] as const) {
  test(`${agent}: continuation includes long messages and the last message beyond display limits`, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "session-history-test-"));
    const file = path.join(dir, "session.jsonl");
    const messages = ["OPENING " + "x".repeat(45_000), ...Array.from({ length: 4100 }, (_, i) => `message ${i}`), "FINAL STATE marker"];
    const rows = messages.map((text, i) => {
      const timestamp = new Date(i * 1000).toISOString();
      switch (agent) {
        case "claude": return { type: "user", timestamp, message: { role: "user", content: text } };
        case "codex": return { type: "event_msg", timestamp, payload: { type: "user_message", message: text } };
        case "qwen": return { type: "user", provenance: "real_user", timestamp, message: { parts: [{ text }] } };
      }
    });
    try {
      await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n"));
      const read = agent === "claude" ? readClaudeTranscript : agent === "codex" ? readCodexTranscript : readQwenTranscript;
      const display = await read(file);
      assert.equal(display.truncated, true);
      const complete = await read(file, true);
      assert.equal(complete.truncated, false);
      assert.equal(complete.entries.length, messages.length);
      assert.equal(complete.entries[0]!.text, messages[0]);
      assert.equal(complete.entries.at(-1)!.text, "FINAL STATE marker");
      const text = fullTranscript({ ...session, agent }, complete);
      assert.ok(text.includes(messages[0]!));
      assert.ok(text.endsWith("FINAL STATE marker"));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("chunked context retains middle, final state and Unicode across chunk boundaries", () => {
  const text = "a".repeat(CONTEXT_PART_SIZE - 1) + "🦉" + "b".repeat(300_000) + "MIDDLE" + "c".repeat(200_000) + "END";
  const parts = transcriptParts(text);
  assert.equal(parts.join(""), text);
  for (const part of parts) assert.equal(Buffer.from(part).toString("utf8"), part);
  const prompt = continuationContext(session, text, parts.length);
  assert.ok(prompt.includes("Read ALL"));
  assert.ok(prompt.includes(`part=${parts.length}`));
  assert.ok(prompt.includes("session_history_read_context"));
  assert.ok(!prompt.includes("entries from the middle of the session omitted"));
});

test("a bounded transcript cannot be misrepresented as complete context", () => {
  assert.throws(() => fullTranscript(session, { entries: [], truncated: true }), /complete transcript/);
});


test("continuation titles survive direct and chunked context, including existing sessions", async () => {
  const titled = { ...session, title: 'История сессий "Claude" в BB' };
  const text = fullTranscript(titled, { entries: [], truncated: false });
  const direct = continuationContext(titled, text);
  const chunked = continuationContext(titled, text, 2);
  assert.equal(await codexSessionTitle(null, direct, direct, "/missing"), titled.title);
  assert.equal(await codexSessionTitle(null, chunked, chunked, "/missing"), titled.title);
  assert.equal(await codexSessionTitle("Моё название", direct, direct, "/missing"), "Моё название");
  assert.equal(await codexSessionTitle(null, "Обычная сессия", direct, "/missing"), "Обычная сессия");
  const legacy = direct.replace(/^Original session title: .+\n\n/m, "");
  assert.equal(await codexSessionTitle(null, legacy, legacy, "/missing"), titled.title);
  const legacyChunked = chunked.replace(/^Original session title: .+\n\n/m, "");
  const dir = await mkdtemp(path.join(tmpdir(), "session-history-title-"));
  const file = path.join(dir, "session.jsonl");
  try {
    await writeFile(file, JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: {
      type: "DynamicToolCall", tool: "session_history_read_context", arguments: { part: 1 },
      content_items: [{ type: "inputText", text: `Part 1/2; next part: 2\n\n${text}` }],
    } } }));
    assert.equal(await codexSessionTitle(null, legacyChunked, legacyChunked, file), titled.title);
    assert.equal(await codexSessionTitle(null, legacyChunked, legacyChunked, "/missing"), "Продолжение сессии");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

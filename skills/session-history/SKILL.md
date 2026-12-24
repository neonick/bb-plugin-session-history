---
name: session-history
description: Find and read past Claude Code, Codex, Qwen Code, Cursor, BB or OMP sessions on this machine. Use when the user refers to an earlier session, asks what was done before, or wants its resume command.
---

# Past agent sessions

- `bb session-history list [--agent claude|codex|qwen|cursor|bb|omp] [--cwd <path>] [--limit <n>] [--json]` lists enabled sources newest first. `--cwd` keeps sessions inside the folder. Search in Sessions matches titles, initial prompt previews, folders and IDs, not whole transcripts.
- `bb session-history show <agent> <session-id> [--json]` prints the transcript (user and assistant messages; `--json` also includes tool calls). Check `truncated` on large histories.
- Settings → Installed plugins → Session History has one switch per source. `bb plugin config session-history set cursor false` turns Cursor off, `bb plugin config session-history unset cursor` restores the default (on). Disabled sources are omitted from both the UI and CLI.
- BB results open their original thread. Cursor reads local agent transcripts and Cursor IDE databases; OMP reads main sessions in the default, profile and environment-selected agent directories. The plugin never edits these stores.

Opening an external session offers a BB composer below its transcript. Sending the first message starts a linked BB continuation with the text conversation. Large snapshots are read in order with the `session_history_read_context` tool, available only to threads carrying a continuation snapshot. Quote the session title and id when you reference one.

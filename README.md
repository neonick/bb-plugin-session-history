# Session History for BB

A [BB](https://getbb.app) plugin that lists your Claude Code, Codex, Qwen Code,
Cursor and OMP (oh-my-pi) sessions alongside native BB threads.

- **Past sessions** on the new-thread screen shows the selected project's BB
  threads and sessions in its folders. **All folders** lifts the limit.
- **Sessions** in the sidebar: filter by agent and search by title, first prompt
  preview, folder or ID, not the full transcript.
- **Settings → Installed plugins → Session History** has one switch per source.
  All are on by default. Disabled sources are skipped in the UI and CLI.
- BB results open the original thread. External sessions show a transcript with
  optional tool calls, a copyable resume command and a BB composer.
  Choose an agent and send the next
  message; the continuation opens inline and stays linked to the session.
- `bb session-history list|show` for the terminal and for agents (see
  `skills/session-history`).

The interface follows the browser language: Russian or English.

## Where titles come from

| Agent       | Store                                     | Title                                                         |
| ----------- | ----------------------------------------- | ------------------------------------------------------------- |
| Claude Code | `~/.claude/projects/<slug>/*.jsonl`       | custom title → AI title → summary → first prompt              |
| Codex       | `~/.codex/state_5.sqlite` (`threads`)     | thread name → generated title → first prompt; subagents hidden |
| Qwen Code   | `~/.qwen/projects/<slug>/chats/*.jsonl`   | first prompt (Qwen Code stores no title)                      |
| Cursor      | `~/.cursor/projects/*/agent-transcripts` and Cursor's `User/globalStorage` | IDE title or first prompt |
| BB          | BB threads, including archived but not hidden or deleted threads | thread title or prompt preview |
| OMP         | `~/.omp/agent/sessions/*/*.jsonl` and profile agent directories | session title → `history.db` title → first prompt |

`CODEX_HOME` is respected. Without `state_5.sqlite` the plugin falls back to
`session_index.jsonl` and the rollout files.
Cursor can also show IDE-only chats with locally stored messages. OMP checks
`PI_CODING_AGENT_DIR`, `OMP_AGENT_DIR` and `~/.omp/profiles/*/agent` as well as
the default location. Nested subagent logs are skipped.

Original session files are only read. Opening history does not upload it.
Continuing an external session passes its conversation to the agent you select, using
that provider's normal processing. Small conversations are included in full;
large ones are saved without display limits in the plugin database and read
in parts through the `session_history_read_context` agent tool. Tool results and image
contents are not exported; tool calls are described. This creates a new BB
thread with the original title, rather than resuming the provider's native
session. Reopening the session shows the same continuation.

Summaries are cached
in memory per file and refreshed when a file's size or modification time
changes.

## Install

```sh
bb plugin install git:https://github.com/neonick/bb-plugin-session-history.git
```

## Develop

```sh
npm install --include=dev
npm run typecheck
npm test
bb plugin build .
bb plugin install .        # then: bb plugin reload session-history
```

## License

MIT

## What you get

- **Past sessions** on the new-thread screen lists the selected project's BB threads and sessions in its folders. **All folders** shows the rest.
- **Sessions** in the sidebar lists enabled sources, newest first. Search by title, initial prompt preview, folder or ID. Choose which agents to include in **Settings → Installed plugins → Session History**. This also applies to the CLI.
- Open a BB result in its original thread. Cursor and OMP results open a transcript just like Claude Code, Codex and Qwen Code.
- For external sessions, read the transcript, toggle tool calls or copy a resume command for the terminal.
- Continue below the transcript using BB's composer, then keep chatting in the embedded thread. Reopening the session returns to that continuation. The agent receives all text messages; large conversations are stored as complete snapshots and read in parts using the `session_history_read_context` agent tool.
- `bb session-history list` and `bb session-history show` for the terminal, plus a skill that lets agents in BB look up an earlier session.

## Where the titles come from

Each session keeps the name its agent shows. Claude Code uses your custom title or its own generated title. Codex uses the thread name from its local state database, the same one its VS Code extension shows, and hides subagent threads. Qwen Code stores no title, so its first prompt stands in.
Cursor uses the IDE title, BB uses the thread title, and OMP (oh-my-pi) uses the session or history title. When a title is missing, the first prompt serves as a preview.

## Requirements

Sessions are read on the BB server from Claude, Codex, Qwen, Cursor and OMP local stores and the BB thread API. Original sessions are read-only. Sending a continuation of an external session shares the text with the selected agent provider and creates a new BB thread. Tool results and image contents are not exported. The interface follows the browser language, Russian or English.

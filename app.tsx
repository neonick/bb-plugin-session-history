// bb-plugin-session-history — frontend. A "Past sessions" section on the
// new-thread screen (scoped to the selected project) and a "Sessions" page
// with the full list and a transcript at /sessions/<agent>/<id>, under which a
// composer starts a BB thread that continues the session.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Markdown,
  ThreadChat,
  definePluginApp,
  experimental_NewThreadComposer as NewThreadComposer,
  useBbNavigate,
  useRealtime,
  useRpc,
  type NewThreadRequest,
  type PluginHomepageSectionProps,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { SessionRow, TranscriptRow, rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { locale, t } from "@/lib/i18n";
import { AGENTS, AGENT_LABELS, type Agent } from "@/lib/sessions/types";

type AgentFilter = Agent | "all";

const PANEL_PATH = "sessions";
const AGENT_TONE: Record<Agent, string> = {
  claude: "bg-orange-500/15 text-orange-600 dark:text-orange-400",
  codex: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  qwen: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  cursor: "bg-zinc-500/15 text-zinc-700 dark:text-zinc-300",
  bb: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  omp: "bg-rose-500/15 text-rose-700 dark:text-rose-400",
};

const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
function ago(ms: number): string {
  const seconds = Math.round((ms - Date.now()) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["week", 604_800],
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return t.justNow;
}

function dateTime(ms: number | null): string {
  if (ms === null) return "";
  return new Date(ms).toLocaleString(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function folderName(cwd: string): string {
  return cwd.split("/").filter(Boolean).at(-1) ?? cwd;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done);
  } catch (cause) {
    toast.error(errorText(cause));
  }
}

function useSessions(projectId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const [revision, reload] = useState(0);
  const [state, setState] = useState<{
    agents: Agent[];
    sessions: SessionRow[] | null;
    roots: string[];
    error: string | null;
  }>({ agents: [], sessions: null, roots: [], error: null });
  useRealtime("sources-changed", () => reload((v) => v + 1));
  useEffect(() => {
    let active = true;
    setState({ agents: [], sessions: null, roots: [], error: null });
    rpc.call("sessions_list", { projectId }).then(
      (result) => { if (active) setState({ ...result, error: null }); },
      (cause) => { if (active) setState({ agents: [], sessions: [], roots: [], error: errorText(cause) }); },
    );
    return () => { active = false; };
  }, [rpc, projectId, revision]);
  return state;
}

function AgentBadge({ agent }: { agent: Agent }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 w-14 shrink-0 items-center justify-center rounded text-[11px] font-medium",
        AGENT_TONE[agent],
      )}
    >
      {AGENT_LABELS[agent]}
    </span>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

function matches(session: SessionRow, agent: AgentFilter, query: string): boolean {
  if (agent !== "all" && session.agent !== agent) return false;
  if (query === "") return true;
  const haystack = `${session.title}\n${session.firstPrompt}\n${session.cwd}\n${session.id}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => haystack.includes(word));
}

function SessionRowView({
  session,
  showFolder,
  onOpen,
}: {
  session: SessionRow;
  showFolder: boolean;
  onOpen: () => void;
}) {
  const subtitle = [
    showFolder ? folderName(session.cwd) : null,
    session.gitBranch,
    session.archived ? t.archived : null,
  ].filter(Boolean);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        title={session.firstPrompt || session.title}
        className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left text-sm hover:bg-state-hover"
      >
        <AgentBadge agent={session.agent} />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{session.title}</span>
          {subtitle.length > 0 ? (
            <span className="block truncate text-xs text-muted-foreground">{subtitle.join(" · ")}</span>
          ) : null}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">{ago(session.updatedAt)}</span>
      </button>
    </li>
  );
}

function SessionList({ projectId, pageSize, toolbarExtra }: {
  projectId: string | null;
  pageSize: number;
  toolbarExtra?: ReactNode;
}) {
  const navigate = useBbNavigate();
  // Older BB clients support the settings page but not direct navigation to it.
  const openSettings = "experimental_toSettings" in navigate && typeof navigate.experimental_toSettings === "function"
    ? navigate.experimental_toSettings : null;
  const { agents, sessions, roots, error } = useSessions(projectId);
  const [agent, setAgent] = useState<AgentFilter>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  useEffect(() => setLimit(pageSize), [agent, query, pageSize]);

  useEffect(() => {
    if (sessions && agent !== "all" && !agents.includes(agent)) setAgent("all");
  }, [agent, agents, sessions]);
  const counts = useMemo(() => {
    const result: Partial<Record<AgentFilter, number>> = { all: sessions?.length ?? 0 };
    for (const session of sessions ?? []) result[session.agent] = (result[session.agent] ?? 0) + 1;
    return result;
  }, [sessions]);
  const filtered = useMemo(
    () => (sessions ?? []).filter((session) => matches(session, agent, query.trim())),
    [sessions, agent, query],
  );
  const filters: AgentFilter[] = ["all", ...agents];

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1">
          {filters.map((filter) => (
            <Button
              key={filter}
              size="sm"
              variant="ghost"
              aria-pressed={agent === filter}
              disabled={filter !== "all" && !counts[filter]}
              onClick={() => setAgent(filter)}
            >
              {filter === "all" ? t.all : AGENT_LABELS[filter]}
              <span className="text-muted-foreground">{counts[filter] ?? 0}</span>
            </Button>
          ))}
        </div>
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t.search}
          aria-label={t.searchLabel}
          className="h-8 min-w-48 flex-1"
        />
        {toolbarExtra}
        {openSettings && (
          <Button size="sm" variant="ghost" onClick={() => openSettings()}>
            <Icon name="Settings" />
            {t.searchSettings}
          </Button>
        )}
      </div>
      {error !== null ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="mt-2">
        {error !== null ? null : sessions === null ? (
          <EmptyState>{t.loadingList}</EmptyState>
        ) : agents.length === 0 ? (
          <EmptyState>{t.noAgents}</EmptyState>
        ) : filtered.length === 0 ? (
          <EmptyState>{t.emptyList}</EmptyState>
        ) : (
          <>
            <ul className="flex flex-col">
              {filtered.slice(0, limit).map((session) => (
                <SessionRowView
                  key={`${session.agent}/${session.id}`}
                  session={session}
                  showFolder={roots.length === 0}
                  onOpen={() => session.agent === "bb" ? navigate.toThread(session.id)
                    : navigate.toPluginPanel(PANEL_PATH, { subPath: `${session.agent}/${session.id}` })}
                />
              ))}
            </ul>
            {filtered.length > limit ? (
              <Button
                size="sm"
                variant="ghost"
                className="mt-1 w-full text-muted-foreground"
                onClick={() => setLimit((value) => value + 50)}
              >
                {t.showMore(filtered.length - limit)}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function HomepageSessions({ projectId }: PluginHomepageSectionProps) {
  const [allFolders, setAllFolders] = useState(false);
  return (
    <SessionList
      projectId={allFolders ? null : projectId}
      pageSize={8}
      toolbarExtra={
        projectId !== null ? (
          <Button size="sm" variant="ghost" aria-pressed={allFolders} onClick={() => setAllFolders((v) => !v)}>
            {t.allFolders}
          </Button>
        ) : null
      }
    />
  );
}

function Message({ entry }: { entry: TranscriptRow }) {
  if (entry.role === "tool") {
    return (
      <div className="flex items-start gap-2 px-1 font-mono text-xs text-muted-foreground">
        <Icon name="Toolbox" className="mt-0.5 size-3 shrink-0" aria-hidden />
        <span className="min-w-0 break-all">{entry.text}</span>
      </div>
    );
  }
  if (entry.role === "user") {
    return (
      <div className="ml-auto max-w-[85%] rounded-lg bg-muted px-3 py-2 text-sm">
        <div className="whitespace-pre-wrap break-words">{entry.text}</div>
        {entry.timestamp !== null ? (
          <div className="mt-1 text-right text-[11px] text-muted-foreground">{dateTime(entry.timestamp)}</div>
        ) : null}
      </div>
    );
  }
  return <Markdown content={entry.text} className="text-sm" />;
}

const TRANSCRIPT_PAGE = 150;

interface TranscriptData {
  session: SessionRow;
  entries: TranscriptRow[];
  truncated: boolean;
  threadId: string | null;
  suggestedProjectId: string | null;
  suggestedProviderId: string | null;
  suggestedCwd: string | null;
}

/** Header, controls and the old messages; the newest page is shown first. */
function SessionTranscript({ data, onBack }: { data: TranscriptData; onBack: () => void }) {
  const navigate = useBbNavigate();
  const [showTools, setShowTools] = useState(false);
  const [limit, setLimit] = useState(TRANSCRIPT_PAGE);
  const visible = useMemo(
    () => data.entries.filter((entry) => showTools || entry.role !== "tool"),
    [data.entries, showTools],
  );
  const hidden = Math.max(0, visible.length - limit);
  return (
    <div className="mx-auto box-border w-full max-w-3xl px-4 pt-3 md:px-5 md:pt-4">
      <Button size="sm" variant="ghost" onClick={onBack} className="-ml-2">
        <Icon name="ArrowLeft" />
        {t.allSessions}
      </Button>
      <div className="mt-2 flex items-start gap-3">
        <AgentBadge agent={data.session.agent} />
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold leading-snug">{data.session.title}</h1>
          <p className="mt-1 text-xs text-muted-foreground">
            {[
              data.session.cwd,
              data.session.gitBranch,
              data.session.model,
              `${dateTime(data.session.createdAt)} — ${dateTime(data.session.updatedAt)}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {data.threadId !== null ? (
          <Button size="sm" variant="outline" onClick={() => navigate.toThread(data.threadId!)}>
            <Icon name="MessageSquare" />
            {t.openThread}
          </Button>
        ) : null}
        <Button size="sm" variant="outline" onClick={() => copy(data.session.resumeCommand, t.copiedCommand)}>
          <Icon name="Terminal" />
          {t.copyResume}
        </Button>
        <Button size="sm" variant="outline" onClick={() => copy(data.session.id, t.copiedId)}>
          <Icon name="Copy" />
          ID
        </Button>
        <Button size="sm" variant="ghost" aria-pressed={showTools} onClick={() => setShowTools((v) => !v)}>
          <Icon name="Toolbox" />
          {t.tools}
        </Button>
      </div>
      {data.truncated ? (
        <p className="mt-3 text-xs text-muted-foreground">{t.truncated(data.entries.length)}</p>
      ) : null}
      {hidden > 0 ? (
        <Button
          size="sm"
          variant="outline"
          className="mt-4 w-full"
          onClick={() => setLimit((value) => value + TRANSCRIPT_PAGE)}
        >
          {t.showEarlier(hidden)}
        </Button>
      ) : null}
      <div className="mt-5 flex flex-col gap-4">
        {visible.length === 0 ? <EmptyState>{t.emptySession}</EmptyState> : null}
        {visible.slice(hidden).map((entry, index) => (
          <Message key={hidden + index} entry={entry} />
        ))}
      </div>
      <div className="my-6 flex items-center gap-3 text-xs text-muted-foreground">
        <div className="h-px flex-1 bg-border" />
        {data.threadId !== null ? t.continuedHere : t.continueHint}
        <div className="h-px flex-1 bg-border" />
      </div>
    </div>
  );
}

function TranscriptView({ agent, id }: { agent: Agent; id: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [data, setData] = useState<TranscriptData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setData(null);
    setError(null);
    let active = true;
    rpc.call("session_transcript", { agent, id }).then(
      (next) => { if (active) setData(next); },
      (cause) => { if (active) setError(errorText(cause)); },
    );
    return () => { active = false; };
  }, [rpc, agent, id]);

  // Open at the end of the session, where a continuation starts.
  const loaded = data !== null && data.threadId === null;
  useEffect(() => {
    if (loaded && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [loaded]);

  const back = () => navigate.toPluginPanel(PANEL_PATH);
  const onSubmit = async (request: NewThreadRequest) => {
    try {
      const { threadId } = await rpc.call("session_continue", {
        agent,
        id,
        request: request as unknown as { projectId: string; input: Record<string, unknown>[] },
      });
      setData((prev) => (prev === null ? prev : { ...prev, threadId }));
    } catch (cause) {
      toast.error(errorText(cause));
      throw cause;
    }
  };

  if (data !== null && data.threadId !== null) {
    return (
      <ThreadChat
        threadId={data.threadId}
        variant="full"
        layout="contained"
        className="h-full min-h-0 flex-1"
        leadingContent={<SessionTranscript data={data} onBack={back} />}
      />
    );
  }

  return (
    <div ref={scroller} className="h-full min-h-0 flex-1 overflow-y-auto">
      {error !== null ? (
        <div className="mx-auto max-w-3xl px-4 pt-4 md:px-5">
          <Button size="sm" variant="ghost" onClick={back}>{t.allSessions}</Button>
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        </div>
      ) : data === null ? (
        <div className="mx-auto max-w-3xl px-4 pt-4 md:px-5">
          <EmptyState>{t.loadingSession}</EmptyState>
        </div>
      ) : (
        <>
          <SessionTranscript data={data} onBack={back} />
          <div className="sticky bottom-0 bg-background pb-4 pt-2">
            <div className="mx-auto box-border w-full max-w-3xl px-4 md:px-5">
              <NewThreadComposer
                layout="document"
                defaultProjectId={data.suggestedProjectId ?? undefined}
                defaultProviderId={data.suggestedProviderId ?? undefined}
                defaultEnvironment={data.suggestedProjectId && data.suggestedCwd ? { type: "host", workspace: { type: "unmanaged", path: data.suggestedCwd } } : undefined}
                placeholder={t.continuePlaceholder}
                draftKey={`continue:${agent}/${id}`}
                onSubmit={onSubmit}
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function SessionsPage({ subPath }: PluginNavPanelProps) {
  const [source, id] = subPath.split("/");
  const agent = AGENTS.find((candidate) => candidate === source);
  if (agent && agent !== "bb" && id) {
    return <TranscriptView key={`${agent}/${id}`} agent={agent} id={id} />;
  }
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <SessionList projectId={null} pageSize={100} />
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.homepageSection({
    id: "past-sessions",
    title: t.pastSessions,
    component: HomepageSessions,
  });
  app.slots.navPanel({
    id: "sessions",
    title: t.sessions,
    icon: "Clock",
    path: PANEL_PATH,
    component: SessionsPage,
  });
});

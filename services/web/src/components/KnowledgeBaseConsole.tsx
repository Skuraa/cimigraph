import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, Server, X } from '@/lib/lucide-icons';
import {
  createKnowledgeBaseClient,
  isKnowledgeBaseId,
  KnowledgeBaseError,
  refreshRequestId,
  streamIndexJobEvents,
  TERMINAL_JOB_STATUS,
  type IndexJob,
  type IndexSource,
  type PublishedGraph,
} from '@/services/knowledge-base-client';

/**
 * W02: knowledge-base console. Graphs and their index tasks with live progress.
 * Refreshing submits through the unified index-jobs contract using the token
 * the platform provisioned (index scope) — the page never stores credentials
 * beyond this tab and never configures schedules or webhooks.
 */

const POLL_MS = 3000;
const JOB_LIMIT = 50;
type SourceState = IndexSource | 'forbidden';

function latestJob(previous: IndexJob | undefined, next: IndexJob): IndexJob {
  if (!previous) return next;
  if (TERMINAL_JOB_STATUS.includes(previous.status)) return previous;
  if (TERMINAL_JOB_STATUS.includes(next.status)) return next;
  if (previous.attempts !== next.attempts)
    return previous.attempts > next.attempts ? previous : next;
  // An expired attempt requeues without changing its number. The next claim
  // increments it, so queued with the same attempt is newer than running.
  if (previous.status !== next.status) return next.status === 'queued' ? next : previous;
  return next.progress >= previous.progress ? next : previous;
}

export function KnowledgeBaseConsole() {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [kb, setKb] = useState(() => new URLSearchParams(location.search).get('kb') ?? '');
  const [token, setToken] = useState('');
  const [graphs, setGraphs] = useState<PublishedGraph[]>([]);
  const [sources, setSources] = useState<ReadonlyMap<string, SourceState>>(() => new Map());
  const [jobs, setJobs] = useState<IndexJob[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [indexDenied, setIndexDenied] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);
  const controller = useRef(new Set<AbortController>());
  const scopeVersion = useRef(0);
  const mutation = useRef<AbortController | null>(null);
  const pollUpdates = useRef<Set<string> | null>(null);
  const stop = useCallback(() => {
    scopeVersion.current++;
    mutation.current = null;
    pollUpdates.current = null;
    for (const ctrl of controller.current) ctrl.abort();
    controller.current.clear();
  }, []);
  useEffect(() => stop, [stop]);
  const reset = () => {
    stop();
    setGraphs([]);
    setJobs([]);
    setSources(new Map());
    setSelected(null);
    setNotice('');
    setError('');
    setIndexDenied(false);
    setBusy(false);
    setLoadVersion(scopeVersion.current);
  };
  const client = useMemo(
    () => (isKnowledgeBaseId(kb.trim()) ? createKnowledgeBaseClient(kb, token) : null),
    [kb, token],
  );
  const begin = () => {
    if (mutation.current) return null;
    const ctrl = new AbortController();
    mutation.current = ctrl;
    controller.current.add(ctrl);
    setBusy(true);
    setError('');
    return ctrl;
  };
  const end = (ctrl: AbortController) => {
    controller.current.delete(ctrl);
    if (mutation.current === ctrl) {
      mutation.current = null;
      setBusy(false);
    }
  };
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const upsertJob = (job: IndexJob) => {
    pollUpdates.current?.add(job.jobId);
    setJobs((prev) =>
      [
        latestJob(
          prev.find((j) => j.jobId === job.jobId),
          job,
        ),
        ...prev.filter((j) => j.jobId !== job.jobId),
      ].slice(0, JOB_LIMIT),
    );
  };
  const saveSource = (id: string, source?: SourceState) => {
    setSources((previous) => {
      const next = new Map(previous);
      if (source === undefined) next.delete(id);
      else next.set(id, source);
      return next;
    });
  };

  async function loadAll() {
    if (!client) return;
    const ctrl = new AbortController();
    controller.current.add(ctrl);
    const deadline = () => AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]);
    try {
      const [list, taskList] = await Promise.all([
        client
          .listGraphs(undefined, deadline())
          .then((page) => {
            if (!ctrl.signal.aborted) setGraphs(page.items);
            return page;
          })
          .catch((e: unknown) => {
            if (!ctrl.signal.aborted) fail(e);
            return null;
          }),
        client
          .listIndexJobs({ limit: JOB_LIMIT }, deadline())
          .then((page) => {
            if (!ctrl.signal.aborted) setJobs(page.items);
            return page;
          })
          .catch((e: unknown) => {
            if (ctrl.signal.aborted) return null;
            if (e instanceof KnowledgeBaseError && e.status === 403) {
              setIndexDenied(true);
              setNotice(
                t(
                  '任务需要平台签发的 index 令牌。',
                  'Tasks require a platform-issued index token.',
                ),
              );
            } else fail(e);
            return null;
          }),
      ]);
      if (!list || !taskList) return;
      for (const graph of list.items.slice(0, 10)) {
        if (ctrl.signal.aborted) return;
        try {
          const source = await client.getIndexSource(graph.graphId, deadline());
          if (!ctrl.signal.aborted) saveSource(graph.graphId, source);
        } catch (e) {
          if (ctrl.signal.aborted) return;
          if (e instanceof KnowledgeBaseError && e.status === 403)
            saveSource(graph.graphId, 'forbidden');
          else if (!(e instanceof KnowledgeBaseError && e.status === 404)) fail(e);
        }
      }
    } finally {
      end(ctrl);
    }
  }

  async function submit(form: FormData) {
    if (!client) return;
    const ctrl = begin();
    if (!ctrl) return;
    try {
      const graphId = String(form.get('graphId')).trim();
      const job = await client.submitIndexJob(
        {
          graphId,
          requestId: refreshRequestId(graphId),
          gitUrl: String(form.get('gitUrl')).trim(),
          branch: String(form.get('branch')).trim(),
        },
        AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]),
      );
      if (ctrl.signal.aborted) return;
      setSelected(job.jobId);
      upsertJob(job);
    } catch (e) {
      if (!ctrl.signal.aborted) fail(e);
    } finally {
      end(ctrl);
    }
  }

  async function refresh(graphId: string, displayed: IndexSource, full: boolean) {
    if (!client) return;
    const ctrl = begin();
    if (!ctrl) return;
    try {
      const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]);
      let source: IndexSource;
      try {
        source = await client.getIndexSource(graphId, signal);
      } catch (e) {
        if (ctrl.signal.aborted) return;
        if (e instanceof KnowledgeBaseError && e.status === 404) saveSource(graphId);
        if (e instanceof KnowledgeBaseError && e.status === 403) saveSource(graphId, 'forbidden');
        throw e;
      }
      if (
        source.sourceId !== displayed.sourceId ||
        source.gitUrl !== displayed.gitUrl ||
        source.branch !== displayed.branch
      ) {
        saveSource(graphId, source);
        setNotice(
          t(
            '平台已更换来源，请确认后重新提交。',
            'The platform changed the source. Review it before submitting again.',
          ),
        );
        return;
      }
      const job = await client.submitIndexJob(
        {
          graphId,
          requestId: refreshRequestId(graphId),
          gitUrl: source.gitUrl,
          branch: source.branch,
          full,
        },
        signal,
        source.sourceId,
      );
      setNotice(t('已提交任务 ' + job.jobId, 'Submitted task ' + job.jobId));
      setSelected(job.jobId);
      upsertJob(job);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      if (e instanceof KnowledgeBaseError && e.status === 412) {
        saveSource(graphId);
        setError(
          t(
            '平台已更换或解除来源，请重新加载。',
            'The source changed or was disconnected. Reload to continue.',
          ),
        );
      } else fail(e);
    } finally {
      end(ctrl);
    }
  }

  async function act(job: IndexJob, action: 'cancel' | 'retry') {
    if (!client) return;
    const ctrl = begin();
    if (!ctrl) return;
    try {
      const next =
        action === 'cancel'
          ? await client.cancelIndexJob(job.jobId, ctrl.signal)
          : await client.retryIndexJob(job.jobId, ctrl.signal);
      upsertJob(next);
    } catch (e) {
      if (!ctrl.signal.aborted) fail(e);
    } finally {
      end(ctrl);
    }
  }

  // Poll independently of SSE and retry transient failures. Reconcile rows
  // individually so progress on one task cannot starve other tasks' updates.
  const hasActiveJobs = jobs.some((j) => !TERMINAL_JOB_STATUS.includes(j.status));
  useEffect(() => {
    if (!client || !hasActiveJobs) return;
    const ctrl = new AbortController();
    const scope = loadVersion;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const updatedDuringPoll = new Set<string>();
      pollUpdates.current = updatedDuringPoll;
      try {
        const { items } = await client.listIndexJobs(
          { limit: JOB_LIMIT },
          AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]),
        );
        if (ctrl.signal.aborted || scope !== scopeVersion.current) return;
        const currentIds = new Set(items.map((j) => j.jobId));
        setJobs((prev) => {
          const previousById = new Map(prev.map((job) => [job.jobId, job]));
          return [
            ...prev.filter((j) => updatedDuringPoll.has(j.jobId) && !currentIds.has(j.jobId)),
            ...items.map((job) => latestJob(previousById.get(job.jobId), job)),
          ].slice(0, JOB_LIMIT);
        });
      } catch {
        // The periodic read is a fallback, not a replacement for the task error.
      } finally {
        if (pollUpdates.current === updatedDuringPoll) pollUpdates.current = null;
        if (!ctrl.signal.aborted && scope === scopeVersion.current)
          timer = setTimeout(poll, POLL_MS);
      }
    };
    timer = setTimeout(poll, POLL_MS);
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [client, hasActiveJobs, loadVersion]);

  const selectedJob = jobs.find((j) => j.jobId === selected);
  const activeSelection =
    selectedJob && !TERMINAL_JOB_STATUS.includes(selectedJob.status)
      ? selectedJob.jobId
      : undefined;
  useEffect(() => {
    if (!client || !activeSelection) return;
    const ctrl = new AbortController();
    const scope = loadVersion;
    void streamIndexJobEvents(
      kb.trim(),
      activeSelection,
      token,
      (event) => {
        if (
          ctrl.signal.aborted ||
          scope !== scopeVersion.current ||
          event.jobId !== activeSelection
        )
          return;
        pollUpdates.current?.add(event.jobId);
        setJobs((prev) => prev.map((j) => (j.jobId === event.jobId ? latestJob(j, event) : j)));
      },
      { signal: ctrl.signal },
    ).catch(() => {});
    return () => ctrl.abort();
  }, [client, kb, token, activeSelection, loadVersion]);

  const input =
    'min-w-0 rounded-lg border border-border-default bg-void px-3 py-2.5 text-sm text-text-primary focus:border-accent focus:outline-none';
  const button =
    'rounded-lg border border-border-default px-3 py-1.5 text-xs text-text-primary hover:bg-hover disabled:opacity-50';

  return (
    <main className="min-h-screen bg-void px-5 pb-20 text-text-primary">
      <header className="mx-auto flex max-w-5xl items-center justify-between border-b border-border-default py-5">
        <a href="./" className="flex items-center gap-3 font-semibold">
          <span className="rounded-lg bg-violet-600 p-2">
            <Server size={18} />
          </span>
          cimigraph
        </a>
        <span className="text-sm text-text-secondary">
          {t('知识库 / 任务控制台', 'Knowledge base / Task console')}
        </span>
      </header>
      <div className="mx-auto max-w-5xl pt-8">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            reset();
            void loadAll();
          }}
          className="grid gap-4 rounded-xl border border-border-default bg-elevated p-5 sm:grid-cols-[1fr_1fr_auto]"
        >
          <label className="grid gap-2 text-xs text-text-secondary">
            {t('知识库 ID', 'Knowledge base ID')}
            <input
              required
              className={input}
              value={kb}
              onChange={(e) => {
                reset();
                setKb(e.target.value);
              }}
            />
          </label>
          <label className="grid gap-2 text-xs text-text-secondary">
            {t('访问令牌（平台签发）', 'Access token (platform issued)')}
            <input
              type="password"
              autoComplete="off"
              className={input}
              value={token}
              onChange={(e) => {
                reset();
                setToken(e.target.value);
              }}
            />
          </label>
          <button
            className="self-end rounded-lg bg-violet-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-violet-500 disabled:opacity-50"
            disabled={!client}
          >
            <RefreshCw size={14} className="mr-1 inline" />
            {t('加载', 'Load')}
          </button>
        </form>

        <form
          className="mt-4 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(new FormData(event.currentTarget));
          }}
        >
          <label>
            {t('图谱 ID', 'Graph ID')}
            <input name="graphId" required className="mx-2 rounded border px-2" />
          </label>
          <label>
            {t('Git 仓库地址', 'Git repository URL')}
            <input name="gitUrl" type="url" required className="mx-2 rounded border px-2" />
          </label>
          <label>
            {t('分支', 'Branch')}
            <input
              name="branch"
              defaultValue="main"
              required
              className="mx-2 rounded border px-2"
            />
          </label>
          <button className={button} disabled={busy || !client}>
            {t('提交构图', 'Submit indexing')}
          </button>
        </form>

        {error && (
          <p role="alert" className="mt-4 text-amber-300">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="mt-4 text-sm text-text-secondary">
            {notice}
          </p>
        )}

        <nav className="mt-4 flex gap-4">
          <a className="underline" href={`?view=graph&kb=${encodeURIComponent(kb.trim())}`}>
            {t('查看图谱', 'Browse graphs')}
          </a>
          <a className="underline" href={`?view=impact&kb=${encodeURIComponent(kb.trim())}`}>
            {t('方法影响分析', 'Method impact')}
          </a>
        </nav>

        {graphs.length > 0 && (
          <section className="mt-6 grid gap-3 sm:grid-cols-2">
            {graphs.map((g) => {
              const source = indexDenied ? 'forbidden' : sources.get(g.graphId);
              return (
                <div key={g.graphId} className="rounded-xl border border-border-default p-4">
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0">
                      <span className="block font-medium">{g.name}</span>
                      <span className="block text-xs break-all text-text-secondary">
                        {g.graphId} · {g.revision.slice(0, 8)}
                      </span>
                    </span>
                    {source && source !== 'forbidden' && (
                      <span className="flex shrink-0 gap-2">
                        <button
                          type="button"
                          className={button}
                          disabled={busy}
                          onClick={() => void refresh(g.graphId, source, false)}
                        >
                          {t('刷新', 'Refresh')}
                        </button>
                        <button
                          type="button"
                          className={button}
                          disabled={busy}
                          onClick={() => void refresh(g.graphId, source, true)}
                        >
                          {t('全量重建', 'Full rebuild')}
                        </button>
                      </span>
                    )}
                    {source === 'forbidden' && (
                      <span className="shrink-0 text-xs text-text-secondary">
                        {t('只读', 'read-only')}
                      </span>
                    )}
                  </div>
                  {source && source !== 'forbidden' && (
                    <p className="mt-2 truncate text-xs text-text-secondary" title={source.gitUrl}>
                      {source.gitUrl} · {source.branch}
                    </p>
                  )}
                </div>
              );
            })}
          </section>
        )}

        {jobs.length > 0 && (
          <section className="mt-8">
            <h2 className="mb-3 font-medium">{t('索引任务', 'Index tasks')}</h2>
            <div className="overflow-hidden rounded-xl border border-border-default">
              {jobs.slice(0, 30).map((job) => (
                <div
                  key={job.jobId}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelected(job.jobId)}
                  onKeyDown={(e) => e.key === 'Enter' && setSelected(job.jobId)}
                  className={`flex cursor-pointer flex-wrap items-center justify-between gap-3 border-b border-border-default px-4 py-3 text-sm last:border-0 ${
                    selected === job.jobId ? 'bg-hover' : 'hover:bg-hover'
                  }`}
                >
                  <span className="min-w-0">
                    <span className="block font-mono text-xs break-all">{job.jobId}</span>
                    <span className="block text-xs text-text-secondary">
                      {job.graphId} · {job.requestId} · {job.createdAt}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-3 text-xs">
                    <span
                      className={
                        job.status === 'failed' ||
                        job.status === 'cancelled' ||
                        job.status === 'superseded'
                          ? 'text-amber-300'
                          : TERMINAL_JOB_STATUS.includes(job.status)
                            ? 'text-text-secondary'
                            : 'text-violet-300'
                      }
                    >
                      {job.status} · {job.progress}%
                      {job.stage && job.stage !== job.status ? ` · ${job.stage}` : ''}
                      {job.waitReason ? ` · ${t('检索等待', 'search wait')}: ${job.waitReason}` : ''}
                      {job.search?.status === 'succeeded' && !job.search.ready
                        ? ` · ${t('检索已过期', 'search stale')}`
                        : ''}
                      {job.strategy ? ` · ${job.strategy}` : ''}
                      {job.revision ? ` · ${job.revision}` : ''}
                    </span>
                    {!TERMINAL_JOB_STATUS.includes(job.status) && (
                      <button
                        type="button"
                        className={button}
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          void act(job, 'cancel');
                        }}
                      >
                        <X size={12} className="mr-1 inline" />
                        {t('取消', 'Cancel')}
                      </button>
                    )}
                    {(job.status === 'failed' || job.status === 'cancelled') && (
                      <button
                        type="button"
                        className={button}
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          void act(job, 'retry');
                        }}
                      >
                        {t('重试', 'Retry')}
                      </button>
                    )}
                  </span>
                </div>
              ))}
            </div>
            <p className="mt-3 text-xs text-text-secondary">
              {t(
                '刷新请求经统一 index-jobs 提交；此页不保存任何凭据，也不配置回调或定时策略。',
                'Refreshes submit through the unified index-jobs contract; this page stores no credentials and configures no schedules or webhooks.',
              )}
            </p>
          </section>
        )}
      </div>
    </main>
  );
}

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

export function KnowledgeBaseConsole() {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [kb, setKb] = useState(() => new URLSearchParams(location.search).get('kb') ?? '');
  const [token, setToken] = useState('');
  const [graphs, setGraphs] = useState<PublishedGraph[]>([]);
  const [sources, setSources] = useState<Record<string, IndexSource | 'forbidden'>>({});
  const [jobs, setJobs] = useState<IndexJob[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [indexDenied, setIndexDenied] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);
  const controller = useRef(new Set<AbortController>());
  const scopeVersion = useRef(0);
  const jobVersion = useRef(0);
  const stop = useCallback(() => {
    scopeVersion.current++;
    for (const ctrl of controller.current) ctrl.abort();
    controller.current.clear();
  }, []);
  useEffect(() => stop, [stop]);
  const reset = () => {
    stop();
    setGraphs([]);
    setJobs([]);
    setSources({});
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
  const begin = useCallback(() => {
    const ctrl = new AbortController();
    controller.current.add(ctrl);
    setBusy(true);
    setError('');
    return ctrl;
  }, []);
  const end = (ctrl: AbortController) => {
    controller.current.delete(ctrl);
    if (!ctrl.signal.aborted && !controller.current.size) setBusy(false);
  };
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const upsertJob = (job: IndexJob) => {
    jobVersion.current++;
    setJobs((prev) => [job, ...prev.filter((j) => j.jobId !== job.jobId)]);
  };

  async function loadAll() {
    if (!client) return;
    const ctrl = begin();
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(15000)]);
    try {
      const list = await client.listGraphs(undefined, signal);
      setGraphs(list.items);
      try {
        const taskList = await client.listIndexJobs({ limit: 50 }, signal);
        setJobs(taskList.items);
      } catch (e) {
        if (e instanceof KnowledgeBaseError && e.status === 403) {
          setIndexDenied(true);
          setNotice(
            t('任务需要平台签发的 index 令牌。', 'Tasks require a platform-issued index token.'),
          );
          return;
        }
        throw e;
      }
      for (const graph of list.items.slice(0, 10)) {
        try {
          const source = await client.getIndexSource(graph.graphId, signal);
          setSources((prev) => ({ ...prev, [graph.graphId]: source }));
        } catch (e) {
          if (e instanceof KnowledgeBaseError && e.status === 403)
            setSources((prev) => ({ ...prev, [graph.graphId]: 'forbidden' }));
          else if (!(e instanceof KnowledgeBaseError && e.status === 404)) throw e;
        }
      }
    } catch (e) {
      if (!ctrl.signal.aborted) fail(e);
    } finally {
      end(ctrl);
    }
  }

  async function refresh(graphId: string, source: IndexSource, full: boolean) {
    if (!client) return;
    const ctrl = begin();
    try {
      const job = await client.submitIndexJob(
        {
          graphId,
          requestId: refreshRequestId(graphId),
          gitUrl: source.gitUrl,
          branch: source.branch,
          full,
        },
        AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]),
      );
      setNotice(t('已提交任务 ' + job.jobId, 'Submitted task ' + job.jobId));
      setSelected(job.jobId);
      upsertJob(job);
    } catch (e) {
      if (!ctrl.signal.aborted) fail(e);
    } finally {
      end(ctrl);
    }
  }

  async function act(job: IndexJob, action: 'cancel' | 'retry') {
    if (!client) return;
    const ctrl = begin();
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

  // Poll independently of SSE and retry transient failures. A snapshot that
  // started before a newer mutation or stream event cannot overwrite it.
  const hasActiveJobs = jobs.some((j) => !TERMINAL_JOB_STATUS.includes(j.status));
  useEffect(() => {
    if (!client || !hasActiveJobs) return;
    const ctrl = new AbortController();
    const scope = loadVersion;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const startedAt = jobVersion.current;
      try {
        const { items } = await client.listIndexJobs(
          { limit: 50 },
          AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]),
        );
        if (scope === scopeVersion.current && startedAt === jobVersion.current) setJobs(items);
      } catch {
        // The periodic read is a fallback, not a replacement for the task error.
      } finally {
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
        jobVersion.current++;
        setJobs((prev) =>
          prev.map((j) =>
            j.jobId === event.jobId && !TERMINAL_JOB_STATUS.includes(j.status) ? event : j,
          ),
        );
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

        {graphs.length > 0 && (
          <section className="mt-6 grid gap-3 sm:grid-cols-2">
            {graphs.map((g) => {
              const source = indexDenied ? 'forbidden' : sources[g.graphId];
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
                        job.status === 'failed' || job.status === 'cancelled'
                          ? 'text-amber-300'
                          : TERMINAL_JOB_STATUS.includes(job.status)
                            ? 'text-text-secondary'
                            : 'text-violet-300'
                      }
                    >
                      {job.status} · {job.progress}%
                      {job.stage && job.stage !== job.status ? ` · ${job.stage}` : ''}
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

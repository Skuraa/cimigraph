import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Layers, Network, Search } from '@/lib/lucide-icons';

interface SymbolItem {
  graphId: string;
  id: string;
  name: string;
  filePath: string;
  kind: string;
  startLine?: number;
  className?: string;
  revision: string;
  contract?: string;
  relationType?: string;
  via?: { graphId: string; id: string };
}
type Page = { snapshot: string; hasMore: boolean };
type Results = Page & { items: SymbolItem[] };
type Analysis = Page & {
  target: SymbolItem;
  impactedCount: number;
  directCount: number;
  indirectCount: number;
  fileCount: number;
  partial: boolean;
  truncated?: boolean;
  report?: { id: string; cursors: number[]; next: number | null };
  staleLinks: boolean;
  byDepth: Record<string, SymbolItem[]>;
};
type View =
  | { type: 'search'; value: Results; offset: number }
  | { type: 'analysis'; value: Analysis; offset: number };

const input =
  'min-w-0 rounded-lg border border-border-default bg-void px-3 py-2.5 text-sm text-text-primary focus:border-accent focus:outline-none';
const button =
  'rounded-lg border border-border-default px-4 py-2 text-sm text-text-primary hover:bg-hover disabled:opacity-50';
const limit = 20;

export function KnowledgeImpact() {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [kb, setKb] = useState(() => new URLSearchParams(location.search).get('kb') ?? '');
  const [token, setToken] = useState('');
  const [term, setTerm] = useState('');
  const [depth, setDepth] = useState(3);
  const [tests, setTests] = useState(true);
  const [cross, setCross] = useState(true);
  const [progress, setProgress] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [view, setView] = useState<View>();
  const [search, setSearch] = useState<View>();
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => pending.current?.abort(), []);
  function reset() {
    pending.current?.abort();
    setProgress(undefined);
    setSearch(undefined);
    setView(undefined);
    setError('');
    setBusy(false);
  }
  async function load(target?: SymbolItem, offset = 0, snapshot?: string) {
    pending.current?.abort();
    const ctrl = new AbortController();
    pending.current = ctrl;
    setBusy(true);
    setError('');
    try {
      const endpoint = target ? 'impact' : 'symbols/search';
      const args = target
        ? {
            graphId: target.graphId,
            targetUid: target.id,
            revision: target.revision,
            maxDepth: depth,
            crossRepository: cross,
            direction: 'upstream',
          }
        : { query: term.trim() };
      const r = await fetch(
        '/api/v1/knowledge-bases/' + encodeURIComponent(kb.trim()) + '/' + endpoint,
        {
          method: 'POST',
          signal: ctrl.signal,
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            ...(token.trim() ? { Authorization: 'Bearer ' + token.trim() } : {}),
          },
          body: JSON.stringify({ ...args, includeTests: tests, limit, offset, snapshot }),
        },
      );
      if (r.status === 409)
        throw new Error(
          t(
            '图谱已更新或尚未建好查询索引，请重新搜索。',
            'The index changed or is unavailable. Search again.',
          ),
        );
      if (r.status === 401 || r.status === 403)
        throw new Error(
          t(
            '请检查访问令牌及知识库权限。',
            'Check the access token and knowledge base permissions.',
          ),
        );
      if (!r.ok || !r.headers.get('content-type')?.includes('application/json'))
        throw new Error(
          t('无法查询，请检查企业 API 的同源路由。', 'Check the same-origin enterprise API route.'),
        );
      const value = await r.json();
      if (ctrl.signal.aborted) return;
      if (target) setView({ type: 'analysis', value, offset });
      else {
        const page: View = { type: 'search', value, offset };
        setView(page);
        setSearch(page);
      }
    } catch (e) {
      if (!ctrl.signal.aborted) {
        setView(undefined);
        setSearch(undefined);
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  }
  async function fullReport(analysis: Analysis, cursors = [0]) {
    pending.current?.abort();
    const ctrl = new AbortController();
    pending.current = ctrl;
    setBusy(true);
    setError('');
    const base = '/api/v1/knowledge-bases/' + encodeURIComponent(kb.trim()) + '/impact-jobs';
    const headers = {
      'Content-Type': 'application/json',
      ...(token.trim() ? { Authorization: 'Bearer ' + token.trim() } : {}),
    };
    const request = async (url: string, body?: object) => {
      const response = await fetch(url, {
        headers,
        redirect: 'error',
        signal: ctrl.signal,
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
      });
      if (response.status === 409 || response.status === 404)
        throw new Error(
          t(
            '快照已变化或报告已过期，请重新搜索。',
            'Snapshot changed or report expired. Search again.',
          ),
        );
      if (!response.ok)
        throw new Error(t('分析请求失败，请稍后重试。', 'Analysis request failed. Try again.'));
      return response.json();
    };
    try {
      let id = analysis.report?.id;
      if (!id) {
        const job = await request(base, {
          graphId: analysis.target.graphId,
          targetUid: analysis.target.id,
          revision: analysis.target.revision,
          snapshot: analysis.snapshot,
          direction: 'upstream',
          includeTests: tests,
          crossRepository: cross,
          maxDepth: depth,
        });
        id = job.jobId;
        if (!id) throw new Error(t('请重新选择方法。', 'Select a symbol again.'));
        const cancelUrl = base + '/' + encodeURIComponent(id);
        ctrl.signal.addEventListener(
          'abort',
          () => {
            void fetch(cancelUrl, {
              method: 'DELETE',
              headers,
              redirect: 'error',
            }).catch(() => {});
          },
          { once: true },
        );
        setProgress(0);
      }
      while (!ctrl.signal.aborted) {
        const page = await request(
          base + '/' + encodeURIComponent(id) + '?limit=' + limit + '&cursor=' + cursors.at(-1),
        );
        if (ctrl.signal.aborted) return;
        if (page.status === 'succeeded') {
          const byDepth: Record<string, SymbolItem[]> = {};
          for (const n of page.items) (byDepth[n.depth] ??= []).push(n);
          setView({
            type: 'analysis',
            offset: (cursors.length - 1) * limit,
            value: {
              ...page,
              byDepth,
              hasMore: page.nextCursor !== null,
              report: { id, cursors, next: page.nextCursor },
            },
          });
          return;
        }
        if (page.status !== 'running' && page.status !== 'queued')
          throw new Error(
            page.reason === 'snapshot_changed'
              ? t('图谱已更新，请重新搜索。', 'Graph changed. Search again.')
              : t('分析未完成，请重新尝试。', 'Analysis incomplete. Try again.'),
          );
        setProgress(page.impactedCount);
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (pending.current === ctrl) {
        pending.current = undefined;
        setBusy(false);
        setProgress(undefined);
      }
    }
  }
  function changePage(direction: number) {
    if (!view) return;
    if (view.type === 'analysis' && view.value.report) {
      const { cursors, next } = view.value.report;
      if (direction < 0) return fullReport(view.value, cursors.slice(0,-1));
      if (next!==null) return fullReport(view.value, [...cursors,next]);
      return;
    }
    return load(target, view.offset + direction * limit, view.value.snapshot);
  }
  function item(n: SymbolItem) {
    return (
      <button
        type="button"
        key={n.graphId + ':' + n.id}
        disabled={busy}
        onClick={() => load(n)}
        className="group flex w-full items-center justify-between gap-4 border-b border-border-default px-5 py-4 text-left last:border-0 hover:bg-hover"
      >
        <span className="min-w-0">
          <span className="block font-mono text-sm font-medium break-all text-text-primary">
            {n.className ? n.className + '.' : ''}
            {n.name}
          </span>
          <span className="mt-1 block text-xs break-all text-text-secondary">
            {n.graphId} · {n.filePath || n.id}
            {n.startLine != null ? ' · L' + n.startLine : ''}
          </span>
          {n.via && (
            <span className="mt-1 block font-mono text-xs break-all text-text-secondary">
              {n.contract || n.relationType} → {n.via.graphId} / {n.via.id}
            </span>
          )}
        </span>
        <span className="flex shrink-0 items-center gap-3 text-xs text-violet-300">
          {n.kind}
          <ArrowRight size={15} />
        </span>
      </button>
    );
  }
  const result = view?.type === 'analysis' ? view.value : undefined;
  const target = result?.target;
  const canSearch = !!term.trim() && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(kb.trim());
  return (
    <main className="min-h-screen bg-void px-5 pb-20 text-text-primary">
      <header className="mx-auto flex max-w-5xl items-center justify-between border-b border-border-default py-5">
        <a href="./" className="flex items-center gap-3 font-semibold">
          <span className="rounded-lg bg-violet-600 p-2">
            <Network size={18} />
          </span>
          cimigraph
        </a>
        <span className="text-sm text-text-secondary">
          {t('知识库 / 影响分析', 'Knowledge base / Impact')}
        </span>
      </header>
      <div className="mx-auto max-w-5xl pt-10">
        <h1 className="text-2xl font-semibold">
          {t('修改这个方法会影响哪些代码？', 'What depends on this method?')}
        </h1>
        <p className="mt-2 text-sm text-text-secondary">
          {t(
            '搜索符号并选中具体实现，按调用层级查看潜在影响。跨仓只追踪已登记的契约。',
            'Select a symbol to review potential dependents. Cross-repository results follow registered contracts only.',
          )}
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canSearch) void load();
          }}
          className="my-7 grid gap-4 rounded-xl border border-border-default bg-elevated p-5"
        >
          <div className="grid gap-3 sm:grid-cols-2">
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
              {t('访问令牌（网关代鉴权时留空）', 'Access token (optional with gateway)')}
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
          </div>
          <div className="flex gap-2">
            <input
              className={input + ' flex-1'}
              required
              placeholder="calculateDiscount"
              aria-label={t('方法名', 'Symbol name')}
              value={term}
              onChange={(e) => {
                reset();
                setTerm(e.target.value);
              }}
            />
            <button
              className="flex items-center gap-2 rounded-lg bg-violet-600 px-5 text-sm font-medium text-white hover:bg-violet-500 disabled:opacity-50"
              disabled={!canSearch || busy}
            >
              <Search size={16} />
              {t('搜索', 'Search')}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-5 text-sm text-text-secondary">
            <label>
              {t('最大层数', 'Depth')}{' '}
              <select
                className="rounded border border-border-default bg-void px-2 py-1"
                value={depth}
                onChange={(e) => {
                  reset();
                  setDepth(Number(e.target.value));
                }}
              >
                {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={tests}
                onChange={(e) => {
                  reset();
                  setTests(e.target.checked);
                }}
              />{' '}
              {t('包含测试', 'Include tests')}
            </label>
            <label>
              <input
                type="checkbox"
                checked={cross}
                onChange={(e) => {
                  reset();
                  setCross(e.target.checked);
                }}
              />{' '}
              {t('跨仓库', 'Cross repositories')}
            </label>
          </div>
        </form>
        {busy && <p role="status">{t('正在查询…', 'Querying…')}</p>}
        {error && (
          <p role="alert" className="text-amber-300">
            {error}
          </p>
        )}
        {view?.type === 'search' && (
          <section>
            <h2 className="mb-3 font-medium">
              {view.value.items.length
                ? t('选择具体实现', 'Select the exact symbol')
                : t('未找到匹配符号', 'No matching symbols')}
            </h2>
            <div className="overflow-hidden rounded-xl border border-border-default">
              {view.value.items.map(item)}
            </div>
          </section>
        )}
        {target && result && (
          <section>
            <button
              className="mb-4 text-sm text-violet-300"
              type="button"
              disabled={busy}
              onClick={() => setView(search)}
            >
              ← {t('返回搜索结果', 'Back to results')}
            </button>
            <h2 className="font-mono text-lg break-all">
              {target.className ? target.className + '.' : ''}
              {target.name}
            </h2>
            <p className="mt-1 text-xs break-all text-text-secondary">
              {target.graphId} · {target.filePath} · {target.revision.slice(0, 8)}
            </p>
            <div className="my-5 flex flex-wrap gap-7 border-y border-border-default py-4">
              {[
                [t('直接影响', 'Direct'), result.directCount],
                [t('间接影响', 'Indirect'), result.indirectCount],
                [t('涉及文件', 'Files'), result.fileCount],
              ].map(([label, count]) => (
                <span key={label} className="text-sm text-text-secondary">
                  {label} <strong className="ml-2 text-xl text-text-primary">{count}</strong>
                </span>
              ))}
            </div>
            {result.partial && (
              <p className="mb-4 text-amber-300" role="alert">
                {result.staleLinks
                  ? t(
                      '部分契约版本已过期，需要重新同步。',
                      'Some contracts require synchronization.',
                    )
                  : t(
                      '已达到查询上限，结果不完整。',
                      'Traversal limit reached. Results are partial.',
                    )}
              </p>
            )}
            {result.truncated && (
              <div className="mb-5 flex flex-wrap items-center gap-3">
                {progress === undefined ? (
                  <button className={button} disabled={busy} onClick={() => fullReport(result)}>
                    {t('分析全部调用方', 'Analyze all callers')}
                  </button>
                ) : (
                  <>
                    <span role="status">
                      {t(
                        '已找到 ' + progress + ' 个依赖，正在继续分析…',
                        'Found ' + progress + ' dependents. Analyzing…',
                      )}
                    </span>
                    <button className={button} onClick={() => pending.current?.abort()}>
                      {t('取消分析', 'Cancel analysis')}
                    </button>
                  </>
                )}
              </div>
            )}
            {result.report && (
              <p className="mb-4 text-sm text-text-secondary">
                {t(
                  '异步分析报告 · 第 ' + result.report.cursors.length + ' 页',
                  'Analysis report · page ' + result.report.cursors.length,
                )}
              </p>
            )}
            {!result.impactedCount && (
              <p>
                {t(
                  '当前范围内没有找到依赖，请核实动态调用。',
                  'No dependencies found in scope. Verify dynamic calls separately.',
                )}
              </p>
            )}
            {Object.entries(result.byDepth).map(
              ([n, items]) =>
                items.length > 0 && (
                  <div
                    key={n}
                    className="mb-5 overflow-hidden rounded-xl border border-border-default"
                  >
                    <h3 className="flex items-center gap-2 bg-elevated px-5 py-3 text-sm">
                      <Layers size={15} />
                      {t('第 ' + n + ' 层', 'Depth ' + n)}
                    </h3>
                    {items.map(item)}
                  </div>
                ),
            )}
          </section>
        )}
        {view && (view.offset > 0 || view.value.hasMore) && (
          <div className="mt-5 flex justify-end gap-3">
            <button
              className={button}
              disabled={busy || !view.offset}
              onClick={() => changePage(-1)}
            >
              {t('上一页', 'Previous')}
            </button>
            <button
              className={button}
              disabled={busy || !view.value.hasMore}
              onClick={() => changePage(1)}
            >
              {t('下一页', 'Next')}
            </button>
          </div>
        )}
      </div>
    </main>
  );
}

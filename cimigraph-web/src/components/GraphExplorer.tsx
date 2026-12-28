import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, ChevronRight, Layers, Loader2, Network, Search, X } from '@/lib/lucide-icons';
import { pageRequest, toItem, type Item, type Selection } from '../lib/graph-explorer';
import { runQuery } from '../services/backend-client';

type Screen =
  | { type: 'communities' }
  | { type: 'members'; item: Item }
  | { type: 'search'; text: string }
  | { type: 'calls'; item: Item };

interface View {
  screen: Screen;
  page: number;
}

const home: View = { screen: { type: 'communities' }, page: 0 };
const control =
  'inline-flex shrink-0 items-center gap-1 rounded-md border border-border-default px-2.5 py-1.5 text-xs text-text-primary transition-colors hover:bg-hover disabled:opacity-40';
const card =
  'group min-w-0 rounded-lg border border-border-default bg-elevated px-3 py-2.5 text-left transition-colors hover:border-violet-400/60 hover:bg-hover focus-visible:outline-violet-400';

function usePage(repo: string, selection: Selection, page: number) {
  const { cypher, params, size } = useMemo(() => pageRequest(selection, page), [selection, page]);
  const key = JSON.stringify({ repo, cypher, params });
  const [result, setResult] = useState<{
    key: string;
    items: Item[];
    more: boolean;
    error?: boolean;
  }>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResult(undefined);
    void runQuery(cypher, repo, { params, signal })
      .then((rows) => {
        if (signal.aborted) return;
        setResult({ key, items: rows.slice(0, size).map(toItem), more: rows.length > size });
      })
      .catch(() => {
        if (!signal.aborted) setResult({ key, items: [], more: false, error: true });
      });
    return () => controller.abort();
  }, [key, attempt, repo, cypher, params, size]);
  return { result: result?.key === key ? result : undefined, retry: () => retry((n) => n + 1) };
}

function Status({ state }: { state: ReturnType<typeof usePage> }) {
  const { t } = useTranslation('graph');
  if (!state.result)
    return (
      <div
        role="status"
        className="flex items-center justify-center gap-2 py-5 text-xs text-text-secondary"
      >
        <Loader2 size={14} className="animate-spin" />
        {t('canvas.explorer.loading')}
      </div>
    );
  if (state.result.error)
    return (
      <div role="alert" className="space-y-3 py-5 text-center text-xs text-rose-300">
        <p>{t('canvas.explorer.error')}</p>
        <button className={control} onClick={state.retry}>
          {t('canvas.explorer.retry')}
        </button>
      </div>
    );
  if (!state.result.items.length)
    return (
      <p className="py-5 text-center text-xs text-text-secondary">{t('canvas.explorer.empty')}</p>
    );
  return null;
}

function Pager({ page, more, go }: { page: number; more?: boolean; go: (n: number) => void }) {
  const { t } = useTranslation('graph');
  if (!page && !more) return null;
  return (
    <div className="flex items-center justify-center gap-2 pt-3 text-xs">
      <button
        className={control}
        aria-label={t('canvas.explorer.previous')}
        disabled={!page}
        onClick={() => go(page - 1)}
      >
        <ChevronRight size={14} className="rotate-180" />
      </button>
      <span className="text-text-secondary tabular-nums">{page + 1}</span>
      <button
        className={control}
        aria-label={t('canvas.explorer.next')}
        disabled={!more}
        onClick={() => go(page + 1)}
      >
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

function location(item: Item) {
  return (item.path ?? item.id) + (item.line == null ? '' : ':' + item.line);
}

function SymbolLabel({ item }: { item: Item }) {
  return (
    <>
      <span className="block truncate font-mono text-[13px] font-medium text-text-primary">
        {item.name}
      </span>
      <span className="mt-1 block truncate text-[11px] text-text-secondary">
        {location(item).split('/').pop()}
      </span>
    </>
  );
}

type Open = (item: Item) => void;

// Every node is a real button. The connectors use fixed geometry, so even a
// symbol with thousands of callers needs no force simulation or per-frame work.
function Neighbors({
  repo,
  id,
  side,
  open,
}: {
  repo: string;
  id: string;
  side: 'callers' | 'callees';
  open: Open;
}) {
  const { t } = useTranslation('graph');
  const [page, go] = useState(0);
  const selection = useMemo(() => ({ type: side, id }), [side, id]);
  const state = usePage(repo, selection, page);
  const incoming = side === 'callers';
  const rows = state.result?.items ?? [];
  const color = incoming ? 'text-cyan-400' : 'text-emerald-400';
  return (
    <section aria-label={t('canvas.explorer.' + side)} className="flex min-w-0 flex-col">
      <h4 className={'pb-3 text-center text-xs font-medium ' + color}>
        {t('canvas.explorer.' + side)}
      </h4>
      <div className="flex flex-1 items-center">
        <div className="relative grid w-full gap-2">
          <Status state={state} />
          {rows.map((item) => (
            <button
              key={item.id}
              className={card}
              title={location(item)}
              onClick={() => open(item)}
            >
              <SymbolLabel item={item} />
            </button>
          ))}
          {rows.length > 0 && (
            <>
              <ArrowRight
                size={14}
                className={
                  'pointer-events-none absolute top-1/2 -translate-y-1/2 ' +
                  (incoming ? '-right-9 ' : '-left-9 ') +
                  color
                }
              />
              <svg
                aria-hidden="true"
                preserveAspectRatio="none"
                viewBox="0 0 100 100"
                className={
                  'pointer-events-none absolute top-0 h-full w-9 opacity-70 ' +
                  (incoming ? 'left-full ' : 'right-full -scale-x-100 ') +
                  color
                }
              >
                {rows.map((item, i) => {
                  const y = ((i + 0.5) * 100) / rows.length;
                  return (
                    <path
                      key={item.id}
                      fill="none"
                      stroke="currentColor"
                      vectorEffect="non-scaling-stroke"
                      d={`M0 ${y} C55 ${y} 45 50 100 50`}
                    />
                  );
                })}
              </svg>
            </>
          )}
        </div>
      </div>
      <div className="h-12">
        <Pager page={page} more={state.result?.more} go={go} />
      </div>
    </section>
  );
}

function CallGraph({ repo, item, open }: { repo: string; item: Item; open: Open }) {
  const { t } = useTranslation('graph');
  return (
    <>
      <div className="mb-6 flex items-center gap-2 text-xs text-text-secondary">
        <span className="rounded bg-violet-400/10 px-2 py-1 font-mono text-violet-300">
          {item.kind}
        </span>
        <span className="font-mono break-all">{location(item)}</span>
      </div>
      <div className="overflow-x-auto">
        <div className="grid min-h-80 min-w-[510px] grid-cols-[1fr_1fr_1fr] gap-9">
          <Neighbors repo={repo} id={item.id} side="callers" open={open} />
          <div className="flex min-w-0 flex-col justify-center pb-5">
            <div className="relative rounded-xl border border-violet-400/70 bg-violet-500/15 p-3 text-center shadow-lg shadow-violet-950/30">
              <Network className="mx-auto mb-2 text-violet-300" size={18} />
              <span className="block font-mono text-sm font-semibold break-all">{item.name}</span>
            </div>
          </div>
          <Neighbors repo={repo} id={item.id} side="callees" open={open} />
        </div>
      </div>
      <p className="mt-3 text-center text-xs text-text-secondary">{t('canvas.explorer.hint')}</p>
    </>
  );
}

function Directory({
  repo,
  view,
  go,
  visit,
}: {
  repo: string;
  view: View;
  go: (n: number) => void;
  visit: (s: Screen) => void;
}) {
  const { t } = useTranslation('graph');
  const { screen, page } = view;
  const selection = useMemo<Selection>(
    () =>
      screen.type === 'members'
        ? { type: 'members', id: screen.item.id }
        : screen.type === 'search'
          ? screen
          : { type: 'communities' },
    [screen],
  );
  const state = usePage(repo, selection, page);
  const groups = screen.type === 'communities';
  return (
    <>
      <h4 className="mb-3 text-sm font-medium break-all text-text-secondary">
        {screen.type === 'members'
          ? screen.item.name
          : screen.type === 'search'
            ? t('canvas.explorer.matches', { text: screen.text })
            : t('canvas.explorer.groups')}
      </h4>
      <Status state={state} />
      <div
        className="grid gap-2"
        style={{ gridTemplateColumns: 'repeat(auto-fill,minmax(min(100%, 205px),1fr))' }}
      >
        {state.result?.items.map((item) => (
          <button
            className={card}
            key={item.id}
            title={groups ? item.id : location(item)}
            onClick={() => visit({ type: groups ? 'members' : 'calls', item })}
          >
            {groups ? (
              <>
                <div className="flex items-center gap-2 text-sm">
                  <Layers size={15} className="shrink-0 text-violet-300" />
                  <span className="truncate">{item.name}</span>
                  <ChevronRight className="ml-auto shrink-0 text-text-muted" size={15} />
                </div>
                <div className="mt-2 flex items-center justify-between text-xs text-text-secondary">
                  <span>{t('canvas.explorer.symbols', { count: item.size ?? 0 })}</span>
                  <span className="font-mono text-[10px]">{item.id.slice(-6)}</span>
                </div>
              </>
            ) : (
              <SymbolLabel item={item} />
            )}
          </button>
        ))}
      </div>
      <Pager page={page} more={state.result?.more} go={go} />
    </>
  );
}

export function GraphExplorer({ repo, close }: { repo: string; close: () => void }) {
  const { t } = useTranslation('graph');
  const [history, setHistory] = useState<View[]>([home]);
  const [text, setText] = useState('');
  const view = history[history.length - 1];
  const visit = (screen: Screen) => setHistory((prev) => [...prev.slice(-24), { screen, page: 0 }]);
  const go = (page: number) => setHistory((prev) => [...prev.slice(0, -1), { ...view, page }]);
  return (
    <section
      aria-label={t('canvas.explorer.title')}
      className="absolute inset-0 z-30 overflow-auto bg-deep p-4 text-text-primary"
    >
      <div className="mx-auto max-w-5xl">
        <div className="mb-5 flex items-center gap-2 border-b border-border-default pb-3">
          <Network className="text-violet-400" size={18} />
          <h3 className="text-sm font-medium">{t('canvas.explorer.title')}</h3>
          <button
            className={'ml-auto ' + control}
            aria-label={t('canvas.explorer.close')}
            onClick={close}
          >
            <X size={15} />
          </button>
        </div>
        <div className="mb-6 flex flex-wrap gap-2">
          {history.length > 1 && (
            <button
              className={control}
              aria-label={t('canvas.explorer.back')}
              onClick={() => setHistory((prev) => prev.slice(0, -1))}
            >
              <ChevronRight size={15} className="rotate-180" />
            </button>
          )}
          <button
            className={control}
            onClick={() => {
              setHistory([home]);
              setText('');
            }}
          >
            <Layers size={14} />
            {t('canvas.explorer.groups')}
          </button>
          <form
            className="flex min-w-40 flex-1 gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim()) visit({ type: 'search', text: text.trim() });
            }}
          >
            <input
              type="search"
              aria-label={t('canvas.explorer.placeholder')}
              placeholder={t('canvas.explorer.placeholder')}
              maxLength={160}
              className="min-w-0 flex-1 rounded-md border border-border-default bg-surface px-3 py-1.5 text-xs outline-none focus:border-violet-400"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <button
              aria-label={t('canvas.explorer.search')}
              className={control}
              disabled={!text.trim()}
            >
              <Search size={14} />
            </button>
          </form>
        </div>
        {view.screen.type === 'calls' ? (
          <CallGraph
            repo={repo}
            key={view.screen.item.id}
            item={view.screen.item}
            open={(item) => visit({ type: 'calls', item })}
          />
        ) : (
          <Directory repo={repo} view={view} visit={visit} go={go} />
        )}
      </div>
    </section>
  );
}

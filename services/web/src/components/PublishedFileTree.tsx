import { useEffect, useState } from 'react';
import { ChevronRight, FileCode, Folder, FolderOpen, Search, X } from '@/lib/lucide-icons';
import type { KnowledgeBaseClient, PublishedGraph } from '@/services/knowledge-base-client';

type TreeContext = {
  client: KnowledgeBaseClient;
  graph: PublishedGraph;
  zh: boolean;
  selected: string;
  select: (path: string) => void;
};

function Directory({
  context,
  path,
  search = '',
  depth = 0,
}: {
  context: TreeContext;
  path: string;
  search?: string;
  depth?: number;
}) {
  const { client, graph, zh, selected, select } = context;
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<Awaited<ReturnType<KnowledgeBaseClient['tree']>>>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    setResult(undefined);
    setFailed(false);
    client
      .tree(graph, { path, search, offset }, ctrl.signal)
      .then((page) => {
        if (!ctrl.signal.aborted && page.revision === graph.revision) setResult(page);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setFailed(true);
      });
    return () => ctrl.abort();
  }, [client, graph, path, search, offset, attempt]);

  const textClass = 'px-3 py-2 text-xs text-text-secondary';
  if (failed)
    return (
      <button
        type="button"
        className={textClass + ' hover:text-text-primary'}
        onClick={() => setAttempt(attempt + 1)}
      >
        {zh ? '读取失败，重试' : 'Could not load. Retry'}
      </button>
    );
  if (!result)
    return (
      <p className={textClass} aria-live="polite">
        {zh ? '正在读取目录…' : 'Loading files…'}
      </p>
    );

  return (
    <>
      {depth === 0 && !result.complete && (
        <p className="px-3 pb-2 text-[11px] text-text-secondary">
          {zh ? '仅显示已索引的文件' : 'Indexed files only'}
        </p>
      )}
      {result.items.length === 0 && (
        <p className={textClass}>{zh ? '没有匹配的文件' : 'No matching files'}</p>
      )}
      <ul className="space-y-0.5">
        {result.items.map((entry) => {
          const directory = entry.type === 'directory';
          const open = expanded.has(entry.path);
          const label = search
            ? entry.path.split('/').at(-1)
            : entry.path.slice(path ? path.length + 1 : 0);
          const Icon = directory ? (open ? FolderOpen : Folder) : FileCode;
          return (
            <li key={entry.path}>
              <button
                type="button"
                aria-expanded={directory ? open : undefined}
                aria-pressed={!directory ? selected === entry.path : undefined}
                title={entry.path}
                style={{ paddingInlineStart: 8 + Math.min(depth, 10) * 13 }}
                className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md pr-2 text-left text-[13px] text-text-primary hover:bg-hover focus-visible:outline focus-visible:outline-violet-400 aria-pressed:bg-violet-500/15 aria-pressed:text-violet-200"
                onClick={() => {
                  if (!directory) {
                    select(entry.path);
                    return;
                  }
                  setExpanded((previous) => {
                    const next = new Set(previous);
                    if (next.has(entry.path)) next.delete(entry.path);
                    else next.add(entry.path);
                    return next;
                  });
                }}
              >
                {directory ? (
                  <ChevronRight
                    size={12}
                    className={`shrink-0 text-text-secondary transition-transform ${open ? 'rotate-90' : ''}`}
                  />
                ) : (
                  <span className="w-3 shrink-0" />
                )}
                <Icon
                  size={15}
                  className={directory ? 'shrink-0 text-violet-300' : 'shrink-0 text-sky-300/75'}
                />
                <span className="min-w-0">
                  <span className="block truncate">{label}</span>
                  {search && (
                    <span className="block truncate text-[10px] text-text-secondary">
                      {entry.path}
                    </span>
                  )}
                </span>
              </button>
              {directory && open && (
                <Directory context={context} path={entry.path} depth={depth + 1} />
              )}
            </li>
          );
        })}
      </ul>
      {(offset > 0 || result.nextOffset != null) && (
        <div className="flex gap-4 px-3 py-2 text-xs text-violet-300">
          {offset > 0 && (
            <button type="button" onClick={() => setOffset(Math.max(0, offset - 100))}>
              {zh ? '上一页' : 'Previous'}
            </button>
          )}
          {result.nextOffset != null && (
            <button type="button" onClick={() => setOffset(result.nextOffset!)}>
              {zh ? '下一页' : 'Next'}
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function PublishedFileTree({ client, graph, zh }: Omit<TreeContext, 'select' | 'selected'>) {
  const [open, setOpen] = useState(true);
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [selected, select] = useState('');
  const context = { client, graph, zh, selected, select };

  return (
    <aside
      aria-label={zh ? '文件浏览器' : 'File explorer'}
      className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border-default bg-surface lg:h-[max(530px,76vh)]"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-12 w-full items-center gap-2 border-b border-border-subtle px-4 text-left text-sm font-medium hover:bg-hover"
      >
        <Folder size={16} className="text-violet-300" />
        <span className="flex-1">{zh ? '文件目录' : 'Files'}</span>
        <ChevronRight
          size={14}
          className={`text-text-secondary transition-transform ${open ? 'rotate-90' : ''}`}
        />
      </button>
      {open && (
        <>
          <form
            className="mx-3 my-3 flex min-w-0 items-center rounded-lg border border-border-default bg-deep px-2 focus-within:border-violet-400"
            onSubmit={(event) => {
              event.preventDefault();
              setSearch(draft.trim());
            }}
          >
            <button
              type="submit"
              aria-label={zh ? '搜索文件' : 'Search files'}
              className="grid size-8 shrink-0 place-items-center text-text-secondary hover:text-text-primary"
            >
              <Search size={14} />
            </button>
            <input
              className="min-w-0 flex-1 bg-transparent py-2 text-xs outline-none"
              placeholder={zh ? '搜索文件路径…' : 'Search file paths…'}
              maxLength={256}
              aria-label={zh ? '搜索文件路径' : 'Search file paths'}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            {(draft || search) && (
              <button
                type="button"
                aria-label={zh ? '清除文件搜索' : 'Clear file search'}
                className="grid size-7 shrink-0 place-items-center text-text-secondary hover:text-text-primary"
                onClick={() => {
                  setDraft('');
                  setSearch('');
                }}
              >
                <X size={13} />
              </button>
            )}
          </form>
          <div className="max-h-60 min-h-0 flex-1 overflow-auto px-2 pb-2 lg:max-h-none">
            <Directory key={search} context={context} path="" search={search} />
          </div>
          {selected && (
            <p
              title={selected}
              className="truncate border-t border-border-subtle px-3 py-2.5 text-xs text-text-secondary"
            >
              {selected}
            </p>
          )}
        </>
      )}
    </aside>
  );
}

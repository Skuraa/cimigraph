import { useEffect, useRef, useState } from 'react';
import { Network, Maximize2, RotateCcw } from '@/lib/lucide-icons';
import { getCommunityColor } from '@/lib/constants';
import type { KnowledgeBaseClient, PublishedGraph } from '@/services/knowledge-base-client';

const limit = 600_000;
const relationColors: Record<string, string> = {
  CALLS: '#745abc',
  IMPORTS: '#387dad',
  EXTENDS: '#b6764c',
  DEFINES: '#416778',
};
type MapView = 'overview' | 'raw' | { module: string };
type MapNode = { id: string; label: string; path: string; kind: string };
const moduleOf = (node: MapNode) => {
  const parts = node.path.split('/');
  return parts.length < 2 ? '(root)' : parts[0];
};
const goldenAngle = Math.PI * (3 - Math.sqrt(5));

export function PublishedMap({
  client,
  graph,
  zh,
}: {
  client: KnowledgeBaseClient;
  graph: PublishedGraph;
  zh: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState('');
  const [selected, setSelected] = useState('');
  const [ready, setReady] = useState(false);
  const [showEdges, setShowEdges] = useState(true);
  const toggleEdges = useRef<() => void>(() => {});
  const [modules, setModules] = useState<{ id: string; label: string }[]>([]);
  const [view, setView] = useState<MapView>('overview');
  const changeView = useRef<(view: MapView) => void>(() => {});
  const reset = useRef<() => void>(() => {});
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    const { signal } = ctrl;
    let dispose: (() => void) | undefined;
    const t = (cn: string, en: string) => (zh ? cn : en);
    setReady(false);
    setView('overview');
    setSelected('');
    setStatus(t('正在初始化全图…', 'Initializing full map…'));
    async function draw() {
      const [{ default: Sigma, DEFAULT_STYLES }, { MultiDirectedGraph }, { default: forceAtlas2 }] =
        await Promise.all([
          import('sigma'),
          import('graphology'),
          import('graphology-layout-forceatlas2'),
        ]);
      signal.throwIfAborted();
      const nodes: MapNode[] = [];
      const edges: [string, string, string][] = [];
      const membership = new Map<string, string>();
      let page = 0;
      setStatus(t('加载分页', 'Loading pages') + ` 0 / ${graph.pages}`);
      for await (const records of client.graphPages(graph, signal, { parallel: true })) {
        signal.throwIfAborted();
        if (nodes.length + edges.length + records.length > limit)
          throw new Error(t('超出全图容量', 'Map limit exceeded'));
        for (const r of records) {
          if (r.type === 'node') {
            const { id, label, properties: p } = r.data;
            nodes.push({
              id,
              label: String(p?.name || id),
              kind: label,
              path: String(p?.filePath || ''),
            });
          } else {
            const { sourceId, targetId, type } = r.data;
            edges.push([sourceId, targetId, type]);
            if (type === 'MEMBER_OF') membership.set(sourceId, targetId);
          }
        }
        page++;
        if (page % 6 === 0 || page === graph.pages) {
          setStatus(t('加载分页', 'Loading pages') + ' ' + page + ' / ' + graph.pages);
        }
      }
      if (!nodes.length) throw new Error(t('图谱为空', 'Empty graph'));
      const byId = new Map(nodes.map((node) => [node.id, node]));
      const moduleCounts = new Map<string, number>();
      for (const node of nodes) {
        if (!node.path) continue;
        const module = moduleOf(node);
        moduleCounts.set(module, (moduleCounts.get(module) ?? 0) + 1);
      }
      const topModules = [...moduleCounts].sort((a, b) => b[1] - a[1]).slice(0, 60);
      const moduleNames = new Set(topModules.map(([name]) => name));
      const groupFor = (node: MapNode) => {
        const module = moduleOf(node);
        return moduleNames.has(module) ? module : '(other)';
      };
      const counts = new Map<string, number>();
      for (const node of nodes) {
        const group = groupFor(node);
        counts.set(group, (counts.get(group) ?? 0) + 1);
      }
      const overview = new MultiDirectedGraph();
      [...counts].forEach(([name, count], index) => {
        const radius = 18 * Math.sqrt(index + 1);
        overview.addNode(name, {
          label:
            name === '(root)'
              ? t('根目录', 'Root')
              : name === '(other)'
                ? t('其他', 'Other')
                : name,
          x: radius * Math.cos(index * goldenAngle),
          y: radius * Math.sin(index * goldenAngle),
          size: Math.min(12, 3 + Math.log2(count) / 1.8),
          color: getCommunityColor(name),
        });
      });
      const links = new Map<string, { from: string; to: string; count: number }>();
      for (const [source, target, type] of edges) {
        if (type === 'MEMBER_OF' || type === 'CONTAINS' || type === 'DEFINES') continue;
        const a = byId.get(source);
        const b = byId.get(target);
        if (!a?.path || !b?.path) continue;
        const from = groupFor(a);
        const to = groupFor(b);
        if (from === to) continue;
        const key = JSON.stringify([from, to]);
        const link = links.get(key);
        if (link) link.count++;
        else links.set(key, { from, to, count: 1 });
      }
      for (const { from, to, count } of links.values()) {
        overview.addDirectedEdge(from, to, {
          weight: 1 + Math.log(count),
          size: Math.min(3.5, 0.5 + Math.log2(count) / 4),
          color: count >= 10 ? '#62799c' : '#344861',
        });
      }
      if (overview.order > 1 && overview.size > 0) {
        forceAtlas2.assign(overview, {
          iterations: 100,
          settings: { ...forceAtlas2.inferSettings(overview), scalingRatio: 12, gravity: 0.8 },
        });
      }
      async function buildDetail(next: MapView, layoutSignal: AbortSignal) {
        const visibleNodes =
          typeof next === 'object' ? nodes.filter((node) => groupFor(node) === next.module) : nodes;
        const map = new MultiDirectedGraph();
        setStatus(t('正在排列节点…', 'Placing nodes…'));

        const groups = new Map<string, typeof nodes>();
        for (const node of visibleNodes) {
          const community = byId.get(membership.get(node.id) ?? '');
          const path = node.path.split('/');
          const group =
            next === 'raw'
              ? groupFor(node)
              : node.kind === 'Community'
                ? node.id
                : community?.kind === 'Community'
                  ? community.id
                  : path.length > 1
                    ? path.slice(0, -1).join('/')
                    : node.kind;
          const members = groups.get(group);
          if (members) members.push(node);
          else groups.set(group, [node]);
        }
        const clusters = [...groups].sort(
          (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
        );
        const largest = Math.sqrt(clusters[0][1].length);
        let placed = 0;
        for (let cluster = 0; cluster < clusters.length; cluster++) {
          const [key, members] = clusters[cluster];
          const centerAngle = cluster * goldenAngle;
          const centerRadius = largest * 1.3 * Math.sqrt(cluster);
          const centerX = Math.cos(centerAngle) * centerRadius;
          const centerY = Math.sin(centerAngle) * centerRadius;
          const color = getCommunityColor(key);
          members.sort(
            (a, b) =>
              Number(b.kind === 'Community') - Number(a.kind === 'Community') ||
              a.path.localeCompare(b.path) ||
              a.id.localeCompare(b.id),
          );
          for (let index = 0; index < members.length; index++) {
            if (placed++ % 10000 === 0) {
              await new Promise((resolve) => setTimeout(resolve, 0));
              layoutSignal.throwIfAborted();
            }
            const node = members[index];
            const radius = Math.sqrt(index);
            const angle = index * goldenAngle;
            map.addNode(node.id, {
              ...node,
              x: centerX + Math.cos(angle) * radius,
              y: centerY + Math.sin(angle) * radius,
              size:
                next === 'raw'
                  ? node.kind === 'File'
                    ? 1.6
                    : 0.8
                  : node.kind === 'Community'
                    ? 4
                    : node.kind === 'File'
                      ? 2.3
                      : 1.1,
              color,
            });
          }
        }
        for (let i = 0; i < edges.length; i++) {
          if (i % 10000 === 0) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            layoutSignal.throwIfAborted();
          }
          const [a, b, type] = edges[i];
          if (map.hasNode(a) && map.hasNode(b)) {
            map.addDirectedEdge(a, b, { size: 0.35, color: relationColors[type] ?? '#364152' });
          }
        }
        return map;
      }
      setShowEdges(true);
      setModules(
        overview
          .nodes()
          .map((id) => ({ id, label: String(overview.getNodeAttribute(id, 'label')) })),
      );
      let map = overview;
      let renderEdges = true;
      let currentView: MapView = 'overview';
      let layout: AbortController | undefined;
      const renderer = new Sigma(map, container.current!, {
        settings: {
          hideEdgesOnMove: true,
          itemSizesReference: 'screen',
          labelGridCellSize: 90,
          minCameraRatio: 0.001,
          labelRenderedSizeThreshold: 7,
          labelDensity: 0.25,
        },
        edgeReducer: () => (renderEdges ? {} : { visibility: 'hidden' }),
        styles: {
          nodes: { ...DEFAULT_STYLES.nodes, color: { attribute: 'color' }, labelColor: '#f8fafc' },
          edges: {
            ...DEFAULT_STYLES.edges,
            color: { attribute: 'color', defaultValue: '#364152' },
          },
        },
      });
      dispose = () => {
        layout?.abort();
        renderer.kill();
      };
      toggleEdges.current = () => {
        renderEdges = !renderEdges;
        setShowEdges(renderEdges);
        renderer.refresh();
      };
      changeView.current = (next) => {
        layout?.abort();
        layout = new AbortController();
        const layoutSignal = layout.signal;
        setSelected('');
        const apply = (nextMap: typeof overview) => {
          if (signal.aborted || layoutSignal.aborted) return;
          map = nextMap;
          currentView = next;
          renderEdges = next !== 'raw';
          setShowEdges(renderEdges);
          setView(next);
          renderer.setGraph(map);
          void renderer.getCamera().reset();
          setStatus(summary(next, map));
        };
        if (next === 'overview') apply(overview);
        else
          void buildDetail(next, layoutSignal)
            .then(apply)
            .catch((error) => {
              if (!layoutSignal.aborted && !signal.aborted) setStatus(String(error));
            });
      };
      renderer.on('clickNode', ({ node }) => {
        if (currentView === 'overview') {
          changeView.current({ module: node });
          return;
        }
        const n = map.getNodeAttributes(node);
        setSelected([n.kind, n.label, n.path].filter(Boolean).join(' · '));
      });
      reset.current = () => void renderer.getCamera().reset({ duration: 300 });
      function summary(next: MapView, displayed: typeof overview) {
        const displayedCounts =
          displayed.order.toLocaleString() +
          (next === 'overview' ? t(' 个模块', ' modules') : t(' 个节点', ' nodes')) +
          ' · ' +
          displayed.size.toLocaleString() +
          t(' 条关系', ' relationships');
        return next === 'overview'
          ? displayedCounts +
              ' · ' +
              nodes.length.toLocaleString() +
              t(' 个原始节点', ' source nodes')
          : displayedCounts;
      }
      setReady(true);
      setStatus(summary('overview', overview));
    }
    draw().catch((e) => {
      if (!signal.aborted) {
        ctrl.abort();
        setStatus(
          t('无法展示全图，请使用局部探索。', 'Map unavailable. Use local exploration. ') +
            String(e),
        );
      }
    });
    return () => {
      ctrl.abort();
      dispose?.();
      reset.current = () => {};
      changeView.current = () => {};
      toggleEdges.current = () => {};
    };
  }, [open, client, graph, zh]);
  const tooLarge = graph.stats && graph.stats.nodes + graph.stats.edges > limit;
  return (
    <section
      ref={panel}
      onKeyDown={(event) => {
        if (event.key === 'Escape') setExpanded(false);
      }}
      className={
        expanded
          ? 'fixed inset-0 z-50 flex flex-col overflow-auto bg-deep p-4 text-sm'
          : 'min-w-0 overflow-hidden rounded-xl border border-border-default bg-surface text-sm'
      }
    >
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-3 py-2 sm:px-4">
        <div className="flex items-center gap-2 font-medium">
          <Network size={16} className="text-violet-300" />
          {zh ? '图谱画布' : 'Graph canvas'}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {open && (
            <button
              type="button"
              className="rounded-md border border-border-default px-3 py-1.5 text-xs text-text-primary hover:bg-hover"
              onClick={() => {
                setOpen(false);
                setExpanded(false);
              }}
            >
              {zh ? '关闭全图' : 'Close map'}
            </button>
          )}
          {ready && open && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                aria-pressed={view === 'overview'}
                className="rounded-md border border-border-default px-3 py-1 aria-pressed:bg-violet-600 aria-pressed:text-white"
                onClick={() => changeView.current('overview')}
              >
                {zh ? '模块总览' : 'Module overview'}
              </button>
              <button
                type="button"
                aria-pressed={view === 'raw'}
                className="rounded-md border border-border-default px-3 py-1 aria-pressed:bg-violet-600 aria-pressed:text-white"
                onClick={() => changeView.current('raw')}
              >
                {zh ? '原始全图' : 'Raw graph'}
              </button>
              <select
                aria-label={zh ? '查看模块' : 'Open module'}
                className="max-w-48 rounded-md border border-border-default bg-void px-2 py-1"
                value={typeof view === 'object' ? view.module : ''}
                onChange={(event) => {
                  if (event.target.value) changeView.current({ module: event.target.value });
                }}
              >
                <option value="">{zh ? '查看模块…' : 'Open module…'}</option>
                {modules.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-pressed={expanded}
                className="rounded-md border border-border-default px-3 py-1"
                onClick={() => {
                  setExpanded(!expanded);
                  panel.current?.scrollIntoView({ block: 'nearest' });
                }}
              >
                <Maximize2 size={13} className="mr-1 inline" />
                {expanded ? (zh ? '退出全屏' : 'Exit fullscreen') : zh ? '全屏' : 'Fullscreen'}
              </button>
              {view !== 'overview' && (
                <button
                  type="button"
                  aria-pressed={showEdges}
                  className="rounded-md border border-border-default px-3 py-1"
                  onClick={() => toggleEdges.current()}
                >
                  {showEdges ? (zh ? '隐藏连线' : 'Hide edges') : zh ? '显示连线' : 'Show edges'}
                </button>
              )}
              <button
                type="button"
                className="rounded-md border border-border-default px-3 py-1"
                onClick={() => reset.current()}
              >
                <RotateCcw size={13} className="mr-1 inline" />
                {zh ? '复位' : 'Reset'}
              </button>
            </div>
          )}
        </div>
      </div>
      {!open && (
        <div
          className="relative grid min-h-[330px] place-items-center bg-deep px-6 py-12 text-center lg:min-h-[min(58vh,520px)]"
          style={{
            backgroundImage: 'radial-gradient(circle, #25253a 1px, transparent 1px)',
            backgroundSize: '24px 24px',
          }}
        >
          <div className="max-w-sm rounded-2xl border border-border-default bg-surface p-6 shadow-xl sm:p-8">
            <div className="mx-auto mb-4 grid size-12 place-items-center rounded-xl border border-violet-400/25 bg-violet-500/15 text-violet-300">
              <Network size={22} />
            </div>
            <h2 className="text-lg font-semibold">{graph.name}</h2>
            {graph.stats && (
              <p className="mt-2 text-xs text-text-secondary tabular-nums">
                {graph.stats.nodes.toLocaleString()} {zh ? '个节点' : 'nodes'} ·{' '}
                {graph.stats.edges.toLocaleString()} {zh ? '条关系' : 'relationships'}
              </p>
            )}
            <p className="mt-3 text-sm leading-relaxed text-text-secondary">
              {tooLarge
                ? zh
                  ? '该图谱超过原始画布容量，可使用下方的符号搜索和关系探索。'
                  : 'This graph exceeds the canvas limit. Use symbol search and relationship exploration below.'
                : zh
                  ? '从模块和跨模块依赖开始浏览，再下钻查看文件和符号。'
                  : 'Explore module dependencies, then drill down into files and symbols.'}
            </p>
            <button
              type="button"
              disabled={tooLarge}
              className="mt-5 rounded-lg bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-500 disabled:opacity-50"
              onClick={() => setOpen(true)}
            >
              {zh ? '加载全图' : 'Load map'}
            </button>
          </div>
        </div>
      )}
      {open && (
        <>
          <div
            ref={container}
            className="relative bg-[#0c101b]"
            style={{ height: expanded ? 'calc(100dvh - 110px)' : 'max(420px, 65vh)' }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle px-4 py-3 text-xs text-text-secondary">
            <span aria-live="polite" className="text-text-primary tabular-nums">
              {status}
            </span>
            <p className="break-all">
              {typeof view === 'object' && <strong className="mr-3">{view.module}</strong>}
              {selected ||
                (view === 'overview'
                  ? zh
                    ? '点击模块查看内部节点 · 连线粗细表示跨模块关系数量'
                    : 'Click a module to drill down · Edge width shows relationship counts'
                  : '') ||
                (zh
                  ? '按社区和目录分组 · 滚轮缩放，拖动平移，点击节点查看路径'
                  : 'Grouped by community and directory · Scroll to zoom, drag to pan, click for path')}
            </p>
          </div>
        </>
      )}
    </section>
  );
}

import { PublishedFileTree } from './PublishedFileTree';
import { PublishedMap } from './PublishedMap';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Layers, Network, Search, Settings, X } from '@/lib/lucide-icons';
import {
  createKnowledgeBaseClient,
  isKnowledgeBaseId,
  KnowledgeBaseError,
  loadPublishedGraph,
  type CommunityItem,
  type GraphSummary,
  type NeighborEdge,
  type NeighborHood,
  type PublishedGraph,
  type SymbolItem,
} from '@/services/knowledge-base-client';
import { createKnowledgeGraph } from '@/core/graph/graph';

/**
 * W01/W03: browse a knowledge base through the unified API only. Small graphs
 * load whole (pinned to one published revision); large graphs start from the
 * summary and expand one hop at a time from a searched symbol, with a hard cap
 * on active nodes. Every switch aborts in-flight requests and drops stale
 * responses — an older graph can never paint over a newer selection.
 */

// SVG layout budget: above this, only summary + on-demand expansion is served.
const CANVAS_NODE_BUDGET = 2000;
const CANVAS_EDGE_BUDGET = 8000;
const belongsTo = (symbol: Pick<SymbolItem, 'graphId' | 'revision'>, graph: PublishedGraph) =>
  symbol.graphId === graph.graphId && symbol.revision === graph.revision;
// Hard cap on the incremental graph even while expanding (W03 canvas budget).
const EXPANSION_NODE_CAP = 500;
const SEARCH_LIMIT = 20;
const NEIGHBOR_LIMIT = 50;

type Mode = { kind: 'pick' } | { kind: 'loading' } | { kind: 'full' } | { kind: 'incremental' };

interface Placed {
  id: string;
  label: string;
  name: string;
  depth: number;
  x: number;
  y: number;
}
// Every neighbor edge remembers the node it was expanded from, so deeper
// rings hang off their true source instead of the original anchor.
type Edge = NeighborEdge & { from: string };

export function KnowledgeGraphExplorer() {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [kb, setKb] = useState(() => new URLSearchParams(location.search).get('kb') ?? '');
  const [token, setToken] = useState('');
  const [showConnection, setShowConnection] = useState(false);
  const [graphs, setGraphs] = useState<PublishedGraph[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchOffset, setSearchOffset] = useState<number | null>(null);
  const [visibleEdges, setVisibleEdges] = useState(100);
  const [overflowPage, setOverflowPage] = useState<NeighborHood | null>(null);
  const [summary, setSummary] = useState<GraphSummary | null>(null);
  const [graph, setGraph] = useState<PublishedGraph | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: 'pick' });
  const [term, setTerm] = useState('');
  const [matches, setMatches] = useState<SymbolItem[]>([]);
  // Engine communities for the incremental first screen (summary + communities
  // only; members load on demand through neighbors).
  const [communities, setCommunities] = useState<CommunityItem[]>([]);
  const [communityOffset, setCommunityOffset] = useState<number | null>(null);
  // Full-view aggregation (W03 聚合): one super-node per community, with a
  // drill-down into a single community's members.
  const [aggregate, setAggregate] = useState(false);
  const [focusCommunity, setFocusCommunity] = useState<string | null>(null);
  // Server-side neighbor filters. Changing them re-expands the anchor so the
  // canvas never mixes edges fetched under different filters.
  const [withTests, setWithTests] = useState(false);
  const [relation, setRelation] = useState('');
  const [anchor, setAnchor] = useState<SymbolItem | null>(null);
  const [edges, setEdges] = useState<Edge[]>([]);
  // Continuation for a truncated neighborhood: the uid being paged and the
  // server-provided nextOffset (null when the neighborhood is complete).
  const [more, setMore] = useState<{ uid: string; offset: number } | null>(null);
  const [active, setActive] = useState(0);
  const [full, setFull] = useState<ReturnType<typeof createKnowledgeGraph> | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const pending = useRef(new Set<AbortController>());
  // Mirror of `edges` so merges and cap decisions read one list even when two
  // responses resolve in the same tick; every mutation updates both.
  const edgesRef = useRef<Edge[]>([]);
  const filtersRef = useRef('');
  useEffect(() => {
    const key = `${withTests}|${relation}`;
    if (filtersRef.current === key) return;
    filtersRef.current = key;
    if (!anchor) return; // nothing expanded yet: the next expand picks them up
    stop();
    clearCanvas();
    void expand(anchor);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withTests, relation, anchor]);
  const stop = () => {
    seq.current++; // every in-flight callback compares against this
    for (const ctrl of pending.current) ctrl.abort();
    pending.current.clear();
  };
  useEffect(() => stop, []);
  const client = useMemo(
    () => (isKnowledgeBaseId(kb.trim()) ? createKnowledgeBaseClient(kb, token) : null),
    [kb, token],
  );
  const begin = useCallback(() => {
    const ctrl = new AbortController();
    pending.current.add(ctrl);
    setBusy(true);
    setError('');
    return ctrl;
  }, []);
  const end = (ctrl: AbortController) => {
    pending.current.delete(ctrl);
    if (!pending.current.size) setBusy(false);
  };
  const failure = (e: unknown) =>
    setError(
      e instanceof KnowledgeBaseError
        ? e.status === 401 || e.status === 403
          ? t(
              '请检查访问令牌及知识库权限。',
              'Check the access token and knowledge base permissions.',
            )
          : e.status === 409
            ? t('图谱已更新，请重新加载。', 'The graph changed. Reload it.')
            : t('请求失败，请稍后重试。', 'Request failed. Try again.')
        : e instanceof Error
          ? e.message
          : String(e),
    );

  async function loadGraphs(after?: string) {
    if (!client) return;
    const ctrl = begin();
    const run = seq.current;
    try {
      const list = await client.listGraphs(after, ctrl.signal);
      if (run !== seq.current) return;
      setGraphs((prev) => (after ? [...prev, ...list.items] : list.items));
      setCursor(list.nextCursor && list.nextCursor !== after ? list.nextCursor : null);
    } catch (e) {
      if (run === seq.current && !ctrl.signal.aborted) failure(e);
    } finally {
      end(ctrl);
    }
  }

  // Only incremental browsing uses relation counters. Keep this optional
  // request out of the busy set so a slow summary never disables search.
  useEffect(() => {
    if (!client || !graph || mode.kind !== 'incremental') return;
    const ctrl = new AbortController();
    const { graphId, revision } = graph;
    client.summary(ctrl.signal, { graphId, revision }).then(
      (result) => {
        if (!ctrl.signal.aborted && result.snapshot === revision) setSummary(result);
      },
      () => {},
    );
    return () => ctrl.abort();
  }, [client, graph, mode.kind]);

  function clearCanvas() {
    edgesRef.current = [];
    setEdges([]);
    setVisibleEdges(100);
    setOverflowPage(null);
    setMore(null);
    setActive(0);
    setNotice('');
  }

  function resetBrowse() {
    stop();
    setSummary(null);
    setGraph(null);
    setFull(null);
    setAnchor(null);
    clearCanvas();
    setMatches([]);
    setSearchTruncated(false);
    setSearchOffset(null);
    setCommunities([]);
    setCommunityOffset(null);
    setAggregate(false);
    setFocusCommunity(null);
    setError('');
    setBusy(false);
    setMode({ kind: 'pick' });
    setWithTests(false);
    setRelation('');
  }

  // First page is optional background work. A user-requested continuation
  // instead reports failures and leaves its offset available for a retry.
  async function loadCommunities(
    next: PublishedGraph,
    ctrl: AbortController,
    run: number,
    offset = 0,
  ) {
    if (!client) return;
    try {
      const page = await client.communities(
        {
          graphId: next.graphId,
          revision: next.revision,
          limit: 50,
          ...(offset ? { offset } : {}),
        },
        ctrl.signal,
      );
      if (run !== seq.current || ctrl.signal.aborted) return;
      if (page.snapshot !== next.revision || !page.items.every((item) => belongsTo(item, next)))
        throw new KnowledgeBaseError(409, 'Community page is from a different revision');
      setCommunities((prev) => (offset ? [...prev, ...page.items] : page.items));
      const following = offset + page.items.length;
      const canContinue = page.hasMore && following > offset && following <= 100000;
      setCommunityOffset(canContinue ? following : null);
      if (page.hasMore && !canContinue)
        setNotice(t('社区列表已截断。', 'Community listing truncated.'));
    } catch (e) {
      if (offset && run === seq.current && !ctrl.signal.aborted) failure(e);
    } finally {
      if (offset) end(ctrl);
    }
  }

  async function openGraph(next: PublishedGraph) {
    if (!client) return;
    resetBrowse();
    const ctrl = begin();
    const run = seq.current;
    setGraph(next);
    try {
      const counts = next.stats;
      if (
        counts &&
        Number.isSafeInteger(counts.nodes) &&
        Number.isSafeInteger(counts.edges) &&
        counts.nodes >= 0 &&
        counts.edges >= 0 &&
        counts.nodes <= CANVAS_NODE_BUDGET &&
        counts.edges <= CANVAS_EDGE_BUDGET
      ) {
        setMode({ kind: 'loading' });
        const data = await loadPublishedGraph(client, next, {
          signal: ctrl.signal,
          maxRecords: CANVAS_NODE_BUDGET + CANVAS_EDGE_BUDGET,
          maxNodes: CANVAS_NODE_BUDGET,
          maxEdges: CANVAS_EDGE_BUDGET,
        });
        if (run !== seq.current) return;
        const whole = createKnowledgeGraph();
        for (const n of data.nodes) whole.addNode(n);
        for (const r of data.relationships) whole.addRelationship(r);
        setFull(whole);
        setActive(whole.nodeCount);
        setMode({ kind: 'full' });
      } else {
        setMode({ kind: 'incremental' });
        setNotice(
          counts
            ? t(
                `大图（${counts.nodes} 节点） · ${counts.edges} 边：先搜索符号，再按需展开邻域。`,
                `Large graph (${counts.nodes} nodes) · ${counts.edges} edges: search, then expand on demand.`,
              )
            : t('未提供整图规模，只按需展开。', 'Graph size is unavailable. Expand on demand.'),
        );
        loadCommunities(next, ctrl, run);
      }
    } catch (e) {
      if (run === seq.current && !ctrl.signal.aborted) {
        if (e instanceof KnowledgeBaseError && e.status === 413) {
          setMode({ kind: 'incremental' });
          setNotice(
            t(
              '超过整图预算，只按需展开。',
              'Graph exceeds the full-view budget. Expand on demand.',
            ),
          );
          loadCommunities(next, ctrl, run); // same first screen as pre-flight mode
        } else {
          setMode({ kind: 'pick' });
          failure(e);
        }
      }
    } finally {
      end(ctrl);
    }
  }

  async function search(offset = 0) {
    if (!client || !graph || busy || !term.trim()) return;
    const ctrl = begin();
    const run = seq.current;
    if (!offset) {
      setMatches([]);
      setSearchTruncated(false);
      setSearchOffset(null);
    }
    try {
      const page = await client.searchSymbols(
        {
          graphId: graph.graphId,
          revision: graph.revision,
          query: term.trim(),
          includeTests: withTests,
          limit: SEARCH_LIMIT,
          ...(offset ? { offset } : {}),
        },
        ctrl.signal,
      );
      if (run !== seq.current) return;
      if (page.snapshot !== graph.revision || !page.items.every((item) => belongsTo(item, graph)))
        throw new KnowledgeBaseError(409, 'Symbol page is from a different revision');
      setMatches((prev) => (offset ? [...prev, ...page.items] : page.items));
      const next = offset + page.items.length;
      const canContinue = page.hasMore && next > offset && next <= 100000;
      setSearchOffset(canContinue ? next : null);
      setSearchTruncated(page.hasMore && !canContinue);
    } catch (e) {
      if (run === seq.current && !ctrl.signal.aborted) failure(e);
    } finally {
      end(ctrl);
    }
  }

  // Fetch one neighbors page for `uid` and verify it belongs to the pinned
  // revision. Returns null when a newer interaction already took over.
  async function fetchHood(
    uid: string,
    offset: number | undefined,
    ctrl: AbortController,
    run: number,
  ): Promise<NeighborHood | null> {
    if (!client || !graph) throw new KnowledgeBaseError(409, 'No graph is selected');
    // includeTests is always explicit so the filter cannot silently depend on
    // the server's omission default; a chosen relation type narrows the hop
    // server-side, before the page limit is applied.
    const scope = {
      graphId: graph.graphId,
      revision: graph.revision,
      uid,
      limit: NEIGHBOR_LIMIT,
      includeTests: withTests,
      ...(relation ? { relationTypes: [relation] } : {}),
    };
    const hood = await client.neighbors(
      offset === undefined ? scope : { ...scope, offset },
      ctrl.signal,
    );
    if (run !== seq.current) return null;
    if (
      hood.snapshot !== graph.revision ||
      !belongsTo(hood.anchor, graph) ||
      hood.anchor.id !== uid ||
      !hood.edges.every((edge) => belongsTo(edge.node, graph))
    )
      throw new KnowledgeBaseError(409, 'Neighbor page is from a different revision');
    return hood;
  }

  function applyHood(hood: NeighborHood, uid: string) {
    const prev = edgesRef.current;
    const seen = new Set(prev.map((e) => `${e.from}:${e.direction}:${e.type}:${e.node.id}`));
    const fresh: Edge[] = [];
    for (const e of hood.edges) {
      const key = `${uid}:${e.direction}:${e.type}:${e.node.id}`;
      if (seen.has(key)) continue; // dedup against history and within the page
      seen.add(key);
      fresh.push({ ...e, from: uid });
    }
    const merged = [...prev, ...fresh];
    const ids = new Set([uid, ...merged.flatMap((e) => [e.from, e.node.id])]);
    setOverflowPage(null);
    if (ids.size > EXPANSION_NODE_CAP) {
      // Keep the validated page outside the canvas budget until the user
      // chooses to replace the current layout with this one-hop result.
      setOverflowPage(hood);
      setMore(null);
      return;
    }
    edgesRef.current = merged;
    setEdges(merged);
    setActive(ids.size);
    // The response body crosses an unchecked JSON cast: a missing or
    // non-numeric nextOffset is "no continuation", never an undefined offset
    // that would silently re-fetch the first page forever.
    const next = typeof hood.nextOffset === 'number' ? hood.nextOffset : null;
    setMore(next === null ? null : { uid, offset: next });
    if (hood.truncated && next === null) {
      setNotice(
        t('邻域被截断，且服务未提供续页。', 'Neighborhood truncated without a continuation.'),
      );
    }
  }

  async function expand(symbol: SymbolItem) {
    if (!client || !graph || !belongsTo(symbol, graph)) return;
    const ctrl = begin();
    const run = seq.current;
    try {
      const hood = await fetchHood(symbol.id, undefined, ctrl, run);
      if (!hood) return;
      applyHood(hood, symbol.id);
      setAnchor((prev) => prev ?? symbol);
    } catch (e) {
      if (run === seq.current && !ctrl.signal.aborted) failure(e);
    } finally {
      end(ctrl);
    }
  }

  // Continue a truncated neighborhood from the server-provided nextOffset.
  async function loadMore() {
    if (!client || !graph || !more) return;
    const ctrl = begin();
    const run = seq.current;
    try {
      const hood = await fetchHood(more.uid, more.offset, ctrl, run);
      if (!hood) return;
      applyHood(hood, more.uid);
    } catch (e) {
      if (run === seq.current && !ctrl.signal.aborted) failure(e);
    } finally {
      end(ctrl);
    }
  }

  // nodeId -> community id from the published MEMBER_OF edges; the aggregation
  // view is derived purely from already-loaded data, no extra requests.
  const communitiesOf = useMemo(() => {
    const map = new Map<string, string>();
    if (full)
      for (const r of full.relationships)
        if (r.type === 'MEMBER_OF') map.set(r.sourceId, r.targetId);
    return map;
  }, [full]);
  const communityName = useCallback(
    (id: string) =>
      (full?.nodes.find((n) => n.id === id)?.properties as { heuristicLabel?: string } | undefined)
        ?.heuristicLabel ?? id,
    [full],
  );
  const aggregateLinks = useMemo(() => {
    if (!full || !aggregate) return [] as { a: string; b: string; count: number }[];
    const counts = new Map<string, number>();
    for (const r of full.relationships) {
      if (r.type === 'MEMBER_OF') continue;
      const a = communitiesOf.get(r.sourceId),
        b = communitiesOf.get(r.targetId);
      if (!a || !b || a === b) continue;
      const key = [a, b].sort().join('|');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].map(([key, count]) => {
      const [a, b] = key.split('|');
      return { a, b, count };
    });
  }, [full, aggregate, communitiesOf]);
  const placed = useMemo<Placed[]>(() => {
    if (mode.kind === 'full' && full && aggregate) {
      if (focusCommunity) {
        const members = full.nodes.filter((n) => communitiesOf.get(n.id) === focusCommunity);
        return members.map((n, i) => {
          const angle = (i / Math.max(members.length, 1)) * Math.PI * 2;
          return {
            id: n.id,
            label: n.label,
            name: n.id,
            depth: 1,
            x: 480 + Math.cos(angle) * 180,
            y: 360 + Math.sin(angle) * 180,
          };
        });
      }
      const ids = [...new Set(communitiesOf.values())].filter((id) =>
        full.nodes.some((n) => n.id === id),
      );
      return ids.map((id, i) => {
        const angle = (i / Math.max(ids.length, 1)) * Math.PI * 2;
        return {
          id,
          label: 'Community',
          name: communityName(id),
          depth: 0,
          x: 480 + Math.cos(angle) * 260,
          y: 360 + Math.sin(angle) * 260,
        };
      });
    }
    if (mode.kind === 'full' && full) {
      const rings = new Map<string, string[]>();
      for (const n of full.nodes) {
        const list = rings.get(n.label) ?? [];
        list.push(n.id);
        rings.set(n.label, list);
      }
      const out: Placed[] = [];
      let ring = 0;
      for (const [label, ids] of rings) {
        const radius = 120 + ring * 110;
        ids.forEach((id, i) => {
          const angle = (i / ids.length) * Math.PI * 2;
          out.push({
            id,
            label,
            name: id,
            depth: ring,
            x: 480 + Math.cos(angle) * radius,
            y: 360 + Math.sin(angle) * radius,
          });
        });
        ring++;
      }
      return out;
    }
    if (anchor) {
      const info = new Map<string, SymbolItem>([[anchor.id, anchor]]);
      for (const e of edges) if (!info.has(e.node.id)) info.set(e.node.id, e.node);
      const pos = new Map<string, { x: number; y: number; depth: number }>([
        [anchor.id, { x: 480, y: 360, depth: 0 }],
      ]);
      const siblings = new Map<string, Edge[]>();
      for (const e of edges) {
        const list = siblings.get(e.from) ?? [];
        list.push(e);
        siblings.set(e.from, list);
      }
      // Edges are appended in expansion order, so a source node is always
      // placed before the edges that hang off it.
      for (const e of edges) {
        if (pos.has(e.node.id)) continue;
        const parent = pos.get(e.from);
        if (!parent) continue;
        const peers = siblings.get(e.from) ?? [];
        const idx = peers.findIndex((p) => p.node.id === e.node.id);
        const angle = (idx / Math.max(peers.length, 1)) * Math.PI * 2;
        const radius = parent.depth === 0 ? 180 : 140;
        pos.set(e.node.id, {
          x: Math.min(920, Math.max(40, parent.x + Math.cos(angle) * radius)),
          y: Math.min(680, Math.max(40, parent.y + Math.sin(angle) * radius)),
          depth: parent.depth + 1,
        });
      }
      return [...pos.entries()].map(([id, p]) => {
        const item = info.get(id);
        return {
          id,
          label: item?.kind ?? 'Symbol',
          name: item?.name ?? id,
          depth: p.depth,
          x: p.x,
          y: p.y,
        };
      });
    }
    return [];
  }, [mode, full, anchor, edges, aggregate, focusCommunity, communitiesOf, communityName]);
  // Preserve the original 4:3 framing for small layouts, growing symmetrically
  // around the ring centre for outlying nodes and their visible labels.
  const viewBox = useMemo(() => {
    let scale = 1;
    for (const { x, y, name } of placed) {
      const right = placed.length <= 120 ? 12 + Math.min(name.length, 24) * 10 : 12;
      scale = Math.max(
        scale,
        (480 - x + 12) / 480,
        (x - 480 + right) / 480,
        (Math.abs(y - 360) + 20) / 360,
      );
    }
    return `${480 - 480 * scale} ${360 - 360 * scale} ${960 * scale} ${720 * scale}`;
  }, [placed]);
  const position = new Map(placed.map((p) => [p.id, p]));
  const relationOptions = useMemo(
    () =>
      Object.keys(summary?.relations ?? {})
        .filter((r) => /^[A-Z_]{1,64}$/.test(r))
        .sort(),
    [summary],
  );

  const input =
    'min-w-0 rounded-lg border border-border-default bg-void px-3 py-2.5 text-sm text-text-primary focus:border-accent focus:outline-none';
  const button =
    'rounded-lg border border-border-default px-4 py-2 text-sm text-text-primary hover:bg-hover disabled:opacity-50';

  return (
    <main className="min-h-screen bg-deep pb-12 text-text-primary">
      <header className="flex min-h-16 items-center justify-between border-b border-border-default bg-surface px-4 sm:px-6">
        <a href="./" className="flex items-center gap-3 font-semibold">
          <span className="rounded-lg bg-violet-600 p-2">
            <Network size={18} />
          </span>
          cimigraph
        </a>
        <div className="flex items-center gap-3">
          <span className="hidden text-xs text-text-secondary sm:block">
            {t('知识库 · 图谱工作台', 'Knowledge base · Graph workspace')}
          </span>
          {graph && (
            <button
              type="button"
              aria-expanded={showConnection}
              aria-controls="graph-connection"
              className="flex items-center gap-2 rounded-lg border border-border-default px-3 py-1.5 text-xs hover:bg-hover"
              onClick={() => setShowConnection(!showConnection)}
            >
              <Settings size={14} />
              {t('连接设置', 'Connection settings')}
            </button>
          )}
        </div>
      </header>
      <div className="mx-auto max-w-[1800px] px-3 pt-4 sm:px-6">
        <form
          id="graph-connection"
          hidden={Boolean(graph) && !showConnection}
          onSubmit={(e) => {
            e.preventDefault();
            resetBrowse();
            setGraphs([]);
            setCursor(null);
            void loadGraphs();
          }}
          className="gap-3 rounded-xl border border-border-default bg-surface p-3 not-hidden:grid sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
        >
          <label className="grid gap-2 text-xs text-text-secondary">
            {t('知识库 ID', 'Knowledge base ID')}
            <input
              required
              className={input}
              value={kb}
              onChange={(e) => {
                resetBrowse();
                setGraphs([]);
                setCursor(null);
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
                resetBrowse();
                setGraphs([]);
                setCursor(null);
                setToken(e.target.value);
              }}
            />
          </label>
          <button
            className="self-end rounded-lg bg-violet-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-violet-500 disabled:opacity-50"
            disabled={!client}
          >
            <Search size={16} className="mr-1 inline" />
            {t('加载图谱', 'Load graphs')}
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
        {overflowPage && (
          <p role="status" className="mt-4 text-sm text-text-secondary">
            {t(
              `已达到画布节点上限（${EXPANSION_NODE_CAP}），可在新画布查看此页。`,
              `Canvas node cap reached (${EXPANSION_NODE_CAP}). Open this page on a new canvas.`,
            )}
          </p>
        )}
        {graphs.length > 0 && (
          <section className="mt-4 flex flex-wrap gap-2">
            {graphs.map((g) => {
              const s = g.stats;
              return (
                <button
                  key={g.graphId}
                  type="button"
                  disabled={!client}
                  onClick={() => void openGraph(g)}
                  className={`rounded-lg border bg-surface px-3 py-2 text-left hover:bg-hover disabled:opacity-50 ${
                    graph?.graphId === g.graphId ? 'border-violet-400/80 bg-violet-500/10' : 'border-border-default'
                  }`}
                >
                  <span className="block text-sm font-medium">{g.name}</span>
                  <span className="mt-1 block text-xs break-all text-text-secondary">
                    {g.graphId} ·{' '}
                    {s
                      ? `${s.nodes} ${t('节点', 'nodes')} · ${s.edges} ${t('边', 'edges')}`
                      : g.revision.slice(0, 8)}
                  </span>
                </button>
              );
            })}
            {cursor && (
              <button
                type="button"
                className={button}
                disabled={busy || !client}
                onClick={() => void loadGraphs(cursor)}
              >
                {t('加载更多图谱', 'Load more graphs')}
              </button>
            )}
          </section>
        )}

        {graph && client && (mode.kind === 'full' || mode.kind === 'incremental') && (
          <div key={graph.graphId + graph.revision} className="mt-4 grid items-start gap-3 lg:grid-cols-[272px_minmax(0,1fr)] xl:grid-cols-[296px_minmax(0,1fr)]">
            <PublishedFileTree graph={graph} client={client} zh={zh} />
            <PublishedMap graph={graph} client={client} zh={zh} />
          </div>
        )}
        {mode.kind === 'incremental' && (
          <section className="mt-6">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void search();
              }}
              className="flex gap-2"
            >
              <input
                className={input + ' flex-1'}
                placeholder={t('符号名', 'Symbol name')}
                value={term}
                disabled={busy}
                onChange={(e) => {
                  setTerm(e.target.value);
                  setMatches([]);
                  setSearchTruncated(false);
                  setSearchOffset(null);
                }}
              />
              <button className={button} disabled={busy || !term.trim()}>
                {t('搜索符号', 'Search symbols')}
              </button>
            </form>
            <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-text-secondary">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={withTests}
                  disabled={busy}
                  onChange={(e) => {
                    stop();
                    setMatches([]);
                    setSearchOffset(null);
                    setSearchTruncated(false);
                    setWithTests(e.target.checked);
                  }}
                />
                {t('包含测试代码', 'Include test code')}
              </label>
              <label className="flex items-center gap-2">
                {t('关系类型', 'Relation type')}
                <select
                  className={input + ' w-auto'}
                  value={relation}
                  disabled={busy}
                  onChange={(e) => setRelation(e.target.value)}
                >
                  <option value="">{t('全部', 'All')}</option>
                  {relationOptions.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {communities.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {communities.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    disabled={busy}
                    className={button}
                    onClick={() => {
                      stop();
                      clearCanvas();
                      setAnchor(null);
                      void expand({
                        graphId: c.graphId,
                        revision: c.revision,
                        id: c.id,
                        name: c.name,
                        filePath: '',
                        kind: 'Community',
                      });
                    }}
                  >
                    {t('社区', 'Community')} {c.name}
                    {typeof c.symbolCount === 'number' ? ` · ${c.symbolCount}` : ''}
                  </button>
                ))}
                {graph && communityOffset !== null && (
                  <button
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={() =>
                      void loadCommunities(graph, begin(), seq.current, communityOffset)
                    }
                  >
                    {t('加载更多社区', 'Load more communities')}
                  </button>
                )}
              </div>
            )}
            {searchTruncated && (
              <p role="status">
                {t('搜索结果已截断，请缩小搜索范围。', 'Results truncated. Narrow your search.')}
              </p>
            )}
            {matches.length > 0 && (
              <div className="mt-3 overflow-hidden rounded-xl border border-border-default">
                {matches.map((m) => (
                  <button
                    key={m.graphId + ':' + m.id}
                    disabled={busy}
                    type="button"
                    className="flex w-full items-center justify-between border-b border-border-default px-4 py-3 text-left text-sm last:border-0 hover:bg-hover"
                    onClick={() => {
                      stop();
                      clearCanvas();
                      setAnchor(null);
                      void expand(m);
                    }}
                  >
                    <span className="min-w-0">
                      <span className="block font-mono break-all">{m.name}</span>
                      <span className="block text-xs break-all text-text-secondary">
                        {m.filePath} · {m.kind}
                      </span>
                    </span>
                    <Layers size={14} />
                  </button>
                ))}
              </div>
            )}
            {searchOffset !== null && (
              <button
                type="button"
                className={button + ' mt-3'}
                disabled={busy}
                onClick={() => void search(searchOffset)}
              >
                {t('加载更多符号', 'Load more symbols')}
              </button>
            )}
          </section>
        )}

        {(mode.kind === 'full' || mode.kind === 'incremental') && placed.length > 0 && (
          <section className="mt-6" data-testid="canvas">
            <div className="mb-2 flex items-center justify-between text-xs text-text-secondary">
              <span>
                {mode.kind === 'full' && aggregate
                  ? focusCommunity
                    ? t(
                        `社区 ${communityName(focusCommunity)}`,
                        `Community ${communityName(focusCommunity)}`,
                      )
                    : t(`聚合 · ${placed.length} 社区`, `Aggregated · ${placed.length} communities`)
                  : mode.kind === 'full'
                    ? t(`整图 · ${active} 节点`, `Full graph · ${active} nodes`)
                    : t(
                        `邻域 · ${active}/${EXPANSION_NODE_CAP} 节点`,
                        `Neighbourhood · ${active}/${EXPANSION_NODE_CAP} nodes`,
                      )}
                {graph ? ` · ${graph.revision.slice(0, 8)}` : ''}
              </span>
              <div className="flex items-center gap-2">
                {mode.kind === 'full' && communitiesOf.size > 0 && (
                  <button
                    type="button"
                    className={button}
                    onClick={() => {
                      setAggregate((value) => !value);
                      setFocusCommunity(null);
                    }}
                  >
                    {t('按社区聚合', 'Aggregate by community')}
                  </button>
                )}
                {mode.kind === 'full' && aggregate && focusCommunity && (
                  <button type="button" className={button} onClick={() => setFocusCommunity(null)}>
                    {t('返回聚合', 'Back to aggregate')}
                  </button>
                )}
                <button type="button" className={button} onClick={resetBrowse}>
                  <X size={12} className="mr-1 inline" />
                  {t('关闭图谱', 'Close graph')}
                </button>
              </div>
            </div>
            <svg
              viewBox={viewBox}
              className="w-full rounded-xl border border-border-default bg-void"
              role="img"
              aria-label={t('图谱画布', 'Graph canvas')}
            >
              {mode.kind === 'incremental' &&
                anchor &&
                edges.map((e, i) => {
                  const from = position.get(e.from);
                  const to = position.get(e.node.id);
                  return from && to ? (
                    <line
                      key={i}
                      x1={from.x}
                      y1={from.y}
                      x2={to.x}
                      y2={to.y}
                      stroke={e.direction === 'out' ? '#8b5cf6' : '#64748b'}
                      strokeWidth={1.2}
                    />
                  ) : null;
                })}
              {mode.kind === 'full' &&
                aggregate &&
                !focusCommunity &&
                aggregateLinks.map((link, i) => {
                  const a = position.get(link.a),
                    b = position.get(link.b);
                  return a && b ? (
                    <line
                      key={'aggregate' + i}
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      stroke="#334155"
                      strokeWidth={1 + Math.min(4, link.count / 20)}
                    />
                  ) : null;
                })}
              {mode.kind === 'full' &&
                full &&
                !(aggregate && !focusCommunity) &&
                full.relationships.map((r, i) => {
                  const a = position.get(r.sourceId),
                    b = position.get(r.targetId);
                  return a && b ? (
                    <line
                      key={i}
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      stroke="#334155"
                      strokeWidth={0.4}
                    />
                  ) : null;
                })}
              {placed.map((p) => (
                <g
                  key={p.id}
                  className={
                    mode.kind === 'full' && aggregate && !focusCommunity ? 'cursor-pointer' : ''
                  }
                  onClick={
                    mode.kind === 'full' && aggregate && !focusCommunity
                      ? () => {
                          // Only drill in when member nodes exist; an empty
                          // community must not unmount the whole canvas.
                          if (full?.nodes.some((n) => communitiesOf.get(n.id) === p.id))
                            setFocusCommunity(p.id);
                        }
                      : undefined
                  }
                >
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r={p.depth === 0 ? 9 : 5}
                    fill={p.depth === 0 ? '#8b5cf6' : '#475569'}
                  >
                    <title>{`${p.label}:${p.name}`}</title>
                  </circle>
                  {placed.length <= 120 && (
                    <text x={p.x + 8} y={p.y - 6} fontSize={10} fill="#94a3b8">
                      {p.name.slice(0, 24)}
                    </text>
                  )}
                </g>
              ))}
            </svg>
            {mode.kind === 'incremental' && edges.length > 0 && (
              <div className="mt-3 overflow-hidden rounded-xl border border-border-default">
                {edges.slice(0, visibleEdges).map((e, i) => (
                  <button
                    key={i}
                    type="button"
                    disabled={busy}
                    className="flex w-full items-center justify-between border-b border-border-default px-4 py-2 text-left text-sm last:border-0 hover:bg-hover disabled:opacity-50"
                    onClick={() => void expand(e.node)}
                  >
                    <span className="min-w-0 font-mono break-all">
                      {e.direction === 'out' ? '→' : '←'} {e.type} · {e.node.name}
                    </span>
                    <span className="ml-2 shrink-0 text-xs text-text-secondary">
                      {e.node.filePath}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {mode.kind === 'incremental' && edges.length > visibleEdges && (
              <button
                type="button"
                className={button + ' mt-3'}
                onClick={() => setVisibleEdges((n) => n + 100)}
              >
                {t('显示更多已加载的边', 'Show more loaded edges')}
              </button>
            )}
            {mode.kind === 'incremental' && overflowPage && (
              <button
                type="button"
                className={button + ' mt-3'}
                disabled={busy}
                onClick={() => {
                  clearCanvas();
                  setAnchor(overflowPage.anchor);
                  applyHood(overflowPage, overflowPage.anchor.id);
                }}
              >
                {t('在新画布打开此页', 'Open page on a new canvas')}
              </button>
            )}
            {mode.kind === 'incremental' && more && (
              <button
                type="button"
                className={button + ' mt-3'}
                disabled={busy}
                onClick={() => void loadMore()}
              >
                {t('加载更多邻域', 'Load more neighbours')}
              </button>
            )}
          </section>
        )}
      </div>
    </main>
  );
}

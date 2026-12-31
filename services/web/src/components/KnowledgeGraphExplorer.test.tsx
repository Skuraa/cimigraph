import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { KnowledgeGraphExplorer } from './KnowledgeGraphExplorer';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'zh-CN' } }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const small = {
  knowledgeBaseId: 'shop',
  graphId: 'small',
  revision: '11111111-1111-4111-8111-111111111111',
  name: 'small',
  lastCommit: 'abc',
  indexedAt: '2026-12-29T00:00:00.000Z',
  stats: { nodes: 2, edges: 1 },
  pages: 1,
};
const big = {
  ...small,
  graphId: 'big',
  revision: '22222222-2222-4222-8222-222222222222',
  name: 'big',
  stats: { nodes: 3000, edges: 10 },
  pages: 9,
};
const summary = () =>
  Response.json({
    snapshot: big.revision,
    graphs: [
      { graphId: 'small', revision: small.revision, nodes: 2, edges: 1 },
      { graphId: 'big', revision: big.revision, nodes: 3000, edges: 10 },
    ],
    labels: { Method: 3002 },
    relations: { CALLS: 11, CONTAINS: 2 },
  });
const symbol = {
  graphId: 'small',
  id: 'pay',
  name: 'pay',
  filePath: 'pay.ts',
  kind: 'Method',
  revision: small.revision,
};

function boot(fetch: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetch);
  render(<KnowledgeGraphExplorer />);
  fireEvent.change(screen.getByLabelText('知识库 ID'), { target: { value: 'shop' } });
  fireEvent.click(screen.getByText('加载图谱'));
}

it('does not wait for a knowledge-base summary before browsing or searching', async () => {
  let finishSummary!: (value: Response) => void;
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
    if (url.endsWith('/summary')) {
      return new Promise<Response>((resolve) => {
        finishSummary = resolve;
      });
    }
    if (url.endsWith('/symbols/search'))
      return Response.json({
        snapshot: big.revision,
        items: [{ ...symbol, graphId: big.graphId, revision: big.revision }],
        hasMore: false,
      });
    if (url.endsWith('/communities'))
      return Response.json({ snapshot: big.revision, items: [], hasMore: false });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  const graphButton = await screen.findByRole('button', { name: /^big/ });
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/summary'))).toBe(false);
  fireEvent.click(graphButton);
  const request = fetch.mock.calls.find(([url]) => url.endsWith('/summary'));
  expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
    graphId: big.graphId,
    revision: big.revision,
  });
  fireEvent.change(screen.getByPlaceholderText('符号名'), { target: { value: 'pay' } });
  fireEvent.click(screen.getByText('搜索符号'));
  expect(await screen.findByText('pay.ts · Method')).toBeTruthy();
  finishSummary(Response.json({ error: 'summary unavailable' }, { status: 503 }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(screen.getByText('pay.ts · Method')).toBeTruthy();
});

it('keeps outer rings of a small graph inside the SVG viewport', async () => {
  const labels = ['File', 'Method', 'Class', 'Interface', 'Function', 'Module'];
  boot(
    vi.fn().mockImplementation((url: string) => {
      if (url.includes('/graphs?'))
        return Response.json({ items: [{ ...small, stats: { nodes: labels.length, edges: 0 } }] });
      if (url.includes('/pages/0'))
        return Response.json(labels.map((label) => ({ type: 'node', data: { id: label, label } })));
      throw new Error('unexpected ' + url);
    }),
  );
  fireEvent.click(await screen.findByText('small'));
  const svg = await screen.findByRole('img', { name: '图谱画布' });
  const [left, top, width, height] = (svg.getAttribute('viewBox') ?? '').split(' ').map(Number);
  expect(svg.querySelectorAll('circle')).toHaveLength(labels.length);
  for (const circle of svg.querySelectorAll('circle')) {
    const x = Number(circle.getAttribute('cx'));
    const y = Number(circle.getAttribute('cy'));
    const r = Number(circle.getAttribute('r'));
    expect(x - r).toBeGreaterThanOrEqual(left);
    expect(x + r).toBeLessThanOrEqual(left + width);
    expect(y - r).toBeGreaterThanOrEqual(top);
    expect(y + r).toBeLessThanOrEqual(top + height);
  }
});

it('loads whole small graphs from the published pages', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [small, big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.includes('/pages/0'))
      return Response.json([
        { type: 'node', data: { id: 'pay', label: 'Method', properties: { name: 'pay' } } },
        { type: 'node', data: { id: 'send', label: 'Method' } },
        { type: 'relationship', data: { type: 'CALLS', sourceId: 'pay', targetId: 'send' } },
      ]);
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('small'));
  expect(await screen.findByText(/整图 · 2 节点/)).toBeTruthy();
  const calls = fetch.mock.calls.map(([url]) => url);
  expect(calls).toContain(
    '/api/v1/knowledge-bases/shop/graphs/small/pages/0?revision=' + small.revision,
  );
  expect(screen.queryByText(/大图/)).toBeNull();
});

it('aggregates the full view by community and drills into members', async () => {
  const grouped = {
    ...small,
    graphId: 'grouped',
    name: 'grouped',
    stats: { nodes: 5, edges: 4 },
  };
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [grouped], nextCursor: null });
    if (url.endsWith('/summary'))
      return Response.json({
        snapshot: 's1',
        graphs: [{ graphId: 'grouped', revision: grouped.revision, nodes: 5, edges: 4 }],
        labels: { Method: 3, Community: 2 },
        relations: { CALLS: 1, MEMBER_OF: 3 },
      });
    if (url.includes('/pages/0'))
      return Response.json([
        { type: 'node', data: { id: 'pay', label: 'Method' } },
        { type: 'node', data: { id: 'send', label: 'Method' } },
        { type: 'node', data: { id: 'bill', label: 'Method' } },
        {
          type: 'node',
          data: {
            id: 'comm-1',
            label: 'Community',
            properties: { heuristicLabel: 'payments', symbolCount: 2 },
          },
        },
        {
          type: 'node',
          data: {
            id: 'comm-2',
            label: 'Community',
            properties: { heuristicLabel: 'billing', symbolCount: 1 },
          },
        },
        { type: 'relationship', data: { type: 'CALLS', sourceId: 'send', targetId: 'bill' } },
        { type: 'relationship', data: { type: 'MEMBER_OF', sourceId: 'pay', targetId: 'comm-1' } },
        { type: 'relationship', data: { type: 'MEMBER_OF', sourceId: 'send', targetId: 'comm-1' } },
        { type: 'relationship', data: { type: 'MEMBER_OF', sourceId: 'bill', targetId: 'comm-2' } },
      ]);
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('grouped'));
  expect(await screen.findByText(/整图 · 5 节点/)).toBeTruthy();
  fireEvent.click(screen.getByText('按社区聚合'));
  // Two community super-nodes with engine names; only the cross-community
  // CALLS edge survives aggregation.
  expect(await screen.findByText('payments')).toBeTruthy();
  expect(screen.getByText('billing')).toBeTruthy();
  const canvas = screen.getByTestId('canvas');
  expect(canvas.querySelectorAll('svg circle').length).toBe(2);
  expect(canvas.querySelectorAll('svg line').length).toBe(1);
  fireEvent.click(screen.getByText('payments')); // drill into the community
  expect(await screen.findByText(/社区 payments/)).toBeTruthy();
  expect(screen.getByText('pay')).toBeTruthy();
  expect(screen.getByText('send')).toBeTruthy();
  expect(screen.queryByText('billing')).toBeNull();
  fireEvent.click(screen.getByText('返回聚合'));
  expect(await screen.findByText('billing')).toBeTruthy();
});

it('keeps large graphs incremental: search, expand, cap-aware counters', async () => {
  const fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/symbols/search')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        graphId: 'big',
        revision: big.revision,
        query: 'pay',
      });
      return Response.json({
        snapshot: big.revision,
        hasMore: false,
        items: [{ ...symbol, graphId: 'big', revision: big.revision }],
      });
    }
    if (url.endsWith('/neighbors')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        graphId: 'big',
        revision: big.revision,
        uid: 'pay',
      });
      return Response.json({
        snapshot: big.revision,
        anchor: { ...symbol, graphId: 'big', revision: big.revision },
        truncated: false,
        nextOffset: null,
        edges: [
          {
            type: 'CALLS',
            direction: 'out',
            confidence: 1,
            node: {
              ...symbol,
              graphId: 'big',
              revision: big.revision,
              id: 'send',
              name: 'send',
              filePath: 'send.ts',
            },
          },
        ],
      });
    }
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  expect(await screen.findByText(/大图（3000 节点）/)).toBeTruthy();
  fireEvent.change(await screen.findByPlaceholderText('符号名'), { target: { value: 'pay' } });
  fireEvent.click(screen.getByText('搜索符号'));
  fireEvent.click(await screen.findByText('pay'));
  expect(await screen.findByText(/邻域 · 2\/500 节点/)).toBeTruthy();
  expect(screen.getByTestId('canvas')).toBeTruthy();
});

it('aborts an in-flight load when another graph is selected', async () => {
  let releasePages!: (value: Response) => void;
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [small, big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.includes('/pages/0'))
      return new Promise<Response>((resolve) => {
        releasePages = resolve;
      });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('small'));
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/pages/0'), expect.anything()),
  );
  const last = fetch.mock.calls.at(-1) as [string, { signal: AbortSignal }];
  const firstSignal = last[1].signal;
  fireEvent.click(screen.getByText('big')); // switch while the pages hang
  expect(firstSignal.aborted).toBe(true);
  releasePages(Response.json([{ type: 'node', data: { id: 'pay', label: 'Method' } }]));
  await screen.findByText(/大图（3000 节点）/);
  expect(screen.queryByTestId('canvas')).toBeNull(); // stale small-graph pages never render
});

it('does not download dense graphs even when their node count is small', async () => {
  const dense = { ...small, name: 'dense', stats: { nodes: 2, edges: 8001 } };
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [dense], nextCursor: null });
    if (url.endsWith('/summary'))
      return Response.json({ snapshot: 's', graphs: [], labels: {}, relations: {} });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('dense'));
  expect((await screen.findByRole('status')).textContent).toMatch(/8001 边/);
  expect(screen.getByPlaceholderText('符号名')).toBeTruthy();
  expect(fetch.mock.calls.some(([url]) => url.includes('/pages/'))).toBe(false);
});

it('falls back to incremental browsing if published records exceed the stated budget', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [small] });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/communities'))
      return Response.json({
        snapshot: small.revision,
        hasMore: false,
        items: [{ graphId: 'small', revision: small.revision, id: 'comm-1', name: 'pricing' }],
      });
    if (url.includes('/pages/0'))
      return Response.json(
        Array.from({ length: 2001 }, (_, i) => ({
          type: 'node',
          data: { id: `n${i}`, label: 'Method' },
        })),
      );
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('small'));
  expect(await screen.findByText(/超过整图预算/)).toBeTruthy();
  expect(screen.queryByTestId('canvas')).toBeNull();
  expect(screen.getByPlaceholderText('符号名')).toBeTruthy();
  // The 413 fallback gets the same first screen as pre-flight incremental mode.
  expect(await screen.findByText(/社区 pricing/)).toBeTruthy();
});

it('rejects search results from a different graph revision', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big] });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/symbols/search'))
      return Response.json({ snapshot: small.revision, items: [symbol] });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  fireEvent.change(await screen.findByPlaceholderText('符号名'), { target: { value: 'pay' } });
  fireEvent.click(screen.getByText('搜索符号'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/图谱已更新/);
  expect(screen.queryByText('pay')).toBeNull();
});

it('rejects neighbor pages from a different graph revision', async () => {
  const fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/symbols/search'))
      return Response.json({
        snapshot: big.revision,
        hasMore: false,
        items: [{ ...symbol, graphId: 'big', revision: big.revision }],
      });
    if (url.endsWith('/neighbors')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        graphId: 'big',
        revision: big.revision,
        uid: 'pay',
        limit: 50,
      });
      return Response.json({
        snapshot: small.revision, // stale pin
        anchor: { ...symbol, graphId: 'big', revision: big.revision },
        truncated: false,
        nextOffset: null,
        edges: [
          {
            type: 'CALLS',
            direction: 'out',
            confidence: 1,
            node: {
              ...symbol,
              graphId: 'big',
              revision: big.revision,
              id: 'send',
              name: 'send',
            },
          },
        ],
      });
    }
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  fireEvent.change(await screen.findByPlaceholderText('符号名'), { target: { value: 'pay' } });
  fireEvent.click(screen.getByText('搜索符号'));
  fireEvent.click(await screen.findByText('pay'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/图谱已更新/);
  expect(screen.queryByTestId('canvas')).toBeNull();
  expect(screen.queryByText(/send/)).toBeNull();
});

it('drops the whole-graph view when the pinned revision is gone server-side', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [small], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.includes('/pages/0'))
      return Response.json({ error: 'Revision is no longer published' }, { status: 409 });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('small'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/图谱已更新/);
  expect(screen.queryByTestId('canvas')).toBeNull();
  expect(screen.queryByPlaceholderText('符号名')).toBeNull(); // no incremental fallback on 409
});

const hoodEdge = (name: string) => ({
  type: 'CALLS',
  direction: 'out' as const,
  confidence: 1,
  node: {
    ...symbol,
    graphId: 'big',
    revision: big.revision,
    id: name,
    name,
    filePath: name + '.ts',
  },
});

it('continues the directory and pinned search without mixing edited terms', async () => {
  const queries: Record<string, unknown>[] = [];
  boot(
    vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/graphs?')) {
        const cursor = new URL(url, location.href).searchParams.get('cursor');
        if (!cursor) return Response.json({ items: [small], nextCursor: 'small' });
        expect(cursor).toBe('small');
        return Response.json({ items: [big], nextCursor: null });
      }
      if (url.endsWith('/summary')) return summary();
      if (url.endsWith('/communities'))
        return Response.json({ snapshot: big.revision, items: [], hasMore: false });
      if (url.endsWith('/symbols/search')) {
        const body = JSON.parse(String(init?.body));
        queries.push(body);
        const id = body.offset ? 'payment' : 'pay';
        return Response.json({
          snapshot: big.revision,
          items: [{ ...symbol, id, name: id, graphId: 'big', revision: big.revision }],
          hasMore: !body.offset,
        });
      }
      throw new Error('unexpected ' + url);
    }),
  );
  fireEvent.click(await screen.findByText('加载更多图谱'));
  fireEvent.click(await screen.findByText('big'));
  expect(screen.getByText('small')).toBeTruthy();
  expect(screen.queryByText('加载更多图谱')).toBeNull();
  const input = await screen.findByPlaceholderText('符号名');
  fireEvent.change(input, { target: { value: 'pay' } });
  fireEvent.click(screen.getByText('搜索符号'));
  fireEvent.click(await screen.findByText('加载更多符号'));
  expect(await screen.findByText('payment')).toBeTruthy();
  expect(screen.getByText('pay')).toBeTruthy();
  expect(queries[1]).toMatchObject({
    graphId: 'big',
    revision: big.revision,
    query: 'pay',
    offset: 1,
  });
  expect(screen.queryByText('加载更多符号')).toBeNull();
  fireEvent.click(screen.getByText('搜索符号'));
  await screen.findByText('加载更多符号');
  fireEvent.change(input, { target: { value: 'ship' } });
  expect(screen.queryByText('加载更多符号')).toBeNull();
  expect(screen.queryByText('pay')).toBeNull();
});

it('pages neighbors with nextOffset when the first page is truncated', async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/symbols/search'))
      return Response.json({
        snapshot: big.revision,
        hasMore: false,
        items: [{ ...symbol, graphId: 'big', revision: big.revision }],
      });
    if (url.endsWith('/neighbors')) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const first = bodies.length === 1;
      return Response.json({
        snapshot: big.revision,
        anchor: { ...symbol, graphId: 'big', revision: big.revision },
        truncated: first,
        nextOffset: first ? 50 : null,
        edges: [hoodEdge(first ? 'send' : 'ship')],
      });
    }
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  fireEvent.change(await screen.findByPlaceholderText('符号名'), { target: { value: 'pay' } });
  fireEvent.click(screen.getByText('搜索符号'));
  fireEvent.click(await screen.findByText('pay'));
  expect(await screen.findByText(/→ CALLS · send/)).toBeTruthy();
  fireEvent.click(screen.getByText('加载更多邻域'));
  expect(await screen.findByText(/→ CALLS · ship/)).toBeTruthy();
  expect(screen.queryByText('加载更多邻域')).toBeNull();
  expect(bodies).toEqual([
    expect.objectContaining({ graphId: 'big', revision: big.revision, uid: 'pay', limit: 50 }),
    expect.objectContaining({
      graphId: 'big',
      revision: big.revision,
      uid: 'pay',
      offset: 50,
    }),
  ]);
});

it('draws expanded edges from the node they belong to', async () => {
  const fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/symbols/search'))
      return Response.json({
        snapshot: big.revision,
        hasMore: false,
        items: [{ ...symbol, graphId: 'big', revision: big.revision }],
      });
    if (url.endsWith('/neighbors')) {
      const body = JSON.parse(String(init?.body)) as { uid: string };
      return Response.json({
        snapshot: big.revision,
        anchor: {
          ...symbol,
          graphId: 'big',
          revision: big.revision,
          id: body.uid,
          name: body.uid,
        },
        truncated: false,
        nextOffset: null,
        edges: [hoodEdge(body.uid === 'pay' ? 'send' : 'ship')],
      });
    }
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  fireEvent.change(await screen.findByPlaceholderText('符号名'), { target: { value: 'pay' } });
  fireEvent.click(screen.getByText('搜索符号'));
  fireEvent.click(await screen.findByText('pay'));
  expect(await screen.findByText(/→ CALLS · send/)).toBeTruthy();
  fireEvent.click(screen.getByText(/→ CALLS · send/)); // expand the ring node
  await screen.findByText(/→ CALLS · ship/);
  const starts = [...document.querySelectorAll('svg line')].map(
    (line) => `${line.getAttribute('x1')},${line.getAttribute('y1')}`,
  );
  expect(starts).toContain('480,360'); // pay → send still starts at the anchor
  expect(starts).toContain('660,360'); // send → ship starts at send's position
});

it.each(['replace', 'expand'])(
  'keeps the cap notice in sync with the pending page: %s',
  async (action) => {
    const fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
      if (url.endsWith('/summary')) return summary();
      if (url.endsWith('/symbols/search'))
        return Response.json({
          snapshot: big.revision,
          hasMore: false,
          items: [{ ...symbol, graphId: 'big', revision: big.revision }],
        });
      if (url.endsWith('/neighbors')) {
        const body = JSON.parse(String(init?.body)) as { offset?: number; uid: string };
        if (body.uid === 'n0')
          return Response.json({
            snapshot: big.revision,
            anchor: hoodEdge('n0').node,
            truncated: false,
            nextOffset: null,
            edges: [hoodEdge('n1')],
          });
        const first = body.offset === undefined;
        return Response.json({
          snapshot: big.revision,
          anchor: { ...symbol, graphId: 'big', revision: big.revision },
          truncated: true, // both pages claim more follows
          nextOffset: first ? 50 : 100,
          edges: first
            ? Array.from({ length: 499 }, (_, i) => hoodEdge('n' + i))
            : [hoodEdge('over')],
        });
      }
      throw new Error('unexpected ' + url);
    });
    boot(fetch);
    fireEvent.click(await screen.findByText('big'));
    fireEvent.change(await screen.findByPlaceholderText('符号名'), { target: { value: 'pay' } });
    fireEvent.click(screen.getByText('搜索符号'));
    fireEvent.click(await screen.findByText('pay'));
    expect(await screen.findByText('加载更多邻域')).toBeTruthy();
    fireEvent.click(screen.getByText('加载更多邻域'));
    expect(await screen.findByText(/已达到画布节点上限/)).toBeTruthy();
    expect(screen.queryByText('加载更多邻域')).toBeNull(); // rejected page: no continuation
    expect(screen.queryByText(/→ CALLS · over/)).toBeNull();
    expect(screen.getByTestId('canvas').textContent).toContain('500/500');
    if (action === 'expand') {
      fireEvent.click(screen.getByText('→ CALLS · n0'));
      await waitFor(() => expect(screen.queryByText('在新画布打开此页')).toBeNull());
      expect(screen.queryByText(/已达到画布节点上限/)).toBeNull();
      return;
    }
    fireEvent.click(screen.getByText('显示更多已加载的边'));
    expect(screen.getByText('→ CALLS · n100')).toBeTruthy();
    fireEvent.click(screen.getByText('在新画布打开此页'));
    expect(await screen.findByText('→ CALLS · over')).toBeTruthy();
    expect(screen.getByTestId('canvas').textContent).toContain('2/500');
    expect(screen.getByText('加载更多邻域')).toBeTruthy();
    expect(screen.queryByText(/已达到画布节点上限/)).toBeNull();
  },
);

it('treats a missing nextOffset as terminal and warns about truncation', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/symbols/search'))
      return Response.json({
        snapshot: big.revision,
        hasMore: false,
        items: [{ ...symbol, graphId: 'big', revision: big.revision }],
      });
    if (url.endsWith('/neighbors'))
      // nextOffset omitted entirely — the JSON cast cannot promise the field.
      return Response.json({
        snapshot: big.revision,
        anchor: { ...symbol, graphId: 'big', revision: big.revision },
        truncated: true,
        edges: [hoodEdge('send')],
      });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  fireEvent.change(await screen.findByPlaceholderText('符号名'), { target: { value: 'pay' } });
  fireEvent.click(screen.getByText('搜索符号'));
  fireEvent.click(await screen.findByText('pay'));
  expect(await screen.findByText(/→ CALLS · send/)).toBeTruthy();
  expect(screen.queryByText('加载更多邻域')).toBeNull(); // undefined is not a continuation
  expect((await screen.findByRole('status')).textContent).toMatch(/截断/);
});

it('applies test-code and relation filters to expansions server-side', async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/symbols/search'))
      return Response.json({
        snapshot: big.revision,
        hasMore: false,
        items: [{ ...symbol, graphId: 'big', revision: big.revision }],
      });
    if (url.endsWith('/neighbors')) {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        snapshot: big.revision,
        anchor: { ...symbol, graphId: 'big', revision: big.revision },
        truncated: false,
        nextOffset: null,
        edges: [hoodEdge('send')],
      });
    }
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  // Relation options come from the summary's relation counters.
  const relationSelect = await screen.findByLabelText('关系类型');
  await waitFor(() => expect(relationSelect.textContent).toContain('CALLS'));
  expect(relationSelect.textContent).toContain('CONTAINS');
  fireEvent.change(await screen.findByPlaceholderText('符号名'), { target: { value: 'pay' } });
  fireEvent.click(screen.getByText('搜索符号'));
  fireEvent.click(await screen.findByText('pay'));
  expect(await screen.findByText(/→ CALLS · send/)).toBeTruthy();
  expect(bodies[0]).toMatchObject({ includeTests: false, uid: 'pay' }); // always explicit
  expect(bodies[0]).not.toHaveProperty('relationTypes');
  fireEvent.click(screen.getByLabelText('包含测试代码'));
  expect(await screen.findByText(/→ CALLS · send/)).toBeTruthy(); // canvas re-expanded
  expect(bodies[1]).toMatchObject({ includeTests: true, uid: 'pay' });
  fireEvent.change(screen.getByLabelText('关系类型'), { target: { value: 'CONTAINS' } });
  expect(await screen.findByText(/→ CALLS · send/)).toBeTruthy();
  expect(bodies[2]).toMatchObject({ includeTests: true, relationTypes: ['CONTAINS'] });
  expect(bodies).toHaveLength(3);
});

it('offers engine communities on the first screen and expands their members', async () => {
  const fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/communities')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        graphId: 'big',
        revision: big.revision,
        limit: 50,
      });
      return Response.json({
        snapshot: big.revision,
        hasMore: false,
        items: [
          {
            graphId: 'big',
            revision: big.revision,
            id: 'comm-1',
            name: 'payments',
            symbolCount: 12,
          },
        ],
      });
    }
    if (url.endsWith('/neighbors'))
      return Response.json({
        snapshot: big.revision,
        anchor: {
          graphId: 'big',
          revision: big.revision,
          id: 'comm-1',
          name: 'payments',
          kind: 'Community',
        },
        truncated: false,
        nextOffset: null,
        edges: [
          {
            type: 'MEMBER_OF',
            direction: 'in',
            confidence: 1,
            node: {
              ...symbol,
              graphId: 'big',
              revision: big.revision,
              id: 'delivery',
              name: 'delivery',
            },
          },
        ],
      });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  fireEvent.click(await screen.findByText(/payments · 12/));
  expect(await screen.findByText(/← MEMBER_OF · delivery/)).toBeTruthy();
  expect(screen.getByTestId('canvas')).toBeTruthy();
});

it('shows every loaded community and continues on the pinned revision', async () => {
  const offsets: number[] = [];
  boot(
    vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/graphs?')) return Response.json({ items: [big] });
      if (url.endsWith('/summary')) return summary();
      if (url.endsWith('/communities')) {
        const { offset = 0, revision } = JSON.parse(String(init?.body));
        offsets.push(offset);
        return Response.json({
          snapshot: revision,
          hasMore: offset === 0,
          items: Array.from({ length: offset ? 1 : 25 }, (_, i) => ({
            graphId: 'big',
            revision,
            id: `c${i + offset}`,
            name: `group-${i + offset}`,
          })),
        });
      }
      throw new Error('unexpected ' + url);
    }),
  );
  fireEvent.click(await screen.findByText('big'));
  expect(await screen.findByText('社区 group-24')).toBeTruthy();
  fireEvent.click(screen.getByText('加载更多社区'));
  expect(await screen.findByText('社区 group-25')).toBeTruthy();
  expect(screen.getByText('社区 group-0')).toBeTruthy();
  expect(offsets).toEqual([0, 25]);
  expect(screen.queryByText('加载更多社区')).toBeNull();
});

it('drops community listings from a different graph revision', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [big], nextCursor: null });
    if (url.endsWith('/summary')) return summary();
    if (url.endsWith('/communities'))
      return Response.json({
        snapshot: small.revision,
        hasMore: false,
        items: [{ graphId: 'small', revision: small.revision, id: 'comm-1', name: 'payments' }],
      });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/communities'), expect.anything()),
  );
  expect(screen.queryByText(/payments/)).toBeNull();
});

it('keeps oversized maps in local exploration without downloading graph pages', async () => {
  const graph = { ...big, stats: { nodes: 100000, edges: 500001 } };
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph], nextCursor: null });
    if (url.includes('/communities')) return Response.json({ snapshot: big.revision, items: [] });
    return summary();
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('big'));
  const button = await screen.findByRole('button', { name: '加载全图' });
  expect(button.hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('搜索符号')).toBeTruthy();
  expect(fetch.mock.calls.some(([url]) => url.includes('/pages/'))).toBe(false);
});

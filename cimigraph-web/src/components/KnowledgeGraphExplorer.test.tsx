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
    snapshot: 's1',
    graphs: [
      { graphId: 'small', revision: small.revision, nodes: 2, edges: 1 },
      { graphId: 'big', revision: big.revision, nodes: 3000, edges: 10 },
    ],
    labels: { Method: 3002 },
    relations: { CALLS: 11 },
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

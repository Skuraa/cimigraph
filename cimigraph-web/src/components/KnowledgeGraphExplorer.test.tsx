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
    if (url.endsWith('/symbols/search'))
      return Response.json({
        snapshot: 's1',
        hasMore: false,
        items: [{ ...symbol, graphId: 'big' }],
      });
    if (url.endsWith('/neighbors')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ graphId: 'big', uid: 'pay' });
      return Response.json({
        snapshot: 's1',
        anchor: { ...symbol, graphId: 'big' },
        truncated: false,
        edges: [
          {
            type: 'CALLS',
            direction: 'out',
            confidence: 1,
            node: { ...symbol, id: 'send', name: 'send', filePath: 'send.ts' },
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

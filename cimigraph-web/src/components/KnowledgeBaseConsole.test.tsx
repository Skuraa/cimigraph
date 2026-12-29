import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { KnowledgeBaseConsole } from './KnowledgeBaseConsole';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'zh-CN' } }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const graph = {
  knowledgeBaseId: 'shop',
  graphId: 'orders',
  revision: '11111111-1111-4111-8111-111111111111',
  name: 'orders',
  lastCommit: 'abc',
  indexedAt: '2026-12-29T00:00:00.000Z',
  stats: { nodes: 3, edges: 2 },
  pages: 1,
};
const running = {
  jobId: 'j1',
  knowledgeBaseId: 'shop',
  graphId: 'orders',
  requestId: 'r1',
  full: false,
  status: 'running',
  stage: 'analyze',
  progress: 40,
  attempts: 1,
  createdAt: '2026-12-29T00:00:00.000Z',
} as const;

function boot(fetch: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetch);
  render(<KnowledgeBaseConsole />);
  fireEvent.change(screen.getByLabelText('知识库 ID'), { target: { value: 'shop' } });
  fireEvent.click(screen.getByText('加载'));
}

it('submits refreshes through the unified contract using the stored source', async () => {
  const fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph], nextCursor: null });
    if (url.endsWith('/index-jobs?limit=50'))
      return Response.json({ items: [running], maxRunning: 2, maxQueued: 100 });
    if (url.endsWith('/index-source'))
      return Response.json({
        knowledgeBaseId: 'shop',
        graphId: 'orders',
        gitUrl: 'https://code.example.org/orders.git',
        branch: 'main',
        sourceId: 's1',
      });
    if (url.endsWith('/index-jobs') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({
        gitUrl: 'https://code.example.org/orders.git',
        branch: 'main',
      });
      expect(body.requestId).toMatch(/^web-orders-/);
      return Response.json({ ...running, jobId: 'j2', status: 'queued', progress: 0 });
    }
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('刷新'));
  expect(await screen.findByText(/已提交任务 j2/)).toBeTruthy();
  const submitted = fetch.mock.calls.find(
    ([url, init]) => url.endsWith('/index-jobs') && init?.method === 'POST',
  );
  expect(submitted?.[0]).toBe('/api/v1/knowledge-bases/shop/graphs/orders/index-jobs');
  expect(screen.getByText(/running · 40%/)).toBeTruthy();
});

it('marks graphs read-only when the token lacks index authority', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph], nextCursor: null });
    if (url.endsWith('/index-jobs?limit=50'))
      return Response.json({ items: [running], maxRunning: 2, maxQueued: 100 });
    if (url.endsWith('/index-source'))
      return Response.json({ error: 'forbidden' }, { status: 403 });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  expect(await screen.findByText('只读')).toBeTruthy();
  expect(screen.queryByText('刷新')).toBeNull();
});

it('cancels a running task and streams its terminal state', async () => {
  const fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph], nextCursor: null });
    if (url.endsWith('/index-jobs?limit=50'))
      return Response.json({ items: [running], maxRunning: 2, maxQueued: 100 });
    if (url.endsWith('/index-source')) return Response.json({ error: 'none' }, { status: 404 });
    if (url.endsWith('/cancel'))
      return Response.json({ ...running, status: 'cancelled', stage: 'cancelled' });
    if (url.endsWith('/events'))
      // Stays open without events: the cancel endpoint itself moves the task
      // to its terminal state, which must also release this connection.
      return new Response(new ReadableStream({ start() {} }), {
        headers: { 'content-type': 'text/event-stream' },
        signal: init?.signal,
      });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText(/j1/)); // select → opens the stream
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/events'), expect.anything()),
  );
  fireEvent.click(screen.getByText('取消'));
  await screen.findByText(/cancelled · 40%/);
  // The stream connection is released once the task is terminal.
  await waitFor(() => {
    const call = fetch.mock.calls.find(([url]) => url.endsWith('/events'));
    expect((call?.[1] as RequestInit | undefined)?.signal?.aborted).toBe(true);
  });
});

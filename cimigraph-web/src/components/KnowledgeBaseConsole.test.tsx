import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
      expect(new Headers(init.headers).get('If-Match')).toBe('"s1"');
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

it('keeps graphs visible when the gateway denies the index task list', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph], nextCursor: null });
    if (url.endsWith('/index-jobs?limit=50'))
      return Response.json({ error: 'Index access required' }, { status: 403 });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  expect(await screen.findByText('只读')).toBeTruthy();
  expect(screen.getByText('orders')).toBeTruthy();
  expect(screen.queryByText('刷新')).toBeNull();
  expect(fetch.mock.calls.map(([url]) => url).some((url) => url.endsWith('/index-source'))).toBe(
    false,
  );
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

it('clears the old scope and ignores an in-flight mutation on token change', async () => {
  let finishCancel!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finishCancel = resolve;
  });
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph], nextCursor: null });
    if (url.endsWith('/index-jobs?limit=50')) return Response.json({ items: [running] });
    if (url.endsWith('/index-source')) return Response.json({}, { status: 404 });
    if (url.endsWith('/cancel')) return pending;
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('取消'));
  const cancel = fetch.mock.calls.find(([url]) => url.endsWith('/cancel'));
  fireEvent.change(screen.getByLabelText('访问令牌（平台签发）'), { target: { value: 'new' } });
  await act(async () => finishCancel(Response.json({ ...running, status: 'cancelled' })));
  expect((cancel?.[1] as RequestInit | undefined)?.signal?.aborted).toBe(true);
  expect(screen.queryByText('orders')).toBeNull();
  expect(screen.queryByText(/j1/)).toBeNull();
});

it('retries transient polling failures without letting an old poll overwrite cancellation', async () => {
  vi.useFakeTimers();
  let finishPoll!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finishPoll = resolve;
  });
  let lists = 0;
  const second = { ...running, jobId: 'j2', progress: 17 };
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph], nextCursor: null });
    if (url.endsWith('/index-jobs?limit=50')) {
      lists++;
      if (lists === 2) return Response.json({}, { status: 503 });
      if (lists === 3) return pending;
      return Response.json({ items: [running, second] });
    }
    if (url.endsWith('/index-source')) return Response.json({}, { status: 404 });
    if (url.endsWith('/cancel')) return Response.json({ ...running, status: 'cancelled' });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  await act(async () => {});
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(lists).toBe(3);
  await act(async () => fireEvent.click(screen.getAllByText('取消')[0]));
  expect(screen.getByText(/cancelled · 40%/)).toBeTruthy();
  await act(async () =>
    finishPoll(
      Response.json({ items: [running, { ...second, status: 'succeeded', progress: 100 }] }),
    ),
  );
  expect(screen.getByText(/cancelled · 40%/)).toBeTruthy();
  expect(screen.queryByText(/running · 40%/)).toBeNull();
  expect(screen.getByText(/succeeded · 100%/)).toBeTruthy();
});

it('does not submit a refresh after the platform unbinds the displayed source', async () => {
  let sources = 0;
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph], nextCursor: null });
    if (url.endsWith('/index-jobs?limit=50')) return Response.json({ items: [] });
    if (url.endsWith('/index-source') && ++sources === 1)
      return Response.json({
        graphId: 'orders',
        sourceId: 'binding-a',
        gitUrl: 'https://git.example.test/orders',
        branch: 'main',
      });
    if (url.endsWith('/index-source')) return Response.json({}, { status: 404 });
    if (url.endsWith('/index-jobs')) return Response.json({ ...running, status: 'queued' });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('刷新'));
  await waitFor(() => expect(screen.queryByText('刷新')).toBeNull());
  expect(sources).toBe(2);
  expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it('never treats a graph named constructor as having a source', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?'))
      return Response.json({ items: [{ ...graph, graphId: 'constructor' }] });
    if (url.endsWith('/index-jobs?limit=50')) return Response.json({ items: [] });
    return Response.json({}, { status: 404 });
  });
  boot(fetch);
  await screen.findByText('orders');
  expect(screen.queryByText('刷新')).toBeNull();
});

it('ignores an old task-list denial after loading a new token', async () => {
  let finishOld!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finishOld = resolve;
  });
  const fetch = vi.fn().mockImplementation((url: string, init: RequestInit) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph], nextCursor: null });
    if (url.endsWith('/index-jobs?limit=50'))
      return new Headers(init.headers).has('Authorization')
        ? Response.json({ items: [running] })
        : pending;
    if (url.endsWith('/index-source')) return Response.json({}, { status: 404 });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  await screen.findByText('orders');
  fireEvent.change(screen.getByLabelText('访问令牌（平台签发）'), { target: { value: 'new' } });
  fireEvent.click(screen.getByText('加载'));
  await screen.findByText(/running · 40%/);
  await act(async () => finishOld(Response.json({}, { status: 403 })));
  expect(screen.queryByText('只读')).toBeNull();
  expect(screen.getByText(/running · 40%/)).toBeTruthy();
});

it('allows task cancellation while graph source discovery is still pending', async () => {
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph] });
    if (url.endsWith('/index-jobs?limit=50')) return Response.json({ items: [running] });
    if (url.endsWith('/index-source')) return new Promise(() => {});
    if (url.endsWith('/cancel')) return Response.json({ ...running, status: 'cancelled' });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  const cancel = await screen.findByText('取消');
  expect((cancel as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(cancel);
  expect(await screen.findByText(/cancelled · 40%/)).toBeTruthy();
});

it('keeps terminal SSE status when an older mutation response arrives later', async () => {
  let send!: (chunk: Uint8Array) => void;
  const events = new ReadableStream<Uint8Array>({
    start(ctrl) {
      send = (chunk) => ctrl.enqueue(chunk);
    },
  });
  let finishCancel!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finishCancel = resolve;
  });
  const fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/graphs?')) return Response.json({ items: [graph] });
    if (url.endsWith('/index-jobs?limit=50')) return Response.json({ items: [running] });
    if (url.endsWith('/index-source')) return Response.json({}, { status: 404 });
    if (url.endsWith('/cancel')) return pending;
    if (url.endsWith('/events'))
      return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
    throw new Error('unexpected ' + url);
  });
  boot(fetch);
  fireEvent.click(await screen.findByText('j1'));
  fireEvent.click(screen.getByText('取消'));
  await act(async () =>
    send(
      new TextEncoder().encode(`data: ${JSON.stringify({ ...running, status: 'cancelled' })}\n\n`),
    ),
  );
  await screen.findByText(/cancelled · 40%/);
  await act(async () => finishCancel(Response.json(running)));
  expect(screen.queryByText('取消')).toBeNull();
  expect(screen.getByText(/cancelled · 40%/)).toBeTruthy();
});

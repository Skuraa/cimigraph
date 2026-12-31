import { afterEach, expect, it, vi } from 'vitest';
import {
  createKnowledgeBaseClient,
  exportPublishedGraphNdjson,
  loadPublishedGraph,
  refreshRequestId,
  streamIndexJobEvents,
  type IndexJob,
  type PublishedGraph,
} from './knowledge-base-client';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('uses only the local knowledge base route and does not follow redirects', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
  vi.stubGlobal('fetch', fetch);
  const client = createKnowledgeBaseClient(' shop ', ' sample-token ');
  await client.listGraphs('pricing.1');
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('/api/v1/knowledge-bases/shop/graphs?limit=50&cursor=pricing.1');
  expect(init.redirect).toBe('error');
  expect(init.headers.get('Authorization')).toBe('Bearer sample-token');
  expect(() => createKnowledgeBaseClient('../other', 'never-send')).toThrow('Invalid identifier');
  expect(() => client.getGraph('pricing/../../other')).toThrow('Invalid identifier');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('pins all graph pages to the same revision and stops on a refresh conflict', async () => {
  const node = { type: 'node', data: { id: 'pay', label: 'Method' } };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json([node]))
    .mockResolvedValueOnce(Response.json({ error: 'Graph changed' }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  const pages = createKnowledgeBaseClient('shop').graphPages({
    graphId: 'orders',
    revision: 'r1',
    pages: 3,
  });
  await expect(pages.next()).resolves.toEqual({ value: [node], done: false });
  await expect(pages.next()).rejects.toMatchObject({ status: 409 });
  await expect(pages.next()).resolves.toMatchObject({ done: true });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/knowledge-bases/shop/graphs/orders/pages/0?revision=r1',
    '/api/v1/knowledge-bases/shop/graphs/orders/pages/1?revision=r1',
  ]);
});

it('rejects HTML fallbacks and preserves server status codes', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response('<html>UI</html>', { headers: { 'Content-Type': 'text/html' } }),
    )
    .mockResolvedValueOnce(Response.json({}, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const client = createKnowledgeBaseClient('shop');
  await expect(client.getGraph('orders')).rejects.toMatchObject({ status: 502 });
  await expect(client.searchSymbols({ query: 'pay' })).rejects.toMatchObject({ status: 403 });
});

it('drops a delayed result even if the transport ignores abort', async () => {
  let complete!: (response: Response) => void;
  const fetch = vi.fn().mockReturnValue(
    new Promise<Response>((resolve) => {
      complete = resolve;
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  const request = createKnowledgeBaseClient('shop').searchSymbols(
    { query: 'pay' },
    controller.signal,
  );
  controller.abort();
  complete(Response.json({ items: [] }));
  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch.mock.calls[0][1].signal).toBe(controller.signal);
});

const graph: PublishedGraph = {
  knowledgeBaseId: 'shop',
  graphId: 'orders',
  revision: 'r1',
  name: 'orders',
  lastCommit: 'abc123',
  indexedAt: '2026-12-29T00:00:00.000Z',
  stats: { nodes: 2, edges: 2 },
  pages: 2,
};

function graphPagesFetch() {
  return vi
    .fn()
    .mockResolvedValueOnce(
      Response.json([
        { type: 'node', data: { id: 'pay', label: 'Method', properties: { name: 'pay' } } },
        { type: 'node', data: { id: 'send', label: 'Method' } },
        { type: 'relationship', data: { type: 'CALLS', sourceId: 'pay', targetId: 'send' } },
      ]),
    )
    .mockResolvedValueOnce(
      Response.json([
        {
          type: 'relationship',
          data: {
            type: 'CALLS',
            sourceId: 'pay',
            targetId: 'send',
            confidence: 0.5,
            reason: 'static',
          },
        },
      ]),
    );
}

it('assembles published pages into store-shaped nodes and relationships', async () => {
  vi.stubGlobal('fetch', graphPagesFetch());
  const progress: Array<[number, number | null]> = [];
  const data = await loadPublishedGraph(createKnowledgeBaseClient('shop'), graph, {
    onProgress: (loaded, total) => progress.push([loaded, total]),
  });
  expect(data.nodes).toEqual([
    { id: 'pay', label: 'Method', properties: { name: 'pay' } },
    { id: 'send', label: 'Method', properties: {} },
  ]);
  expect(data.relationships.map((r) => [r.id, r.confidence, r.reason])).toEqual([
    ['CALLS:pay:send:0', 1, ''],
    ['CALLS:pay:send:1', 0.5, 'static'],
  ]);
  expect(progress).toEqual([
    [3, 4],
    [4, 4],
  ]);
});

it('aborts assembly between pages and enforces the record ceiling', async () => {
  vi.stubGlobal('fetch', graphPagesFetch());
  const controller = new AbortController();
  const pending = loadPublishedGraph(createKnowledgeBaseClient('shop'), graph, {
    signal: controller.signal,
  });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

  vi.stubGlobal('fetch', graphPagesFetch());
  await expect(
    loadPublishedGraph(createKnowledgeBaseClient('shop'), graph, { maxRecords: 2 }),
  ).rejects.toMatchObject({ status: 413 });
});

it('exports the same NDJSON record stream the local API emits', async () => {
  vi.stubGlobal('fetch', graphPagesFetch());
  const text = await exportPublishedGraphNdjson(createKnowledgeBaseClient('shop'), graph);
  expect(text.split('\n')).toEqual([
    '{"type":"node","data":{"id":"pay","label":"Method","properties":{"name":"pay"}}}',
    '{"type":"node","data":{"id":"send","label":"Method"}}',
    '{"type":"relationship","data":{"type":"CALLS","sourceId":"pay","targetId":"send"}}',
    '{"type":"relationship","data":{"type":"CALLS","sourceId":"pay","targetId":"send","confidence":0.5,"reason":"static"}}',
  ]);
});

it('targets every projection traversal at its own route', async () => {
  const fetch = vi
    .fn()
    .mockImplementation(() => Response.json({ snapshot: 's', target: {}, byDepth: {} }));
  vi.stubGlobal('fetch', fetch);
  const client = createKnowledgeBaseClient('shop');
  await client.callers({ graphId: 'orders', targetUid: 'pay' });
  await client.callees({ graphId: 'orders', targetUid: 'pay' });
  await client.context({ graphId: 'orders', targetUid: 'pay' });
  await client.trace({ graphId: 'orders', fromUid: 'pay', to: 'send' });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(
    ['/callers', '/callees', '/context', '/trace'].map((op) => '/api/v1/knowledge-bases/shop' + op),
  );
  expect(fetch.mock.calls.every(([, init]) => init.method === 'POST')).toBe(true);
});

it('fetches a summary and one-hop neighbourhood from their own routes', async () => {
  const fetch = vi.fn().mockImplementation(() => Response.json({ snapshot: 's' }));
  vi.stubGlobal('fetch', fetch);
  const client = createKnowledgeBaseClient('shop');
  await client.summary();
  await client.neighbors({
    graphId: 'orders',
    uid: 'pay',
    relationTypes: ['CALLS'],
    offset: 10,
    snapshot: 's',
  });
  expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(String(init.body))])).toEqual([
    ['/api/v1/knowledge-bases/shop/summary', {}],
    [
      '/api/v1/knowledge-bases/shop/neighbors',
      { graphId: 'orders', uid: 'pay', relationTypes: ['CALLS'], offset: 10, snapshot: 's' },
    ],
  ]);
});

it('drives index tasks through the parser routes with index authority', async () => {
  const fetch = vi.fn().mockImplementation(() => Response.json({ jobId: 'j1', status: 'queued' }));
  vi.stubGlobal('fetch', fetch);
  const client = createKnowledgeBaseClient('shop');
  await client.listIndexJobs({ graphId: 'orders' });
  await client.getIndexJob('j1');
  const id = refreshRequestId('orders');
  expect(id).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/);
  await client.submitIndexJob({
    graphId: 'orders',
    requestId: id,
    gitUrl: 'https://code.example.org/orders.git',
    branch: 'main',
  });
  await client.getIndexSource('orders');
  await client.cancelIndexJob('j1');
  await client.retryIndexJob('j1');
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    ['/api/v1/knowledge-bases/shop/graphs/orders/index-jobs?limit=50', 'GET'],
    ['/api/v1/knowledge-bases/shop/index-jobs/j1', 'GET'],
    ['/api/v1/knowledge-bases/shop/graphs/orders/index-jobs', 'POST'],
    ['/api/v1/knowledge-bases/shop/graphs/orders/index-source', 'GET'],
    ['/api/v1/knowledge-bases/shop/index-jobs/j1/cancel', 'POST'],
    ['/api/v1/knowledge-bases/shop/index-jobs/j1/retry', 'POST'],
  ]);
});

it('preserves refresh id uniqueness even for a maximum-length graph id', () => {
  const graphId = 'g'.repeat(128);
  const ids = Array.from({ length: 20 }, () => refreshRequestId(graphId));
  expect(ids.every((id) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(id))).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
});

function eventStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

it('streams task progress events and resumes from the last event id', async () => {
  const queued = {
    jobId: 'j1',
    status: 'queued',
    progress: 0,
  } satisfies Partial<IndexJob> as IndexJob;
  const done = {
    jobId: 'j1',
    status: 'succeeded',
    progress: 100,
  } satisfies Partial<IndexJob> as IndexJob;
  const fetch = vi.fn().mockImplementation(
    (_url: string, init?: RequestInit) =>
      new Response(
        eventStream([
          `id: 0\ndata: ${JSON.stringify(queued)}\n\n`,
          `id: 100\ndata: ${JSON.stringify(done)}\n\n`,
        ]),
        {
          headers: { 'content-type': 'text/event-stream' },
          signal: init?.signal,
        },
      ),
  );
  vi.stubGlobal('fetch', fetch);
  const seen: IndexJob[] = [];
  const controller = await streamIndexJobEvents('shop', 'j1', 'tok', (job) => seen.push(job), {
    lastEventId: '0',
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(seen.map((j) => j.status)).toEqual(['queued', 'succeeded']);
  expect(fetch.mock.calls[0][1].headers['Last-Event-ID']).toBe('0');
  expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer tok');
  controller.abort();
  await expect(
    streamIndexJobEvents('shop', 'j1', '', () => {}, { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

it('requests the overall stream scope only when asked for it', async () => {
  const graphDone = {
    jobId: 'j1',
    status: 'running', // overall still running while search builds
    graphStatus: 'succeeded',
    progress: 100,
  } satisfies Partial<IndexJob> as IndexJob;
  const fetch = vi.fn().mockImplementation(
    (_url: string, init?: RequestInit) =>
      new Response(
        eventStream([`data: ${JSON.stringify(graphDone)}\n\n`]),
        {
          headers: { 'content-type': 'text/event-stream' },
          signal: init?.signal,
        },
      ),
  );
  vi.stubGlobal('fetch', fetch);
  const seen: IndexJob[] = [];
  const controller = await streamIndexJobEvents('shop', 'j1', 'tok', (job) => seen.push(job), {
    scope: 'overall',
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(seen.map((j) => j.status)).toEqual(['running']);
  // The default scope keeps the bare path; overall opts in explicitly.
  expect(fetch.mock.calls[0][0]).toContain('/events?scope=overall');
  controller.abort();
  const bare = await streamIndexJobEvents('shop', 'j1', 'tok', () => {});
  expect(fetch.mock.calls[1][0]).not.toContain('?scope');
  bare.abort();
});

it('reconnects a dropped stream from the last event id and stops at terminal', async () => {
  vi.useFakeTimers();
  const running = {
    jobId: 'j1',
    status: 'running',
    progress: 10,
  } satisfies Partial<IndexJob> as IndexJob;
  const done = {
    jobId: 'j1',
    status: 'succeeded',
    progress: 100,
  } satisfies Partial<IndexJob> as IndexJob;
  const fetch = vi.fn().mockImplementation(
    (_url: string, init?: RequestInit) =>
      new Response(
        eventStream(
          fetch.mock.calls.length === 1
            ? [`id: 10\ndata: ${JSON.stringify(running)}\n\n`] // drops mid-task
            : [`id: 100\ndata: ${JSON.stringify(done)}\n\n`],
        ),
        {
          headers: { 'content-type': 'text/event-stream' },
          signal: init?.signal,
        },
      ),
  );
  vi.stubGlobal('fetch', fetch);
  const seen: IndexJob[] = [];
  const controller = await streamIndexJobEvents('shop', 'j1', 'tok', (job) => seen.push(job));
  await vi.advanceTimersByTimeAsync(20);
  expect(seen.map((j) => j.status)).toEqual(['running']);
  await vi.advanceTimersByTimeAsync(2000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][1].headers['Last-Event-ID']).toBe('10');
  expect(seen.map((j) => j.status)).toEqual(['running', 'succeeded']);
  await vi.advanceTimersByTimeAsync(30000);
  expect(fetch).toHaveBeenCalledTimes(2); // the terminal event ends resubscription
  controller.abort();
});

it('stops reconnecting when the subscriber aborts during the backoff', async () => {
  vi.useFakeTimers();
  const running = {
    jobId: 'j1',
    status: 'running',
    progress: 10,
  } satisfies Partial<IndexJob> as IndexJob;
  const fetch = vi.fn().mockImplementation(
    (_url: string, init?: RequestInit) =>
      new Response(eventStream([`id: 10\ndata: ${JSON.stringify(running)}\n\n`]), {
        headers: { 'content-type': 'text/event-stream' },
        signal: init?.signal,
      }),
  );
  vi.stubGlobal('fetch', fetch);
  const controller = await streamIndexJobEvents('shop', 'j1', 'tok', () => {});
  await vi.advanceTimersByTimeAsync(20);
  controller.abort();
  await vi.advanceTimersByTimeAsync(10000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

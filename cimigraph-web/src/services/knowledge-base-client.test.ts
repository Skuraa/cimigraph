import { afterEach, expect, it, vi } from 'vitest';
import { createKnowledgeBaseClient } from './knowledge-base-client';

afterEach(() => vi.unstubAllGlobals());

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

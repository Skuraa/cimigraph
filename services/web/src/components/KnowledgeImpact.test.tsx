import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { KnowledgeImpact } from './KnowledgeImpact';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'zh-CN' } }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('pins the selected implementation, pages a snapshot and handles a stale version', async () => {
  const target = {
    graphId: 'pricing',
    id: 'method-1',
    revision: 'rev1',
    name: 'discount',
    className: 'Pricing',
    kind: 'Method',
    filePath: 'prices.ts',
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ items: [target, { ...target, id: 'method-2', className: 'Freight' }] }),
    )
    .mockResolvedValueOnce(
      Response.json({
        target,
        snapshot: 'snap',
        hasMore: true,
        byDepth: {
          1: [{ ...target, name: 'pay' }],
        },
        directCount: 1,
        indirectCount: 0,
        impactedCount: 1,
        fileCount: 1,
      }),
    )
    .mockResolvedValueOnce(Response.json({}, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  render(<KnowledgeImpact />);
  fireEvent.change(screen.getByLabelText('知识库 ID'), { target: { value: 'shop' } });
  fireEvent.change(screen.getByLabelText('方法名'), { target: { value: 'discount' } });
  fireEvent.click(screen.getByText('搜索'));
  fireEvent.click(await screen.findByText('Pricing.discount'));
  await screen.findByText('Pricing.pay');
  expect(fetch.mock.calls[0][0]).toBe('/api/v1/knowledge-bases/shop/symbols/search');
  expect(fetch.mock.calls[1][0]).toBe('/api/v1/knowledge-bases/shop/impact');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({
    graphId: 'pricing',
    targetUid: 'method-1',
    revision: 'rev1',
  });
  fireEvent.click(screen.getByText('下一页'));
  expect((await screen.findByRole('alert')).textContent).toContain('重新搜索');
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toMatchObject({ offset: 20, snapshot: 'snap' });
  expect(screen.queryByText('Pricing.pay')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(3);
});

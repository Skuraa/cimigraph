import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphExplorer } from '../../src/components/GraphExplorer';
import { pageRequest } from '../../src/lib/graph-explorer';
import { runQuery } from '../../src/services/backend-client';
import i18n, { i18nReady } from '../../src/i18n';

vi.mock('../../src/services/backend-client', () => ({ runQuery: vi.fn() }));
const query = vi.mocked(runQuery);
const repo = '/workspace/group-b/reels';
const symbol = (name: string) => ({ id: 'Function:' + name, name, path: 'src/index.ts', line: 22 });
const groups = Array.from({ length: 13 }, (_, i) => ({
  id: 'g' + i,
  name: 'Group ' + i,
  size: 34,
}));

describe('large graph explorer', () => {
  beforeEach(async () => {
    await i18nReady;
    await i18n.changeLanguage('en');
    query.mockReset();
  });
  afterEach(cleanup);

  it('binds text and ID values and limits each page in the database', () => {
    const text = "customer's orders";
    const search = pageRequest({ type: 'search', text }, 3);
    expect(search.cypher).toContain('SKIP $skip LIMIT $limit');
    expect(search.cypher).not.toContain(text);
    expect(search.params).toEqual({ skip: 36, limit: 13, text });
    for (const type of ['callers', 'callees'] as const) {
      const q = pageRequest({ type, id: 'foo/bar#2' }, 2);
      expect(q.cypher).not.toContain('foo/bar#2');
      expect(q.params).toEqual({ skip: 10, limit: 6, id: 'foo/bar#2' });
    }
  });

  it('preserves the exact repository and directory page when navigating back', async () => {
    query
      .mockResolvedValueOnce(groups)
      .mockResolvedValueOnce([groups[12]])
      .mockResolvedValueOnce([symbol('checkout')])
      .mockResolvedValueOnce([groups[12]]);
    render(<GraphExplorer repo={repo} close={vi.fn()} />);
    await screen.findByText('Group 0');
    expect(screen.queryByText('Group 12')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.click(await screen.findByText('Group 12'));
    await screen.findByText('checkout');
    expect(query.mock.calls[2][2]?.params?.id).toBe('g12');
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    await screen.findByText('Group 12');
    expect(query.mock.calls[3][2]?.params?.skip).toBe(12);
    expect(query.mock.calls.every(([, scope]) => scope === repo)).toBe(true);
  });

  it('loads only five neighbors per direction and allows continuing from either side', async () => {
    const neighbors = (prefix: string) => Array.from({ length: 6 }, (_, i) => symbol(prefix + i));
    query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([symbol('pay')])
      .mockResolvedValueOnce(neighbors('caller'))
      .mockResolvedValueOnce(neighbors('callee'))
      .mockResolvedValue([]);
    render(<GraphExplorer repo={repo} close={vi.fn()} />);
    await screen.findByText('No matches');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'pay' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search symbols' }));
    fireEvent.click(await screen.findByText('pay'));
    await screen.findByText('caller4');
    await screen.findByText('callee4');
    expect(screen.queryByText('caller5')).toBeNull();
    expect(screen.queryByText('callee5')).toBeNull();
    fireEvent.click(screen.getByText('callee1'));
    await screen.findAllByText('No matches');
    expect(query.mock.calls.slice(-2).map(([, , opts]) => opts?.params?.id)).toEqual([
      'Function:callee1',
      'Function:callee1',
    ]);
  });

  it('cancels abandoned requests and ignores late responses after switching repository', async () => {
    let complete!: (rows: typeof groups) => void;
    query
      .mockReturnValueOnce(
        new Promise((resolve) => {
          complete = resolve;
        }),
      )
      .mockResolvedValueOnce([]);
    const { rerender } = render(<GraphExplorer repo={repo} close={vi.fn()} />);
    const signal = query.mock.calls[0][2]?.signal;
    rerender(<GraphExplorer repo="/other/reels" close={vi.fn()} />);
    await screen.findByText('No matches');
    expect(signal?.aborted).toBe(true);
    await act(async () => complete(groups));
    expect(screen.queryByText('Group 0')).toBeNull();
  });

  it('retries failed queries without loading the full graph', async () => {
    query.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(groups);
    const close = vi.fn();
    render(<GraphExplorer repo={repo} close={close} />);
    fireEvent.click(await screen.findByText('Retry'));
    await screen.findByText('Group 0');
    expect(query.mock.calls[0][0]).toBe(query.mock.calls[1][0]);
    fireEvent.click(screen.getByRole('button', { name: 'Close lightweight graph' }));
    expect(close).toHaveBeenCalledOnce();
  });
});

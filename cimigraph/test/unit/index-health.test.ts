import { it, expect } from 'vitest';
import { writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { indexHealth, poolPlan } from '../../src/cli/index-health.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
const pool = createTempDirPool('index-health-');
it('accounts for all writers sharing the memory limit', () => {
  expect(poolPlan(1024 ** 3, 400 * 1024 ** 2, 2)).toMatchObject({
    overBudget: true,
    suggestedMaxBytes: 256 * 1024 ** 2,
  });
  expect(() => poolPlan(1, 1, 0)).toThrow();
});
it('never takes over a guard or removes live index files', async () => {
  const dir = pool.dir();
  for (const file of ['lbug', 'lbug.wal', 'lbug.new', 'analyze.lock.guard'])
    writeFileSync(join(dir, file), '');
  expect(await indexHealth(dir, 1, false)).toMatchObject({ guard: true, removed: [] });
  await expect(indexHealth(dir, 1, true)).rejects.toThrow();
  expect(existsSync(join(dir, 'lbug.new'))).toBe(true);
  unlinkSync(join(dir, 'analyze.lock.guard'));
  if (!process.env.KUBERNETES_SERVICE_HOST)
    expect((await indexHealth(dir, 1, true)).removed).toEqual(['lbug.new']);
  expect(existsSync(join(dir, 'lbug'))).toBe(true);
  expect(existsSync(join(dir, 'lbug.wal'))).toBe(true);
});

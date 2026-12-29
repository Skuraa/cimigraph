import { it, expect } from 'vitest';
import { writeFileSync, existsSync, unlinkSync, chmodSync } from 'node:fs';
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
it('reports index integrity from metadata without opening the database', async () => {
  const dir = pool.dir();
  const generation = 'a'.repeat(32);
  const meta = {
    repoPath: dir,
    scopeExtractionReceipt: 1,
    graphPath: `lbug.generation.${generation}`,
    graphGeneration: { version: 1, id: generation, coveredContent: 'b'.repeat(64) },
  };
  writeFileSync(join(dir, 'cimigraph.json'), JSON.stringify(meta));
  writeFileSync(join(dir, `lbug.generation.${generation}`), 'x');
  const healthy = await indexHealth(dir, 1, false);
  expect(healthy.integrity).toMatchObject({ status: 'ok', reasons: [] });
  // An incremental run that never finished cannot certify the index.
  writeFileSync(
    join(dir, 'cimigraph.json'),
    JSON.stringify({ ...meta, incrementalInProgress: true }),
  );
  expect((await indexHealth(dir, 1, false)).integrity).toMatchObject({
    status: 'incomplete',
    reasons: ['incremental-in-progress'],
  });
});
it('refuses repair outside a private owner-only directory', async () => {
  const dir = pool.dir();
  writeFileSync(join(dir, 'lbug.new'), '');
  chmodSync(dir, 0o755);
  try {
    await expect(indexHealth(dir, 1, true)).rejects.toThrow(/private local directory/);
    expect(existsSync(join(dir, 'lbug.new'))).toBe(true);
  } finally {
    chmodSync(dir, 0o700);
  }
});

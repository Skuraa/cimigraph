import { readdir, lstat } from 'node:fs/promises';
import { effectiveRamBytes } from '../core/ingestion/utils/effective-ram.js';
import { getEffectiveBufferPoolSizes } from '../core/lbug/lbug-config.js';
import { checkLbugNative } from '../core/lbug/native-check.js';
import {
  acquireIndexLock,
  requireExclusiveIndexLock,
  sweepStagingArtifacts,
} from '../storage/index-lock.js';

export function poolPlan(memory: number, write: number, workers: number) {
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 256)
    throw new Error('Expected 1 to 256 local workers');
  // Reserve headroom for the JS heap, parser workers and filesystem cache.
  const budget = Math.floor(memory / 2 / workers);
  const requested = write === 0 ? Math.floor(memory * 0.8) : write;
  return {
    memory,
    workers,
    requested,
    overBudget: requested > budget,
    suggestedMaxBytes: budget >= 64 * 1024 * 1024 ? budget : null,
  };
}

export async function indexHealth(directory: string, workers: number, repair: boolean) {
  const native = checkLbugNative();
  const pools = getEffectiveBufferPoolSizes();
  const memory = poolPlan(effectiveRamBytes(), pools.write, workers);
  const names = await readdir(directory).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  const files = new Set<string>(names ?? []);
  const guard = files.has('analyze.lock.guard');
  const publication = files.has('analysis-publication.json');
  const staging = [...files].filter((n) =>
    /^lbug\.(?:generation\.[a-f0-9]{32}\.)?(staging\..+|new(\..+)?)$/.test(n),
  );
  const wal = [...files].filter((n) => n.endsWith('.wal') && !staging.includes(n));
  const actions: string[] = [];
  if (!native.ok) actions.push('Reinstall the native binding for this platform and Node runtime.');
  if (memory.overBudget)
    actions.push(
      memory.suggestedMaxBytes === null
        ? 'Reduce local concurrency or raise the memory limit.'
        : 'Review CIMIGRAPH_LBUG_BUFFER_POOL_SIZE=' +
            memory.suggestedMaxBytes +
            ' for each local writer.',
    );
  if (guard || files.has('analyze.lock'))
    actions.push('Verify the writer on every host before intervention. Lock files are retained.');
  if (wal.length)
    actions.push(
      'A WAL can be live. If opening fails, rebuild a separate snapshot and verify it before switching.',
    );
  if (publication) actions.push('Pending publication. Retain staged files for the coordinator.');
  if (staging.length && !publication && !guard)
    actions.push('Check for abandoned local staging files under the exclusive index lock.');
  const removed: string[] = [];
  if (repair && staging.length) {
    if (
      guard ||
      publication ||
      files.has('analyze.lock') ||
      process.env.KUBERNETES_SERVICE_HOST ||
      (await lstat(directory)).isSymbolicLink()
    )
      throw new Error(
        'Repair requires an idle private local index with no guard or pending publication.',
      );
    const handle = await acquireIndexLock(directory, { timeoutMs: 1000, sweep: false });
    try {
      requireExclusiveIndexLock(handle, 'Cannot repair without an exclusive lock');
      sweepStagingArtifacts(directory);
      const after = new Set(await readdir(directory));
      removed.push(...staging.filter((n) => !after.has(n)));
    } finally {
      handle.release();
    }
  }
  return {
    directory,
    exists: names !== null,
    native,
    pools,
    memory,
    guard,
    lockFile: files.has('analyze.lock'),
    publication,
    wal,
    staging,
    actions,
    removed,
  };
}

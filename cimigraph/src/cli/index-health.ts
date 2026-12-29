import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import path from 'node:path';
import { getIndexIncompleteReasons } from '../core/index-freshness.js';
import { openEmbeddingJobFile } from '../storage/embedding-job.js';
import { readEmbeddingRecovery } from '../storage/embedding-recovery.js';
import { getGlobalDir } from '../storage/global-dir.js';
import { INDEX_METADATA_FILE, LEGACY_METADATA_FILE, type RepoMeta } from '../storage/repo-meta.js';
import { resolveGraphPath, STORES_DIR } from '../storage/shared-store.js';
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

const STAGING = /^lbug\.(?:generation\.[a-f0-9]{32}\.)?(staging\..+|new(\..+)?)$/;
const PUBLICATION = 'analysis-publication.json';

interface Integrity {
  status: 'missing' | 'pending' | 'incomplete' | 'ok';
  reasons: string[];
}

// Never open LadybugDB here: even a recovery probe must not replay a live WAL.
async function inspectIntegrity(directory: string, files: Set<string>): Promise<Integrity> {
  if (files.has(PUBLICATION)) return { status: 'pending', reasons: ['publication-pending'] };
  const filename = files.has(INDEX_METADATA_FILE) ? INDEX_METADATA_FILE : LEGACY_METADATA_FILE;
  if (!files.has(filename)) {
    const hasGraph = [...files].some((name) => /^lbug(?:\.generation\.[a-f0-9]{32})?$/.test(name));
    return { status: hasGraph ? 'incomplete' : 'missing', reasons: ['metadata-missing'] };
  }

  let meta: RepoMeta;
  try {
    // Primary-first, absent-only legacy fallback. Pin a regular file without following links.
    const { handle, stat } = await openEmbeddingJobFile(path.join(directory, filename));
    try {
      if (stat.size > 256 * 1024 * 1024) throw new Error('Oversized publication metadata');
      meta = JSON.parse(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
    if (typeof meta?.repoPath !== 'string' || !path.isAbsolute(meta.repoPath))
      throw new Error('Missing index owner');
  } catch {
    return { status: 'incomplete', reasons: ['metadata-invalid'] };
  }

  const reasons: string[] = getIndexIncompleteReasons(meta);
  const generation = meta.graphGeneration;
  // In-place publication may advance the logical id while retaining the same physical file.
  if (
    generation !== undefined &&
    (generation?.version !== 1 ||
      !/^[a-f0-9]{32}$/.test(generation.id) ||
      !/^[a-f0-9]{64}$/.test(generation.coveredContent))
  )
    reasons.push('graph-generation-invalid');
  if (meta.embeddingCheckpoint?.recovery && !readEmbeddingRecovery(directory))
    reasons.push('embedding-recovery-invalid');
  try {
    const graph = resolveGraphPath(directory, meta);
    // The resolver intentionally falls back to lbug for invalid pointers. A diagnostic
    // must expose those pointers rather than certify an unrelated legacy database.
    if (
      meta.graphPath !== undefined &&
      meta.graphPath !== path.basename(graph) &&
      meta.graphPath !== graph
    )
      reasons.push('graph-path-invalid');
    else {
      const stat = lstatSync(graph, { throwIfNoEntry: false });
      if (!stat) reasons.push('graph-missing');
      else if (!stat.isFile()) reasons.push('graph-not-regular');
      else if (!stat.size) reasons.push('graph-empty');
    }
  } catch {
    reasons.push('graph-unreadable');
  }
  return { status: reasons.length ? 'incomplete' : 'ok', reasons };
}

function requirePrivateDirectory(
  directory: string,
  original: Stats,
  canonical: string,
  token?: string,
) {
  const current = lstatSync(directory);
  const stores = path.resolve(getGlobalDir(), STORES_DIR);
  if (
    process.env.KUBERNETES_SERVICE_HOST ||
    !process.geteuid ||
    !current.isDirectory() ||
    current.uid !== process.geteuid() ||
    (current.mode & 0o777) !== 0o700 ||
    current.dev !== original.dev ||
    current.ino !== original.ino ||
    realpathSync(directory) !== canonical ||
    directory === stores ||
    directory.startsWith(stores + path.sep)
  )
    throw new Error(
      'Repair requires a private local directory (owner-only 0700, no symlinks or shared stores).',
    );

  const files = new Set<string>();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const name = entry.name;
    if (
      entry.isSymbolicLink() ||
      name === 'analyze.lock.guard' ||
      name === PUBLICATION ||
      (STAGING.test(name) && !entry.isFile())
    )
      throw new Error(
        'Repair requires an idle private index without symlinks, guard or pending publication.',
      );
    if (name === 'analyze.lock') {
      // A socket lock does not authorize clearing a concurrent file-backed writer.
      if (
        !token ||
        !entry.isFile() ||
        JSON.parse(readFileSync(path.join(directory, name), 'utf8')).token !== token
      )
        throw new Error('Repair refused: existing index lock.');
    }
    files.add(name);
  }
  return files;
}

export async function indexHealth(directory: string, workers: number, repair: boolean) {
  const native = checkLbugNative();
  const pools = getEffectiveBufferPoolSizes();
  const memory = poolPlan(effectiveRamBytes(), pools.write, workers);
  directory = path.resolve(directory);
  const initial = lstatSync(directory, { throwIfNoEntry: false });
  if (initial && !initial.isDirectory())
    throw new Error('Index storage must be a directory, not a file or symlink.');
  // Resolve symlinked ancestors once (macOS temp dirs live behind /var → /private/var);
  // later re-checks compare against this canonical identity, not the spelling.
  const canonical = initial ? realpathSync(directory) : directory;
  const files = new Set(initial ? readdirSync(directory) : []);
  const guard = files.has('analyze.lock.guard');
  const publication = files.has(PUBLICATION);
  const staging = [...files].filter((n) => STAGING.test(n));
  const wal = [...files].filter((n) => n.endsWith('.wal') && !STAGING.test(n));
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
  const removed: string[] = [];
  let integrity: Integrity;
  if (repair && initial && staging.length) {
    requirePrivateDirectory(directory, initial, canonical);
    const handle = await acquireIndexLock(directory, { timeoutMs: 1000, sweep: false });
    try {
      requireExclusiveIndexLock(handle, 'Cannot repair without an exclusive lock');
      const locked = requirePrivateDirectory(directory, initial, canonical, handle.record.token);
      integrity = await inspectIntegrity(directory, locked);
      if (
        integrity.reasons.some((reason) =>
          [
            'metadata-invalid',
            'graph-path-invalid',
            'incremental-in-progress',
            'embedding-recovery-invalid',
          ].includes(reason),
        )
      )
        throw new Error('Cannot verify staging ownership; retain files for recovery.');
      // Recheck after the final await, then sweep synchronously under the same lock.
      requirePrivateDirectory(directory, initial, canonical, handle.record.token);
      sweepStagingArtifacts(directory);
      const after = new Set(readdirSync(directory));
      removed.push(...staging.filter((n) => locked.has(n) && !after.has(n)));
    } finally {
      handle.release();
    }
  } else {
    integrity = await inspectIntegrity(directory, files);
  }
  if (integrity.status === 'incomplete')
    actions.push(
      'Review incomplete index evidence before recovery. Repair only cleans abandoned staging files.',
    );
  if (staging.length > removed.length && !publication && !guard && !files.has('analyze.lock'))
    actions.push(
      'Check staging ownership and recovery checkpoints before cleanup under the exclusive index lock.',
    );
  return {
    directory,
    exists: !!initial,
    integrity: { scope: 'metadata-and-files', ...integrity },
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

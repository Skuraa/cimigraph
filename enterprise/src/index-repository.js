import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { catalog, identifier } from './catalog.js';
import { openDatabase } from './database.js';

const [kb, graphId, directory, ...flags] = process.argv.slice(2);
if (!directory || flags.some((flag) => !['--skip-fts', '--pdg', '--embeddings', '--force'].includes(flag))) {
  throw new Error(
    'Usage: npm run index -- KB_ID GRAPH_ID DIRECTORY [--skip-fts] [--pdg] [--embeddings] [--force]',
  );
}
identifier(kb);
identifier(graphId);
const source = realpathSync(directory);
const snapshotId = process.env.CIMIGRAPH_SNAPSHOT_ROOT ? randomUUID() : undefined;
const repo = snapshotId ? join(realpathSync(process.env.CIMIGRAPH_SNAPSHOT_ROOT), snapshotId) : source;
const db = await openDatabase();
const store = catalog(db);
const cli = fileURLToPath(new URL('../../cimigraph/dist/cli/index.js', import.meta.url));

async function* exportRecords(dbPath) {
  const { withLbugDb, closeLbug } = await import('../../cimigraph/dist/core/lbug/lbug-adapter.js');
  const { streamGraphNdjson } = await import('../../cimigraph/dist/server/api.js');
  const pipe = new PassThrough();
  const lines = createInterface({ input: pipe, crlfDelay: Infinity });
  const abort = new AbortController();
  // Use the same graph projection as the local Web UI, excluding source bodies.
  // Handle errors here so a partial stream can never be committed as successful.
  let failure;
  const producer = withLbugDb(dbPath, () => streamGraphNdjson(pipe, false, abort.signal), {
    readOnly: true,
    skipFts: true,
  })
    .catch((error) => {
      failure = error;
    })
    .finally(() => pipe.end());
  try {
    for await (const line of lines) yield JSON.parse(line);
    await producer;
    if (failure) throw failure;
  } finally {
    abort.abort();
    lines.close();
    pipe.destroy();
    await producer;
    await closeLbug();
  }
}

let publishStarted = false;
try {
  const previous = await store.get(kb, graphId).catch((error) => {
    if (error.status !== 404) throw error;
  });
  const env = { ...process.env, CIMIGRAPH_SHARED_STORE: 'off' };
  delete env.DATABASE_URL;
  delete env.CIMIGRAPH_TOKENS;
  if (snapshotId) {
    // The retained copy contains committed code only. Never clone a client-supplied URL.
    const git = (cwd, ...args) =>
      execFileSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
    const commit = git(source, 'rev-parse', 'HEAD');
    git(source, 'clone', '--quiet', '--no-local', '--no-checkout', '--', source, repo);
    git(repo, 'remote', 'remove', 'origin');
    const entries = git(repo, 'ls-tree', '-r', '-z', commit).split('\0');
    if (
      entries.some(
        (row) => row.startsWith('120000 ') || row.startsWith('160000 ') || row.includes('\t.cimigraph/'),
      )
    )
      throw new Error(
        'Native snapshots require ordinary Git files without symlinks, nested indexes or submodules',
      );
    git(repo, 'checkout', '--quiet', '--detach', commit);
  }
  execFileSync(
    process.execPath,
    [cli, 'analyze', repo, '--index-only', '--name', snapshotId ?? graphId, ...flags],
    { env, stdio: ['ignore', 'inherit', 'inherit'] },
  );
  const { getStoragePaths, loadMeta } = await import('../../cimigraph/dist/storage/repo-manager.js');
  const { getIndexIncompleteReasons } = await import('../../cimigraph/dist/core/index-freshness.js');
  const { storagePath, lbugPath } = getStoragePaths(repo);
  const meta = await loadMeta(storagePath);
  const reasons = getIndexIncompleteReasons(meta);
  if (!meta || reasons.length) throw new Error('Index unavailable or incomplete: ' + reasons.join(', '));
  const info = {
    name: process.env.CIMIGRAPH_GRAPH_NAME || basename(source),
    indexedAt: meta.indexedAt,
    lastCommit: meta.lastCommit,
    stats: meta.stats,
  };
  publishStarted = true;
  const result = await store.publish(kb, graphId, info, exportRecords(lbugPath), previous?.revision, {
    snapshotId,
    fromIndex: true,
  });
  console.log(JSON.stringify(result));
} finally {
  if (snapshotId && !publishStarted) rmSync(repo, { recursive: true, force: true });
  await db.close();
}

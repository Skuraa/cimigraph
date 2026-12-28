import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { catalog, identifier } from './catalog.js';
import { openDatabase } from './database.js';

const [kb, graphId, directory, ...flags] = process.argv.slice(2);
if (!directory || flags.some(flag => !['--skip-fts', '--pdg', '--embeddings', '--force'].includes(flag))) {
  throw new Error('Usage: npm run index -- KB_ID GRAPH_ID DIRECTORY [--skip-fts] [--pdg] [--embeddings] [--force]');
}
identifier(kb);
identifier(graphId);
const repo = realpathSync(directory);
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
  const producer = withLbugDb(dbPath, () => streamGraphNdjson(pipe, false, abort.signal),
    { readOnly: true, skipFts: true })
    .catch(error => { failure = error; })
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

try {
  const previous = await store.get(kb, graphId).catch(error => {
    if (error.status !== 404) throw error;
  });
  const env = { ...process.env, CIMIGRAPH_SHARED_STORE: 'off' };
  delete env.DATABASE_URL;
  delete env.CIMIGRAPH_TOKENS;
  execFileSync(process.execPath, [cli, 'analyze', repo, '--index-only', '--name', graphId, ...flags],
    { env, stdio: ['ignore', 'inherit', 'inherit'] });
  const { getStoragePaths, loadMeta } = await import('../../cimigraph/dist/storage/repo-manager.js');
  const { getIndexIncompleteReasons } = await import('../../cimigraph/dist/core/index-freshness.js');
  const { storagePath, lbugPath } = getStoragePaths(repo);
  const meta = await loadMeta(storagePath);
  const reasons = getIndexIncompleteReasons(meta);
  if (!meta || reasons.length) throw new Error('Index unavailable or incomplete: ' + reasons.join(', '));
  const info = { name: process.env.CIMIGRAPH_GRAPH_NAME || basename(repo),
    indexedAt: meta.indexedAt, lastCommit: meta.lastCommit, stats: meta.stats };
  const result = await store.publish(kb, graphId, info, exportRecords(lbugPath), previous?.revision);
  console.log(JSON.stringify(result));
} finally {
  await db.close();
}

import { fork } from 'node:child_process';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ApiError, identifier } from './catalog.js';

// No write tools, ad hoc Cypher, registry browsing, group routing or client-selected checkouts.
const operations = new Set([
  'impact',
  'context',
  'trace',
  'query',
  'explain',
  'pdg_query',
  'api_impact',
  'tool_map',
  'route_map',
  'shape_check',
  'detect_changes',
  'check',
  'read_file',
  'grep',
  'rename_preview',
]);
let active = 0;

// `reads` protects the snapshot from reclamation while the worker holds a
// live lease, even when a newer revision is published meanwhile.
export async function nativeQuery(
  store,
  reads,
  kb,
  op,
  body,
  { worker = new URL('./native-worker.js', import.meta.url), forkWorker = fork } = {},
) {
  if (!operations.has(op)) throw new ApiError(404, 'Unknown read operation');
  const { graphId, revision, ...args } = body;
  const graph = await store.get(kb, identifier(graphId));
  if (revision !== undefined && revision !== graph.revision)
    throw new ApiError(409, 'Graph changed');
  const root = process.env.CIMIGRAPH_SNAPSHOT_ROOT;
  if (!root || !/^[0-9a-f-]{36}$/.test(graph.snapshotId || ''))
    throw new ApiError(409, 'Native snapshot unavailable');
  const base = await realpath(root);
  const path = join(base, graph.snapshotId);
  if ((await realpath(path).catch(() => null)) !== path)
    throw new ApiError(503, 'Invalid snapshot');
  if (active >= 2) throw new ApiError(503, 'Query workers busy');
  active++;
  let reader, home, result, workerClosing;
  const cleanup = async () => {
    active--;
    if (reader) await reads.release(graph.snapshotId, reader).catch(() => {});
    if (home) await rm(home, { recursive: true, force: true });
  };
  try {
    reader = await reads.acquire(graph.snapshotId, async (q) => {
      const [current] = await q(
        'SELECT revision FROM cimigraph_graphs WHERE kb_id=? AND graph_id=?',
        [kb, graph.graphId],
      );
      if (current?.revision !== graph.revision) throw new ApiError(409, 'Graph changed');
    });
    home = await mkdtemp(join(tmpdir(), 'cimigraph-http-'));
    result = await new Promise((resolve, reject) => {
      const child = forkWorker(worker, [], {
        cwd: path,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CIMIGRAPH_HOME: home,
          CIMIGRAPH_NO_UPDATE_NOTIFIER: '1',
          CIMIGRAPH_SHARED_STORE: 'off',
          GIT_OPTIONAL_LOCKS: '0',
          CIMIGRAPH_LBUG_MAX_DB_SIZE: process.env.CIMIGRAPH_LBUG_MAX_DB_SIZE || '17179869184',
        },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: [],
      });
      const closed = Promise.withResolvers();
      workerClosing = closed.promise;
      const stop = (error) => {
        reject(error);
        if (workerClosing) child.kill('SIGKILL');
      };
      const timer = setTimeout(() => stop(new ApiError(504, 'Analysis timeout')), 30000);
      child.on('error', reject);
      let reply;
      child.once('message', (m) => {
        reply = m;
      });
      // `close` also fires if a child could not spawn and never emitted `exit`.
      child.once('close', () => {
        workerClosing = undefined;
        closed.resolve();
        clearTimeout(timer);
        if (reply?.ok) resolve(reply.result);
        else
          reject(
            new ApiError(reply?.status || 503, reply?.message || 'Analysis worker unavailable'),
          );
      });
      child.send({ op, args, commit: graph.lastCommit }, (error) => {
        if (error) stop(error);
      });
    });
  } finally {
    // A timeout can return 504 before SIGKILL has completed. Keep the slot,
    // home and lease until the worker closes; an abandoned lease expires.
    if (workerClosing) void workerClosing.then(cleanup).catch(() => {});
    else await cleanup();
  }
  if ((await store.get(kb, graph.graphId)).revision !== graph.revision)
    throw new ApiError(409, 'Graph changed');
  return { knowledgeBaseId: kb, graphId, revision: graph.revision, engine: 'native', result };
}

// Optional Redis-backed read cache for the query service. PostgreSQL stays the
// only authority: every request still resolves the knowledge-base snapshot
// (graph revisions + link revisions) from the database first, and that snapshot
// is part of the cache key, so a published revision immediately misses. Redis
// being unavailable, slow or wrong never changes an answer — reads fall
// through to the database and writes are best effort.
import { createHash } from 'node:crypto';
import { createClient } from 'redis';

const TTL_SECONDS = 30;
const MAX_ENTRY_BYTES = 256 * 1024;

const shared = new Map();
export function queryCache(url = process.env.CIMIGRAPH_REDIS_URL) {
  if (!url) return null;
  if (!shared.has(url)) shared.set(url, create(url));
  return shared.get(url);
}

/** Shutdown hook: a cache must never hold the event loop open. */
export async function closeCaches() {
  await Promise.all([...shared.values()].map((entry) => entry.close()));
}

function create(url) {
  // A cache must never hold the process open: one connect attempt, no retry
  // loop (a dead Redis degrades to PostgreSQL, it does not hang shutdown).
  const client = createClient({ url, socket: { reconnectStrategy: false } });
  let warned = false;
  client.on('error', (e) => {
    if (!warned) {
      warned = true;
      console.error('Query cache unavailable; serving from PostgreSQL', e.code ?? e.name);
    }
  });
  const ready = client.connect().then(
    () => true,
    () => false,
  );
  return {
    url,
    async get(key) {
      if (!(await ready)) return null;
      try {
        const value = await client.get(key);
        return value && JSON.parse(value);
      } catch {
        return null;
      }
    },
    async close() {
      shared.delete(url);
      // A client that never connected has no socket to release, and touching
      // one makes node-redis raise asynchronously after the caller returned.
      if (!(await ready)) return;
      try {
        client.disconnect();
      } catch {
        /* already gone */
      }
    },
    async set(key, value) {
      if (!(await ready)) return;
      try {
        const body = JSON.stringify(value);
        if (Buffer.byteLength(body) <= MAX_ENTRY_BYTES)
          await client.set(key, body, { EX: TTL_SECONDS });
      } catch {
        /* a failed cache write is not a failure of the query */
      }
    },
  };
}

/** Key order must not turn one logical request into many cache entries. */
export function stableKey(...parts) {
  const stable = (value) =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((k) => [k, stable(value[k])]),
          )
        : value;
  return (
    'cimigraph:v1:' +
    createHash('sha256')
      .update(JSON.stringify(stable(parts)))
      .digest('hex')
  );
}

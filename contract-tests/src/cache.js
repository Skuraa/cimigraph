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
const CONNECT_MS = 250;
const COMMAND_MS = 150;

async function bounded(work, ms) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis deadline exceeded')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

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
  let current,
    failures = 0,
    writeFailed = false,
    retryAt = 0,
    closed = false,
    warned = false;
  const disconnect = async (entry) => {
    // Before TCP connects, let the bounded socket connect finish; if it
    // arrives after eviction, the connect handler immediately disconnects it.
    if (entry?.connected && entry.client.isOpen) await entry.client.disconnect().catch(() => {});
  };
  function unavailable(entry, error) {
    if (current !== entry) return;
    current = undefined;
    retryAt = performance.now() + 250 * 2 ** Math.min(failures++, 4);
    if (!warned) {
      warned = true;
      console.error('Query cache unavailable; serving from PostgreSQL', error.code ?? error.name);
    }
    // Discard the whole connection on timeout so commands already sent to a
    // stalled socket cannot accumulate behind a timed-out request.
    void disconnect(entry);
  }
  function connection() {
    if (closed || performance.now() < retryAt) return;
    if (current) return current;
    const client = createClient({
      url,
      disableOfflineQueue: true,
      socket: { connectTimeout: CONNECT_MS, reconnectStrategy: false },
    });
    const entry = { client, connected: false, ready: undefined };
    current = entry;
    client.on('error', (e) => unavailable(entry, e));
    client.once('connect', () => {
      entry.connected = true;
      // node-redis starts its handshake synchronously after emitting connect.
      // Destroying the socket inside that event breaks its pending writes.
      if (current !== entry) setImmediate(() => void disconnect(entry));
    });
    entry.ready = bounded(client.connect(), CONNECT_MS).then(
      () => true,
      (e) => {
        unavailable(entry, e);
        return false;
      },
    );
    return entry;
  }
  async function command(run, write = false) {
    const entry = connection();
    if (!entry || !(await entry.ready) || current !== entry || !entry.client.isReady) return null;
    try {
      const value = await bounded(run(entry.client), COMMAND_MS);
      // A successful GET is not evidence that a stalled SET has recovered.
      if (current === entry && (write || !writeFailed)) {
        failures = 0;
        writeFailed = false;
      }
      return value;
    } catch (e) {
      if (write && current === entry) writeFailed = true;
      unavailable(entry, e);
      return null;
    }
  }
  const cache = {
    url,
    async get(key) {
      try {
        const value = await command((client) => client.get(key));
        return value && JSON.parse(value);
      } catch {
        return null;
      }
    },
    async close() {
      closed = true;
      if (shared.get(url) === cache) shared.delete(url);
      const entry = current;
      current = undefined;
      await disconnect(entry);
    },
    async set(key, value) {
      try {
        const body = JSON.stringify(value);
        if (Buffer.byteLength(body) <= MAX_ENTRY_BYTES)
          await command((client) => client.set(key, body, { EX: TTL_SECONDS }), true);
      } catch {
        /* the database result does not depend on a cache write */
      }
    },
  };
  return cache;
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

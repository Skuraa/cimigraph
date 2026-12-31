// Import this module from the knowledge-base service. No database or cluster
// permissions needed. The platform owns WHEN to refresh and WHICH repository:
// every submit carries the authorized Git URL and branch, and cimigraph
// decides binding vs refresh from its stored source (no trigger parameter).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

function id(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(s))
    throw new Error('Invalid ID');
  return s;
}

export function indexingClient({ baseUrl, token, knowledgeBaseId, graphId }) {
  const kb = baseUrl.replace(/\/$/, '') + '/api/v1/knowledge-bases/' + id(knowledgeBaseId);
  const graph = kb + '/graphs/' + id(graphId);
  async function request(url, body, method) {
    const r = await fetch(url, {
      method: method || (body ? 'POST' : 'GET'),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    if (!r.ok)
      throw Object.assign(new Error('Index API returned ' + r.status), { status: r.status });
    return r.status === 204 ? null : r.json();
  }
  // The single build entry point: repository and branch on every request.
  const submit = (requestId, gitUrl, branch, full = false) =>
    request(graph + '/index-jobs', { requestId, gitUrl, branch, full });
  const key = (...parts) =>
    createHash('sha256')
      .update(JSON.stringify([graphId, ...parts]))
      .digest('hex');
  // Convenience wrappers for platform callers: resolve the bound source, then
  // submit against it. The server still re-verifies the binding.
  const refresh = (requestId, full = false) =>
    request(graph + '/index-source').then((s) => submit(requestId, s.gitUrl, s.branch, full));
  return {
    submit,
    refresh,
    status: (jobId) => request(kb + '/index-jobs/' + id(jobId)),
    list: () => request(graph + '/index-jobs'),
    source: () => request(graph + '/index-source'),
    unbind: (sourceId) =>
      request(graph + '/index-source?sourceId=' + id(sourceId), undefined, 'DELETE'),
    scheduled: (slot) => refresh(key('scheduled', slot)),
    push: (eventId) => refresh(key('push', eventId)),
  };
}

// Mount in the existing KB backend behind its own webhook endpoint. Keep raw bytes for HMAC.
export function githubWebhook(client, secret) {
  if (typeof secret !== 'string' || secret.length < 32)
    throw new Error('Configure a dedicated webhook secret');
  return async (req, res) => {
    const send = (code) => {
      res.writeHead(code);
      res.end();
    };
    try {
      if (req.method !== 'POST') return send(405);
      const sig = req.headers['x-hub-signature-256'];
      if (!/^sha256=[a-f0-9]{64}$/.test(sig || '')) return send(401);
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 5 * 1024 * 1024) return send(413);
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const digest = createHmac('sha256', secret).update(bytes).digest();
      if (!timingSafeEqual(digest, Buffer.from(sig.slice(7), 'hex'))) return send(401);
      if (req.headers['x-github-event'] !== 'push') return send(204);
      const data = JSON.parse(bytes.toString('utf8'));
      const { gitUrl, branch, sourceId } = await client.source();
      if (
        data?.repository?.clone_url !== gitUrl ||
        data.ref !== 'refs/heads/' + branch ||
        data.deleted
      )
        return send(204);
      // Digest of signed bytes, independent of mutable delivery headers.
      await client.submit(sourceId + '-' + digest.toString('hex'), gitUrl, branch);
      send(202);
    } catch (e) {
      send(e instanceof SyntaxError ? 400 : e.status === 429 ? 429 : 503);
    }
  };
}

// All KB replicas use the same UTC time bucket. Retry a failed enqueue on the next tick.
export function startSchedule(client, minutes, onError = (err) => console.error(err.message)) {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600)
    throw new Error('Invalid interval');
  let lastSlot,
    pending = false;
  async function tick() {
    const slot = Math.floor(Date.now() / (minutes * 60000));
    if (slot === lastSlot || pending) return;
    pending = true;
    try {
      await client.scheduled(minutes + '-' + slot);
      lastSlot = slot;
    } catch (err) {
      onError(err);
    } finally {
      pending = false;
    }
  }
  void tick();
  const timer = setInterval(tick, 15000);
  return () => clearInterval(timer);
}

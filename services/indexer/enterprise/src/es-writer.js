// Elasticsearch adapter implementing the minimal engine boundary from the
// hybrid-search design (§9.2): ensureSchema / writeBatch / verifyVisible /
// readVectors / deletePart / auditPart. Pure fetch-based; no client library.

import { createHash } from 'node:crypto';

const SCHEMA_STATIC_PROPERTIES = {
  kb_id: { type: 'keyword' },
  graph_id: { type: 'keyword' },
  source_id: { type: 'keyword' },
  part_id: { type: 'keyword' },
  profile_id: { type: 'keyword' },
  node_uid: { type: 'keyword' },
  node_key: { type: 'keyword' },
  path_key: { type: 'keyword' },
  kind: { type: 'keyword' },
  language: { type: 'keyword' },
  file_path: { type: 'text', fields: { keyword: { type: 'keyword', ignore_above: 512 } } },
  name: { type: 'text', fields: { keyword: { type: 'keyword', ignore_above: 256 } } },
  class_name: { type: 'keyword' },
  signature: { type: 'text', index: false },
  start_line: { type: 'integer' },
  end_line: { type: 'integer' },
  chunk_ordinal: { type: 'integer' },
  subpart_ordinal: { type: 'integer' },
  is_test: { type: 'boolean' },
  content_mode: { type: 'keyword' },
  name_exact: { type: 'keyword' },
  name_terms: { type: 'keyword' },
  path_terms: { type: 'keyword' },
  signature_terms: { type: 'keyword' },
  body_terms: { type: 'keyword' },
  vector_key: { type: 'keyword' },
  doc_digest: { type: 'keyword' },
};

export function esDocId(partId, nodeUid, chunkOrdinal, subpartOrdinal) {
  return createHash('sha256')
    .update(`${partId}\0${nodeUid}\0${chunkOrdinal}\0${subpartOrdinal}`)
    .digest('hex');
}

export class EsError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'EsError';
    this.status = status;
    this.body = body;
  }
}

export function createEsWriter(opts = {}) {
  const {
    baseUrl,
    index,
    fetchImpl = fetch,
    apiKey = '',
    timeoutMs = 30000,
    verifyDelayMs = 500,
    verifyRetries = 1,
  } = opts;
  if (!baseUrl || !index) throw new Error('createEsWriter requires baseUrl and index');

  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `ApiKey ${apiKey}`;

  async function call(method, path, body, { okStatuses = [200, 201], ndjson = false } = {}) {
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: ndjson
          ? { ...headers, 'content-type': 'application/x-ndjson' }
          : headers,
        body: body === undefined ? undefined : ndjson ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new EsError(`elasticsearch transport failure: ${err.message}`, 0, String(err));
    }
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }
    if (!okStatuses.includes(res.status)) {
      const err = new EsError(
        `elasticsearch ${method} ${path} -> ${res.status}`,
        res.status,
        parsed,
      );
      err.retryable = res.status === 429 || res.status >= 500;
      throw err;
    }
    return parsed;
  }

  async function ensureSchema({ dims }) {
    if (!Number.isInteger(dims) || dims <= 0) throw new Error(`invalid dense vector dims: ${dims}`);
    const body = {
      settings: { number_of_shards: 1, number_of_replicas: 0 },
      mappings: {
        dynamic: 'strict',
        properties: {
          ...SCHEMA_STATIC_PROPERTIES,
          embedding: { type: 'dense_vector', dims, index: true, similarity: 'cosine' },
        },
      },
    };
    try {
      await call('PUT', `/${index}`, body, { okStatuses: [200, 201] });
      return { index, dims };
    } catch (err) {
      const alreadyExists =
        err instanceof EsError &&
        err.status === 400 &&
        /resource_already_exists_exception/.test(JSON.stringify(err.body || ''));
      if (!alreadyExists) throw err;
    }
    // Repair plan B: the index already exists — verify its mapping matches
    // the template this build was compiled against (vector dims and every
    // static field's type). A stale or hand-rolled template must fail the
    // build loudly instead of surfacing later as unexplained mapper errors.
    const existing = await call('GET', `/${index}/_mapping`);
    const properties =
      (((existing || {})[index] || {}).mappings || {}).properties || {};
    const problems = [];
    for (const [field, spec] of Object.entries(SCHEMA_STATIC_PROPERTIES)) {
      const actual = properties[field];
      if (!actual) problems.push(`missing field ${field}`);
      else if (spec.type && actual.type !== spec.type) {
        problems.push(`${field} is ${actual.type}, expected ${spec.type}`);
      }
    }
    const embedding = properties.embedding || {};
    if (embedding.dims !== dims) {
      problems.push(`embedding dims ${embedding.dims} !== ${dims}`);
    }
    if (problems.length) {
      const err = new Error(`elasticsearch mapping mismatch for ${index}: ${problems.join('; ')}`);
      err.code = 'schema_mismatch';
      throw err;
    }
    return { index, dims };
  }

  function toDoc(chunk) {
    const doc = {
      kb_id: chunk.kbId,
      graph_id: chunk.graphId,
      source_id: chunk.sourceId,
      part_id: chunk.partId,
      profile_id: chunk.profileId,
      node_uid: chunk.nodeUid,
      node_key: chunk.nodeKey,
      path_key: chunk.pathKey,
      kind: chunk.kind,
      language: chunk.language,
      file_path: chunk.filePath,
      name: chunk.name,
      class_name: chunk.className || null,
      signature: chunk.signature || null,
      start_line: chunk.startLine,
      end_line: chunk.endLine,
      chunk_ordinal: chunk.chunkOrdinal,
      subpart_ordinal: chunk.subpartOrdinal,
      is_test: chunk.isTest,
      content_mode: chunk.contentMode,
      name_exact: chunk.nameExact || chunk.name || null,
      name_terms: chunk.nameTerms,
      path_terms: chunk.pathTerms,
      signature_terms: chunk.signatureTerms || [],
      body_terms: chunk.bodyTerms,
      vector_key: chunk.vectorKey,
      doc_digest: chunk.docDigest,
    };
    if (chunk.vector) doc.embedding = Array.from(chunk.vector);
    return doc;
  }

  // §9.2 writeBatch: bulk-index a part's chunks. Classifies every chunk into
  // confirmed / retryable (429, 5xx, transport) / permanent (4xx). Batches
  // with unconfirmed chunks must never be sealed by the caller.
  async function writeBatch(part, chunks) {
    if (!chunks.length) return { confirmed: [], retryable: [], permanent: [], partId: part.partId };
    const lines = [];
    for (const chunk of chunks) {
      lines.push(JSON.stringify({ index: { _index: index, _id: chunk.id } }));
      lines.push(JSON.stringify(toDoc(chunk)));
    }
    let parsed;
    try {
      parsed = await call('POST', `/${index}/_bulk?refresh=false`, lines.join('\n') + '\n', {
        okStatuses: [200],
        ndjson: true,
      });
    } catch (err) {
      // Transport failure or 5xx on the whole request: everything is retryable.
      return { confirmed: [], retryable: chunks, permanent: [], transportError: err.message };
    }
    const confirmed = [];
    const retryable = [];
    const permanent = [];
    const items = (parsed && parsed.items) || [];
    for (let i = 0; i < items.length; i += 1) {
      const op = items[i] && items[i].index;
      const chunk = chunks[i];
      if (!op) {
        retryable.push(chunk);
        continue;
      }
      const status = op.status || (op.error ? 400 : 201);
      if (status < 400) confirmed.push(chunk);
      else if (status === 429 || status >= 500) retryable.push(chunk);
      else permanent.push({ id: chunk.id, status, reason: op.error && op.error.type });
    }
    return { confirmed, retryable, permanent, partId: part.partId };
  }

  async function countPart(partId) {
    const parsed = await call('POST', `/${index}/_count`, {
      query: { term: { part_id: partId } },
    });
    return (parsed && parsed.count) || 0;
  }

  // §7: no per-document refresh during bulk; before sealing a manifest,
  // refresh once and confirm the part is fully searchable.
  async function verifyVisible(partId, expected) {
    try {
      await call('POST', `/${index}/_refresh`, undefined, { okStatuses: [200] });
    } catch {
      // refresh is best-effort; the count decides.
    }
    let count = await countPart(partId);
    let attempts = 0;
    while (count < expected && attempts < verifyRetries) {
      attempts += 1;
      await new Promise((resolve) => setTimeout(resolve, verifyDelayMs));
      count = await countPart(partId);
    }
    return { partId, count, visible: count >= expected };
  }

  async function readVectors(keys) {
    if (!keys.length) return new Map();
    const parsed = await call('POST', `/${index}/_mget`, { ids: keys });
    const out = new Map();
    for (const doc of (parsed && parsed.docs) || []) {
      if (!doc || !doc.found) continue;
      out.set(doc._id, {
        vectorKey: doc._source && doc._source.vector_key,
        vector: doc._source && doc._source.embedding ? Float32Array.from(doc._source.embedding) : null,
      });
    }
    return out;
  }

  async function deletePart(partId) {
    const parsed = await call(
      'POST',
      `/${index}/_delete_by_query?conflicts=proceed&refresh=true`,
      { query: { term: { part_id: partId } } },
    );
    return { partId, deleted: (parsed && parsed.deleted) || 0 };
  }

  async function auditPart(partId) {
    return { partId, count: await countPart(partId) };
  }

  return { ensureSchema, writeBatch, verifyVisible, readVectors, deletePart, auditPart };
}

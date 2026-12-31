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
  //
  // Repair plan C: a bulk response must account for every requested chunk
  // exactly once — one response item per request line, each carrying the
  // index op kind and the exact document id that was sent. Missing items,
  // duplicates, truncation or reordered items make the WHOLE batch
  // unconfirmed (retryable), because per-index classification is only
  // sound when the i-th item describes the i-th chunk.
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
    const structuralProblems = [];
    if (items.length !== chunks.length) {
      structuralProblems.push(`response has ${items.length} items for ${chunks.length} chunks`);
    }
    const seenIds = new Set();
    for (let i = 0; i < items.length; i += 1) {
      const op = items[i] && items[i].index;
      const chunk = chunks[i];
      if (!op) {
        structuralProblems.push(`item ${i} is not an index result`);
        continue;
      }
      if (!chunk || op._id !== chunk.id) {
        structuralProblems.push(`item ${i} id ${JSON.stringify(op._id)} does not match request`);
      }
      if (seenIds.has(op._id)) structuralProblems.push(`duplicate response id ${op._id}`);
      seenIds.add(op._id);
    }
    if (structuralProblems.length) {
      return {
        confirmed: [],
        retryable: chunks,
        permanent: [],
        partId: part.partId,
        unconfirmed: `response_items_mismatch: ${structuralProblems.slice(0, 3).join('; ')}`,
      };
    }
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
  // refresh once and confirm the part is fully searchable. Repair plan C:
  // the visible count must EQUAL the expected count — over-counting is as
  // wrong as under-counting (foreign or duplicated docs claimed the part).
  async function verifyVisible(partId, expected) {
    let shardsOk = true;
    try {
      const refreshed = await call('POST', `/${index}/_refresh`, undefined, { okStatuses: [200] });
      const shards = refreshed && refreshed._shards;
      if (shards && (shards.successful == null || shards.successful !== shards.total)) {
        shardsOk = false;
      }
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
    return { partId, count, visible: count === expected, shardsOk };
  }

  // Repair plan C: per-item write confirmation for one part after the bulk
  // writes — refresh, strict count, then fetch every expected document by id
  // and verify (a) it exists, (b) its ownership fields belong to this
  // kb/graph/source/profile/part, and (c) the required embedding vector is
  // present with the profile's dimensions. The measured verifiedCount is
  // reported independently of the expected count.
  async function confirmPartContents({
    partId,
    expectedDocIds,
    kbId,
    graphId,
    sourceId,
    profileId,
    dims,
  }) {
    const problems = [];
    const refresh = await verifyVisible(partId, expectedDocIds.length);
    if (!refresh.shardsOk) problems.push({ kind: 'shards', detail: 'refresh shards incomplete' });
    if (refresh.count !== expectedDocIds.length) {
      problems.push({
        kind: 'count',
        detail: `visible count ${refresh.count} !== expected ${expectedDocIds.length}`,
      });
    }
    let verifiedCount = 0;
    if (expectedDocIds.length) {
      let parsed;
      try {
        parsed = await call('POST', `/${index}/_mget`, {
          ids: expectedDocIds,
          _source: ['kb_id', 'graph_id', 'source_id', 'profile_id', 'part_id', 'embedding'],
        });
      } catch (err) {
        return {
          partId,
          verifiedCount,
          problems: [{ kind: 'mget', detail: err.message }],
          verified: false,
        };
      }
      const docs = (parsed && parsed.docs) || [];
      if (docs.length !== expectedDocIds.length) {
        problems.push({
          kind: 'truncated',
          detail: `mget returned ${docs.length} docs for ${expectedDocIds.length} ids`,
        });
      }
      const expectedSet = new Set(expectedDocIds);
      const seen = new Set();
      for (const doc of docs) {
        const id = doc && doc._id;
        if (id != null && seen.has(id)) {
          problems.push({ kind: 'duplicate', detail: `duplicate mget response for ${id}` });
        }
        if (id != null) seen.add(id);
        if (!expectedSet.has(id)) {
          problems.push({ kind: 'unexpected', detail: `mget returned unexpected doc ${id}` });
          continue;
        }
        if (!doc.found) {
          problems.push({ kind: 'missing', detail: `doc ${id} not found after refresh` });
          continue;
        }
        verifiedCount += 1;
        const source = doc._source || {};
        if (
          source.kb_id !== kbId ||
          source.graph_id !== graphId ||
          source.source_id !== sourceId ||
          source.profile_id !== profileId ||
          source.part_id !== partId
        ) {
          problems.push({
            kind: 'ownership',
            detail: `doc ${id} ownership mismatch: kb=${source.kb_id} graph=${source.graph_id} source=${source.source_id} profile=${source.profile_id} part=${source.part_id}`,
          });
        }
        const vector = source.embedding;
        if (!Array.isArray(vector) || vector.length !== dims) {
          problems.push({
            kind: 'vector',
            detail: `doc ${id} embedding missing or dims ${vector && vector.length} != ${dims}`,
          });
        }
      }
    }
    return { partId, verifiedCount, problems, verified: problems.length === 0 };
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

  // Repair plan F.2: vector reuse lookup by content-addressed key. The keys
  // already encode model space, template and the exact inference input, so a
  // hit is by construction the same inference; scoping to kb+profile keeps
  // the cache within the licensed model space. The vector is COPIED into the
  // new document, so reuse never creates a dependency on the old doc's life.
  async function readVectorsByKeys(keys, { kbId, profileId, limit = 1024 }) {
    const out = new Map();
    for (let i = 0; i < keys.length; i += limit) {
      const slice = keys.slice(i, i + limit);
      const parsed = await call('POST', `/${index}/_search`, {
        size: slice.length,
        query: {
          bool: {
            filter: [
              { term: { kb_id: kbId } },
              { term: { profile_id: profileId } },
              { terms: { vector_key: slice } },
            ],
          },
        },
        _source: ['vector_key', 'embedding'],
      });
      for (const hit of (parsed && parsed.hits && parsed.hits.hits) || []) {
        const key = hit._source && hit._source.vector_key;
        if (key && !out.has(key)) {
          out.set(key, {
            vector: hit._source.embedding ? Float32Array.from(hit._source.embedding) : null,
          });
        }
      }
    }
    return out;
  }

  async function deletePart(partId) {
    const parsed = await call(
      'POST',
      `/${index}/_delete_by_query?conflicts=proceed&refresh=true`,
      { query: { term: { part_id: partId } } },
    );
    return {
      partId,
      deleted: (parsed && parsed.deleted) || 0,
      // conflicts=proceed makes concurrent writes tolerable re-deletes; bulk
      // failures are real and must surface to the collector (repair plan D).
      versionConflicts: (parsed && parsed.version_conflicts) || 0,
      failures: ((parsed && parsed.failures) || [])
        .map((f) => (f && f.cause && f.cause.type) || 'delete_failure')
        .filter(Boolean),
    };
  }

  async function auditPart(partId) {
    return { partId, count: await countPart(partId) };
  }

  return {
    ensureSchema,
    writeBatch,
    verifyVisible,
    confirmPartContents,
    readVectors,
    readVectorsByKeys,
    deletePart,
    auditPart,
  };
}

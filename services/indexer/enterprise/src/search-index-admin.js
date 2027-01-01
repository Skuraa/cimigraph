// Administrative entry for the search index (repair plan D):
//
//   node src/search-index-admin.js init
//   node src/search-index-admin.js enable <kb> [--profile <id>]
//   node src/search-index-admin.js disable <kb>
//   node src/search-index-admin.js check <kb>
//   node src/search-index-admin.js backfill <kb> [--batch-size <n>]
//
// Target readiness is validated before any switch flips: an unreachable
// Elasticsearch, a mismatched index mapping or a broken embedding
// configuration refuses the enable instead of filing tasks no worker can
// finish. init and enable are idempotent — running them twice neither
// duplicates the index nor re-arms a serving build.
import { pathToFileURL } from 'node:url';
import { openDatabase } from './database.js';
import { createEsWriter } from './es-writer.js';
import {
  ensureSearchIndexJob,
  searchSettings,
  setSearchEnabled,
} from './search-index-versions.js';
import { resolveEmbeddingConfig, validateEmbeddingConfig } from './search-index-builder.js';

const esUrl = () => process.env.CIMIGRAPH_SEARCH_ES_URL || 'http://127.0.0.1:9200';
const esIndex = () => process.env.CIMIGRAPH_SEARCH_ES_INDEX || 'cimigraph-code';
const esApiKey = () => process.env.CIMIGRAPH_SEARCH_ES_API_KEY || '';

// init: validate the embedding configuration and create/verify the versioned
// ES index. Idempotent by construction — the second PUT meets
// resource_already_exists_exception and falls into the mapping check.
export async function adminInit(db, opts = {}) {
  const {
    baseUrl = esUrl(),
    index = esIndex(),
    apiKey = esApiKey(),
    fetchImpl = fetch,
    embeddingConfig = null,
  } = opts;
  const config = embeddingConfig
    ? validateEmbeddingConfig(embeddingConfig)
    : (await resolveEmbeddingConfig()).config;
  const writer = createEsWriter({ baseUrl, index, apiKey, fetchImpl });
  const schema = await writer.ensureSchema({ dims: config.dimensions });
  return {
    index: schema.index,
    dims: config.dimensions,
    model: config.modelId ?? null,
    ready: true,
  };
}

// enable: target readiness first, then the switch, then a backfill pass so
// every already-published graph revision of the knowledge base gets exactly
// one search task. Re-enabling the same configuration files no new work —
// ensureSearchIndexJob re-arms only failed or cancelled tasks (its UNIQUE
// constraint keys one logical task per kb,graph,revision,profile).
export async function adminEnable(db, kb, opts = {}) {
  const { profileId = null, batchSize = 16 } = opts;
  const prior = await searchSettings(db, kb);
  const resolvedProfile = profileId ?? (prior && prior.profileId) ?? null;
  if (!resolvedProfile) {
    const err = new Error('enable requires --profile (or a previously pinned profile)');
    err.code = 'profile_required';
    throw err;
  }
  const target = await adminInit(db, opts);
  const result = await setSearchEnabled(db, kb, true, resolvedProfile);
  const backfill = await adminBackfill(db, kb, { ...opts, profileId: resolvedProfile, batchSize });
  return { ...target, ...result, backfill };
}

export async function adminDisable(db, kb) {
  // Switching off withdraws visibility immediately inside the transaction:
  // serving heads retire, in-flight tasks cancel and the epoch moves so
  // readers re-read their snapshot on the very next request.
  return setSearchEnabled(db, kb, false, null);
}

// backfill: file exactly one search task per published graph revision that
// has no live task yet. Graphs without a managed source binding are skipped
// (manual publishes keep symbol-only capability in the first release).
export async function adminBackfill(db, kb, opts = {}) {
  const { batchSize = 16 } = opts;
  const graphs = await db.query(
    'SELECT graph_id,revision FROM cimigraph_graphs WHERE kb_id=? ORDER BY graph_id',
    [kb],
  );
  const before = new Map(
    (await db.query('SELECT job_id,state FROM cimigraph_search_jobs WHERE kb_id=?', [kb])).map(
      (j) => [j.job_id, j.state],
    ),
  );
  let created = 0;
  const skipped = [];
  const scanned = [];
  for (const g of graphs.slice(0, batchSize)) {
    const [binding] = await db
      .query('SELECT source_id FROM cimigraph_sources WHERE graph_id=?', [g.graph_id])
      .catch(() => []);
    if (!binding) {
      skipped.push({ graphId: g.graph_id, reason: 'no_source_binding' });
      continue;
    }
    const job = await db.transaction((q) =>
      ensureSearchIndexJob(db, q, {
        kb,
        graphId: g.graph_id,
        revision: g.revision,
        sourceId: binding.source_id,
        indexJobId: null,
      }),
    );
    scanned.push({ graphId: g.graph_id, jobId: job ? job.job_id : null, state: job ? job.state : 'unconfigured' });
    if (job && job.state === 'queued' && before.get(job.job_id) !== 'queued') created += 1;
  }
  return {
    graphs: graphs.length,
    scanned: scanned.length,
    created,
    skipped,
    detail: scanned,
    remaining: Math.max(0, graphs.length - Math.min(batchSize, graphs.length)),
  };
}

// check: one read-only inventory of the search plane for a knowledge base —
// settings, per-graph head vs active revision, job states, part states and
// an ES residual count for the parts of every published manifest.
export async function adminCheck(db, kb, opts = {}) {
  const {
    baseUrl = esUrl(),
    index = esIndex(),
    apiKey = esApiKey(),
    fetchImpl = fetch,
  } = opts;
  const settings = await searchSettings(db, kb);
  const graphs = await db.query(
    'SELECT graph_id,revision FROM cimigraph_graphs WHERE kb_id=? ORDER BY graph_id',
    [kb],
  );
  const heads = await db.query(
    'SELECT graph_id,profile_id,revision,manifest_id,state,updated FROM cimigraph_search_heads WHERE kb_id=?',
    [kb],
  );
  const jobs = await db.query(
    "SELECT state,COUNT(*) AS n FROM cimigraph_search_jobs WHERE kb_id=? GROUP BY state",
    [kb],
  );
  const parts = await db.query(
    'SELECT state,COUNT(*) AS n FROM cimigraph_search_parts WHERE kb_id=? GROUP BY state',
    [kb],
  );
  const inventory = { enabled: !!(settings && settings.enabled), profileId: settings ? settings.profileId : null, graphs: [], jobs: Object.fromEntries(jobs.map((j) => [j.state, Number(j.n)])), parts: Object.fromEntries(parts.map((p) => [p.state, Number(p.n)])) };
  const headByGraph = new Map(heads.map((h) => [h.graph_id, h]));
  const es = { reachable: true, checked: 0, anomalies: [], error: null };
  const writer = createEsWriter({ baseUrl, index, apiKey, fetchImpl });
  for (const g of graphs) {
    const head = headByGraph.get(g.graph_id);
    const entry = {
      graphId: g.graph_id,
      activeRevision: g.revision,
      headState: head ? head.state : 'none',
      headRevision: head ? head.revision : null,
      ready: !!(head && head.state === 'active' && head.revision === g.revision),
    };
    inventory.graphs.push(entry);
    if (!entry.ready || !head) continue;
    const refs = await db.query(
      `SELECT p.part_id FROM cimigraph_search_manifest_parts p
       JOIN cimigraph_search_manifests m ON m.manifest_id=p.manifest_id
       WHERE m.manifest_id=?`,
      [head.manifest_id],
    );
    for (const { part_id } of refs) {
      const [part] = await db.query(
        'SELECT doc_count FROM cimigraph_search_parts WHERE part_id=?',
        [part_id],
      );
      const expected = part ? Number(part.doc_count) : 0;
      const audit = await writer.auditPart(part_id).catch((e) => {
        es.reachable = false;
        es.error = e.code || e.message;
        return null;
      });
      if (!audit) break;
      es.checked += 1;
      // A serving part must carry exactly its sealed document count: zero
      // or surplus documents are both visibility bugs, not bookkeeping noise.
      if (Number(audit.count) !== expected) {
        es.anomalies.push({ partId: part_id, expected, actual: Number(audit.count) });
      }
    }
  }
  inventory.es = es;
  return inventory;
}

async function main() {
  const [command, kb, ...rest] = process.argv.slice(2);
  const flag = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const db = await openDatabase();
  try {
    if (command === 'init') {
      console.log(JSON.stringify(await adminInit(db), null, 2));
    } else if (command === 'enable') {
      if (!kb) throw new Error('usage: enable <kb> [--profile <id>]');
      console.log(
        JSON.stringify(await adminEnable(db, kb, { profileId: flag('profile') ?? null }), null, 2),
      );
    } else if (command === 'disable') {
      if (!kb) throw new Error('usage: disable <kb>');
      console.log(JSON.stringify(await adminDisable(db, kb), null, 2));
    } else if (command === 'check') {
      if (!kb) throw new Error('usage: check <kb>');
      console.log(JSON.stringify(await adminCheck(db, kb), null, 2));
    } else if (command === 'backfill') {
      if (!kb) throw new Error('usage: backfill <kb> [--batch-size <n>]');
      console.log(
        JSON.stringify(
          await adminBackfill(db, kb, { batchSize: Number(flag('batch-size')) || 16 }),
          null,
          2,
        ),
      );
    } else {
      throw new Error('usage: search-index-admin.js init|enable|disable|check|backfill ...');
    }
  } finally {
    await db.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(err.code || err.message);
    process.exitCode = 1;
  });
}

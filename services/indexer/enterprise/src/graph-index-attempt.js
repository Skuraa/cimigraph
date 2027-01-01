// Each child analyzes one temporary checkout. The parent renews the job lease.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { openDatabase } from './database.js';
import { catalog } from './catalog.js';
import { graphIndexQueue, lockGraph, sourcePolicy } from './graph-index-queue.js';
import { ensureSearchIndexJob } from './search-index-versions.js';
async function execute(db, job, home) {
  const started = performance.now();
  const timings = process.env.CIMIGRAPH_INDEX_TIMINGS === '1' ? {} : undefined;
  const logTimings = (strategy) => {
    if (timings)
      console.error(
        JSON.stringify({
          jobId: job.job_id,
          strategy,
          ...timings,
          totalMs: performance.now() - started,
        }),
      );
  };
  const policy = sourcePolicy(process.env.CIMIGRAPH_INDEX_SOURCES);
  const queue = graphIndexQueue(db, policy);
  const { kb_id: kb, graph_id: id, git_url: url, branch } = job;
  policy(kb, url, branch);
  const store = catalog(db);
  const old = await store.get(kb, id).catch((e) => {
    if (e.status !== 404) throw e;
  });
  const repo = join(home, 'repo');
  // The analysis runs in THIS process: scrub service credentials first so the
  // engine and anything it shells out to cannot see them.
  for (const key of [
    'DATABASE_URL',
    'CIMIGRAPH_TOKENS',
    'CIMIGRAPH_NEO4J_PASSWORD',
    'CIMIGRAPH_NEO4J_URL',
  ])
    delete process.env[key];
  process.env.HOME = home;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_TERMINAL_PROMPT = '0';
  mkdirSync(repo);
  // Optional administrator-controlled local mirror for disconnected networks.
  const mirror = JSON.parse(process.env.CIMIGRAPH_INDEX_MIRRORS || '{}')[url];
  if (mirror !== undefined && !isAbsolute(mirror)) throw new Error('Invalid mirror');
  const gitEnv = { ...process.env, GIT_ALLOW_PROTOCOL: mirror ? 'file' : 'https' };
  if (!mirror && process.env.GIT_ASKPASS) gitEnv.GIT_ASKPASS = process.env.GIT_ASKPASS;
  if (!mirror && process.env.GIT_SSL_CAINFO) gitEnv.GIT_SSL_CAINFO = process.env.GIT_SSL_CAINFO;
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'http.followRedirects=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'fetch.recurseSubmodules=false',
        ...args,
      ],
      {
        cwd: repo,
        env: gitEnv,
        encoding: 'utf8',
        timeout: 600000,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ).trim();
  const pdg = process.env.CIMIGRAPH_INDEX_PDG === '1';
  const engine = JSON.parse(readFileSync(new URL('../../cimigraph/package.json', import.meta.url)));
  const settings = JSON.stringify({
    format: 3,
    version: engine.version,
    pdg,
    maxFileSize: process.env.CIMIGRAPH_MAX_FILE_SIZE ?? null,
  });
  // Check the remote tip before fetching any Git objects.
  const ref = 'refs/heads/' + branch;
  if (
    !job.force_full &&
    old?.indexSettings === settings &&
    old.sourceId === job.source_id &&
    old.lastCommit &&
    old.completeFileManifest &&
    git('ls-remote', '--refs', '--', mirror || url, ref).split('\t')[0] === old.lastCommit
  ) {
    const commit = old.lastCommit;
    await queue.heartbeat(job, 'unchanged', 95, commit, 'unchanged');
    await db.transaction(async (query) => {
      await lockGraph(db, query, id);
      const current = await catalog({ query }).get(kb, id);
      if (current.revision !== old.revision || current.sourceId !== job.source_id)
        throw new Error('Graph changed before skip');
      // Skipping the build must not skip the search stage: the revision stays
      // active, so its search task is ensured in the same transaction.
      await ensureSearchIndexJob(db, query, {
        kb,
        graphId: id,
        revision: old.revision,
        sourceId: job.source_id,
        indexJobId: job.job_id,
        commitSha: commit,
      });
      await queue.complete(query, job, 'skipped', old.revision);
    });
    logTimings('unchanged');
    return;
  }
  git('init', '-q');
  // Always resolve the branch tip, even for delayed or out-of-order push notifications.
  git('fetch', '--depth=1', '--quiet', '--no-tags', '--', mirror || url, ref);
  const commit = git('rev-parse', '--verify', 'FETCH_HEAD^{commit}');
  const entries = git('ls-tree', '-r', '-z', commit).split('\0');
  if (
    entries.some(
      (r) => r.startsWith('120000 ') || r.startsWith('160000 ') || /\t\.cimigraph(\/|$)/i.test(r),
    )
  )
    throw new Error('Unsupported Git tree');
  git('checkout', '--quiet', '--detach', commit);
  const analyzeAt = performance.now();
  if (timings) timings.gitMs = analyzeAt - started;
  await queue.heartbeat(job, 'analyze', 30, commit, 'full');
  const { analyzeGraph } = await import('../../cimigraph/dist/engine/analyze-graph.js');
  const { resolveHostAnalysisResources } =
    await import('../../cimigraph/dist/core/analysis-host-resources.js');
  const { loadAnalyzeConfig } = await import('../../cimigraph/dist/config/analyze-config.js');
  const config = await loadAnalyzeConfig(repo);
  const heapMb = Number(process.env.CIMIGRAPH_INDEX_ANALYZE_HEAP_MB) || 4096;
  const resources = resolveHostAnalysisResources({ mainHeapMb: heapMb, includeEmbeddings: false });
  let progress = 30;
  let writes = Promise.resolve();
  let failed = false;
  const analysis = await analyzeGraph(
    repo,
    ({ percent }) => {
      if (!Number.isFinite(percent) || percent < 0) return;
      const next = Math.min(84, 30 + Math.floor(percent * 0.54));
      if (next <= progress) return;
      progress = next;
      writes = writes.then(() => queue.heartbeat(job, 'analyze', next)).catch(() => {
        failed = true;
      });
    },
    {
      workerResources: resources.parse,
      pdg,
      fetchWrappers: config?.fetchWrappers,
      routeHookConfig: {
        routeFrameworkAliases: config?.routeFrameworkAliases,
        routeHandlerWrappers: config?.routeHandlerWrappers,
      },
    },
  );
  await writes;
  if (failed) throw new Error('Analysis failed or lease lost');
  if (timings) timings.analyzeMs = performance.now() - analyzeAt;
  await queue.heartbeat(job, 'publish', 85);
  await store.publish(
    kb,
    id,
    { name: old?.name || id, lastCommit: commit, stats: analysis.stats },
    analysis.records,
    old?.revision,
    {
      indexSettings: settings,
      sourceId: job.source_id,
      fromIndex: true,
      trackedPaths: entries.filter(Boolean).map((entry) => entry.slice(entry.indexOf('\t') + 1)),
      timings,
      async onPublish(q, revision) {
        // The transaction that switches the graph pointer also files the
        // search task for the new revision (design §4.2 step 1).
        await ensureSearchIndexJob(db, q, {
          kb,
          graphId: id,
          revision,
          sourceId: job.source_id,
          indexJobId: job.job_id,
          commitSha: commit,
          estimatedNodes: analysis.stats?.nodes ?? null,
        });
        // If another worker reclaimed this job, roll back the pointer switch or delta with the job update.
        await queue.complete(q, job, 'succeeded', revision);
      },
    },
  );
  logTimings('full');
}
process.once('message', async (job) => {
  const home = process.argv[2];
  if (!home || !isAbsolute(home)) throw new Error('Expected temporary job directory');
  const db = await openDatabase();
  try {
    await execute(db, job, home);
  } catch (e) {
    console.error('Graph index attempt failed', job.job_id, e.code || e.name);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
});

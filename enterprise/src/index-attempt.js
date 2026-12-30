import { readFileSync, writeFileSync } from 'node:fs';
// One disposable process per attempt. Only the parent renews the lease; this
// process runs the engine orchestrator directly (no CLI subprocess), so the
// executor depends on the engine library, not on the CLI entry point.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from './database.js';
import { catalog } from './catalog.js';
import { indexQueue, lockGraph, sourcePolicy } from './index-queue.js';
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
  const queue = indexQueue(db, policy);
  const { kb_id: kb, graph_id: id, git_url: url, branch } = job;
  policy(kb, url, branch);
  const store = catalog(db);
  const old = await store.get(kb, id).catch((e) => {
    if (e.status !== 404) throw e;
  });
  const root = realpathSync(process.env.CIMIGRAPH_INDEX_ROOT);
  const repo = join(root, job.owner);
  const previous =
    old?.sourceId === job.source_id && /^[a-f0-9-]{36}$/.test(old.snapshotId)
      ? join(root, old.snapshotId)
      : undefined;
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
  process.env.CIMIGRAPH_HOME = home;
  process.env.CIMIGRAPH_NO_UPDATE_NOTIFIER = '1';
  process.env.CIMIGRAPH_SHARED_STORE = 'off';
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
  const storagePath = join(repo, '.cimigraph');
  const pdg = process.env.CIMIGRAPH_INDEX_PDG === '1';
  const engine = JSON.parse(readFileSync(new URL('../../cimigraph/package.json', import.meta.url)));
  const settings = JSON.stringify({
    format: 2,
    version: engine.version,
    pdg,
    maxFileSize: process.env.CIMIGRAPH_MAX_FILE_SIZE ?? null,
  });
  let verified = false;
  if (previous && !job.force_full) {
    try {
      const manifest = JSON.parse(
        readFileSync(join(previous, '.cimigraph', 'enterprise-snapshot.json'), 'utf8'),
      );
      verified =
        manifest.settings === settings &&
        manifest.commit === old.lastCommit &&
        git('-C', previous, 'rev-parse', 'HEAD') === old.lastCommit &&
        !git('-C', previous, 'diff-files', '--name-only', '--');
    } catch {
      // Unreadable or obsolete snapshots are rebuilt.
    }
  }
  const ref = 'refs/heads/' + branch;
  if (
    verified &&
    old.completeFileManifest &&
    git('ls-remote', '--refs', '--', mirror || url, ref).split('\t')[0] === old.lastCommit
  ) {
    const commit = old.lastCommit;
    await queue.heartbeat(job, 'unchanged', 95, commit, 'unchanged');
    rmSync(repo, { force: true, recursive: true });
    await db.transaction(async (query) => {
      await lockGraph(db, query, id);
      const current = await catalog({ query }).get(kb, id);
      if (current.revision !== old.revision || current.sourceId !== job.source_id)
        throw new Error('Graph changed before skip');
      await queue.complete(query, job, 'skipped', old.revision);
    });
    logTimings('unchanged');
    return;
  }
  git('init', '-q');
  if (verified) {
    cpSync(join(previous, '.git', 'objects'), join(repo, '.git', 'objects'), { recursive: true });
  }
  // Always resolve the branch tip, even for delayed or out-of-order push notifications.
  git('fetch', '--quiet', '--no-tags', '--', mirror || url, ref);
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
  if (timings) timings.gitAndSnapshotMs = analyzeAt - started;
  await queue.heartbeat(job, 'analyze', 30, commit, 'full');
  const { analyzeGraph } = await import('../../cimigraph/dist/engine/analyze-graph.js');
  const { resolveHostAnalysisResources } =
    await import('../../cimigraph/dist/core/analysis-host-resources.js');
  const { loadAnalyzeConfig } = await import('../../cimigraph/dist/config/analyze-config.js');
  const config = loadAnalyzeConfig(repo);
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
  mkdirSync(storagePath);
  writeFileSync(
    join(storagePath, 'enterprise-snapshot.json'),
    JSON.stringify({ settings, commit }),
  );
  if (timings) timings.analyzeMs = performance.now() - analyzeAt;
  await queue.heartbeat(job, 'publish', 85);
  await store.publish(
    kb,
    id,
    { name: old?.name || id, lastCommit: commit, stats: analysis.stats },
    analysis.records,
    old?.revision,
    {
      snapshotId: job.owner,
      sourceId: job.source_id,
      fromIndex: true,
      trackedPaths: entries.filter(Boolean).map((entry) => entry.slice(entry.indexOf('\t') + 1)),
      timings,
      async onPublish(q, revision) {
        // If another worker reclaimed this job, roll back the pointer switch or delta with the job update.
        await queue.complete(q, job, 'succeeded', revision);
      },
    },
  );
  logTimings('full');
}
process.once('message', async (job) => {
  const home = mkdtempSync(join(tmpdir(), 'cimigraph-index-'));
  const db = await openDatabase();
  try {
    await execute(db, job, home);
  } catch (e) {
    console.error('Index attempt failed', job.job_id, e.code || e.name);
    process.exitCode = 1;
  } finally {
    await db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

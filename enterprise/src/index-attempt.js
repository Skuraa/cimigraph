import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
// One disposable process per attempt. Only the parent renews the lease; this
// process runs the engine orchestrator directly (no CLI subprocess), so the
// executor depends on the engine library, not on the CLI entry point.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from './database.js';
import { catalog } from './catalog.js';
import { indexQueue, sourcePolicy } from './index-queue.js';
import { exportRecords } from './export-records.js';

async function digestIndex(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function execute(db, job, home) {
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
  const reuse =
    !job.force_full &&
    previous &&
    existsSync(join(previous, '.git', 'objects')) &&
    existsSync(join(previous, '.cimigraph', 'lbug'));
  // The analysis runs in THIS process: scrub service credentials first so the
  // engine and anything it shells out to cannot see them.
  for (const key of ['DATABASE_URL', 'CIMIGRAPH_TOKENS']) delete process.env[key];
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
  const { getStoragePaths, loadMeta, saveMeta } =
    await import('../../cimigraph/dist/storage/repo-manager.js');
  const { getIndexIncompleteReasons } =
    await import('../../cimigraph/dist/core/index-freshness.js');
  const { getDefaultBranch } = await import('../../cimigraph/dist/storage/git.js');
  const { storagePath, lbugPath } = getStoragePaths(repo);
  const priorDir = previous && join(previous, '.cimigraph');
  const base = reuse && (await loadMeta(priorDir));
  const pdg = process.env.CIMIGRAPH_INDEX_PDG === '1';
  const engine = JSON.parse(readFileSync(new URL('../../cimigraph/package.json', import.meta.url)));
  const settings = JSON.stringify({
    version: engine.version,
    pdg,
    maxFileSize: process.env.CIMIGRAPH_MAX_FILE_SIZE ?? null,
    skipFts: process.env.CIMIGRAPH_SKIP_FTS ?? null,
  });
  let intact = false;
  if (base) {
    try {
      const manifest = JSON.parse(readFileSync(join(priorDir, 'enterprise-snapshot.json'), 'utf8'));
      intact =
        manifest.settings === settings &&
        !git('-C', previous, 'diff-files', '--name-only', '--') &&
        manifest.digest === (await digestIndex(join(priorDir, 'lbug')));
    } catch {
      // Snapshots without a manifest or with unreadable files require a fresh build.
    }
  }
  const verified =
    intact &&
    base &&
    base.lastCommit === old.lastCommit &&
    base.repoPath === previous &&
    base.storagePath === priorDir &&
    !getIndexIncompleteReasons(base).length;
  const ref = 'refs/heads/' + branch;
  if (
    verified &&
    old.completeFileManifest &&
    git('ls-remote', '--refs', '--', mirror || url, ref).split('\t')[0] === old.lastCommit
  ) {
    const commit = old.lastCommit;
    await queue.heartbeat(job, 'unchanged', 95, commit, 'unchanged');
    rmSync(repo, { force: true, recursive: true });
    await queue.complete(db.query, job, 'skipped', old.revision);
    return;
  }
  git('init', '-q');
  if (verified) {
    cpSync(join(previous, '.git', 'objects'), join(repo, '.git', 'objects'), { recursive: true });
    git('update-ref', 'refs/heads/prior', old.lastCommit);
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
  let incremental = false;
  if (verified) {
    try {
      git('merge-base', '--is-ancestor', old.lastCommit, commit);
      incremental = true;
    } catch (e) {
      if (e.status !== 1) throw e;
    }
    git('update-ref', '-d', 'refs/heads/prior');
  }
  if (incremental) {
    cpSync(priorDir, storagePath, { recursive: true });
    await saveMeta(storagePath, { ...base, repoPath: repo, storagePath });
  }
  await queue.heartbeat(job, 'analyze', 30, commit, incremental ? 'incremental' : 'full');
  // The engine orchestrator, called in-process with the options the CLI would
  // have assembled for `analyze <repo> --index-only --name <owner> [--force]`.
  const { runFullAnalysis } = await import('../../cimigraph/dist/core/run-analyze.js');
  const { resolveHostAnalysisResources, analysisMayEmbed } =
    await import('../../cimigraph/dist/core/analysis-host-resources.js');
  // .cimigraphrc route aliases/wrappers must survive the in-process switch —
  // same resolution the server-side launcher performs for its own worker. The
  // loader is engine configuration, not a command-line module.
  const { loadAnalyzeConfig } = await import('../../cimigraph/dist/config/analyze-config.js');
  const config = loadAnalyzeConfig(repo);
  const heapMb = Number(process.env.CIMIGRAPH_INDEX_ANALYZE_HEAP_MB) || 4096;
  const resources = resolveHostAnalysisResources({
    mainHeapMb: heapMb,
    includeEmbeddings: await analysisMayEmbed(repo, { force: !incremental }),
  });
  // Persist monotonic milestones only. Raw engine output can contain repository data.
  let progress = 30;
  let writes = Promise.resolve(),
    failed = false;
  const analysis = await runFullAnalysis(
    repo,
    {
      force: !incremental,
      useParseCache: true,
      skipAgentsMd: true, // --index-only: no file injection
      skipSkills: true,
      refreshCounts: true,
      registryName: job.owner,
      pdg,
      primaryWorktreeBranch: branch,
      defaultBranch: getDefaultBranch(repo) ?? 'main',
      routeHookConfig: {
        routeFrameworkAliases: config?.routeFrameworkAliases,
        routeHandlerWrappers: config?.routeHandlerWrappers,
      },
      graphPublication: 'auto',
      resources,
      // This process exits right after publishing to PostgreSQL; skipping the
      // native close avoids LadybugDB's post-write destructor double-free.
      skipNativeCloseOnExit: true,
    },
    {
      onProgress: (_phase, percent) => {
        if (!Number.isFinite(percent) || percent < 0) return;
        const next = Math.min(84, 30 + Math.floor(percent * 0.54));
        if (next <= progress) return;
        progress = next;
        writes = writes
          .then(() => queue.heartbeat(job, 'analyze', next))
          .catch(() => {
            failed = true;
          });
      },
    },
  );
  await writes;
  if (failed) throw new Error('Analysis failed or lease lost');
  const meta = await loadMeta(analysis.storagePath || storagePath);
  if (!meta || meta.lastCommit !== commit || getIndexIncompleteReasons(meta).length)
    throw new Error('Incomplete index');
  async function* sealedRecords() {
    yield* exportRecords(lbugPath);
    writeFileSync(
      join(storagePath, 'enterprise-snapshot.json'),
      JSON.stringify({ settings, digest: await digestIndex(lbugPath) }),
    );
  }
  await queue.heartbeat(job, 'publish', 85);
  await store.publish(
    kb,
    id,
    { name: old?.name || id, lastCommit: commit, indexedAt: meta.indexedAt, stats: meta.stats },
    sealedRecords(),
    old?.revision,
    {
      snapshotId: job.owner,
      sourceId: job.source_id,
      fromIndex: true,
      trackedPaths: entries.filter(Boolean).map((entry) => entry.slice(entry.indexOf('\t') + 1)),
      async onPublish(q, revision) {
        // If another worker reclaimed this job, roll back the pointer switch or delta with the job update.
        await queue.complete(q, job, 'succeeded', revision);
      },
    },
  );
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

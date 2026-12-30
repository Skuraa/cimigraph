/** MCP/CLI adapter over the shared query engine, with opt-in index refresh. */
import { checkStalenessAsync } from '../../core/git-staleness.js';
import { stalenessPayload } from '../../core/staleness-status.js';
import { LocalQueryBackend } from '../../engine/local/local-query-backend.js';
import { MCP_REFRESH_TOOL, resolveMcpRefreshLimits } from '../refresh-policy.js';

export * from '../../engine/local/local-query-backend.js';

type RepoHandle = Awaited<ReturnType<LocalQueryBackend['selectToolRepository']>>;
type ReindexTargets = Awaited<ReturnType<LocalQueryBackend['listReindexTargets']>>;

/** Per-call extras the MCP server hands to {@link LocalBackend.callTool}. */
export interface McpToolCallContext {
  /** The validated, request-scoped list used by the eval server to select this checkout. */
  reindexTargets?: Readonly<ReindexTargets>;
  /** `refresh_index` progress, as the analyze worker reports it (percent 0-100). */
  onProgress?: (percent: number, message: string) => void;
}

/** An error's message as one sentence, so further sentences can follow it. */
function asSentence(err: unknown): string {
  const message = (err instanceof Error ? err.message : String(err)).trim();
  return /[.!?]$/u.test(message) ? message : `${message}.`;
}

export class LocalBackend extends LocalQueryBackend {
  override async callTool(
    method: string,
    params: any,
    context: McpToolCallContext = {},
  ): Promise<any> {
    if (method !== MCP_REFRESH_TOOL) return super.callTool(method, params);
    if (Array.isArray(params?.repo)) {
      return { error: 'Repository arrays are supported only by query (and legacy search).' };
    }
    const p = params && typeof params === 'object' ? { ...params } : {};
    if (p.branch !== undefined && p.branch !== '') {
      return {
        error: `${method} follows the checked-out working tree and does not accept "branch". Omit it.`,
      };
    }
    // Refresh selects explicitly or via the established single-repo/MCP default,
    // never via the current working directory's read-only default.
    const repo = await this.selectToolRepository(p.repo, undefined, {
      reindexTargets: context.reindexTargets,
      allowCwdDefault: false,
    });
    return this.refreshIndex(repo, p, context.onProgress);
  }

  /** Indexes with a `refresh_index` run in flight, keyed by storage slot (#3524). */
  private readonly refreshesInFlight = new Set<string>();

  /**
   * `refresh_index` (#3524): rebuild one registered index through the same
   * forked worker and options auto-sync uses, so nothing in the repository is
   * written and the analysis runs outside this process. The worker takes the
   * index lock and publishes the way `analyze` does (atomic swap on POSIX; see
   * run-analyze). The server only dispatches here when the local operator
   * enabled the tool; see refresh-policy.ts.
   */
  private async refreshIndex(
    repo: RepoHandle,
    params: Record<string, unknown>,
    onProgress: McpToolCallContext['onProgress'],
  ): Promise<unknown> {
    if (params.dry_run !== undefined && typeof params.dry_run !== 'boolean') {
      return { error: 'Parameter "dry_run" must be a boolean.' };
    }
    const { maxFiles, timeoutMs } = resolveMcpRefreshLimits();
    const [{ runAutoSyncAnalysis }, { embeddingsFromCimigraphRc }, { countScanCandidates }] =
      await Promise.all([
        import('../../core/auto-sync/analysis-worker-launch.js'),
        import('../../core/cimigraph-rc-embeddings.js'),
        import('../../core/ingestion/filesystem-walker.js'),
      ]);
    let rcEmbeddings: Awaited<ReturnType<typeof embeddingsFromCimigraphRc>>;
    // The working tree, not the last index, decides the rebuild's size: a stale
    // index is exactly the one that may have fallen far behind it. Counting
    // stops one past the limit, so a huge tree costs no more than a small one.
    let treeFiles: number | undefined;
    try {
      rcEmbeddings = await embeddingsFromCimigraphRc(repo.repoPath);
      if (maxFiles > 0) treeFiles = await countScanCandidates(repo.repoPath, maxFiles);
    } catch (err) {
      return { error: `Cannot refresh ${repo.name}: ${asSentence(err)}` };
    }
    const previous = await this.refreshSnapshot(repo);
    const lastIndexedFiles = repo.stats?.files ?? null;
    const refusal =
      treeFiles !== undefined && treeFiles > maxFiles
        ? `${repo.name} has more than ${maxFiles} files in its working tree${
            lastIndexedFiles === null ? '' : ` (${lastIndexedFiles} at its last index)`
          }, over this server's refresh limit of ${maxFiles} (CIMIGRAPH_MCP_REFRESH_MAX_FILES). Run \`cimigraph analyze\` in the repository instead.`
        : undefined;
    const running = this.refreshesInFlight.has(repo.storagePath);

    if (params.dry_run === true) {
      return {
        status: 'dry_run',
        repo: repo.name,
        ...previous,
        // Exact up to the limit; past it, only "more than maxFiles" is known.
        estimatedFiles: treeFiles === undefined || refusal ? null : treeFiles,
        lastIndexedFiles,
        maxFiles,
        // `.cimigraphrc` can ask for embeddings, which the file limit does not bound.
        embeddings: rcEmbeddings.embeddings === true,
        wouldRefresh: refusal === undefined && !running,
        ...(refusal ? { refusal } : {}),
        ...(running ? { inProgress: true } : {}),
      };
    }
    if (running) {
      return { error: `A refresh of ${repo.name} is already running; wait for it to finish.` };
    }
    if (refusal) return { error: refusal };

    // No abort signal is passed: the worker never interrupts an analysis it has
    // started (analyze-worker.ts), so a cancelled call would only free this slot
    // while the rebuild runs on. Holding it keeps "already running" and
    // `inProgress` true until the worker is done.
    this.refreshesInFlight.add(repo.storagePath);
    const startedAt = Date.now();
    let analysis: Awaited<ReturnType<typeof runAutoSyncAnalysis>>;
    let workerExited: Promise<void> | undefined;
    try {
      analysis = await runAutoSyncAnalysis(
        repo.repoPath,
        {
          skipAgentsMd: true,
          skipSkills: true,
          preserveExistingPdg: true,
          atomicIncremental: true,
          ...rcEmbeddings,
        },
        timeoutMs,
        undefined,
        undefined,
        undefined,
        onProgress,
      );
    } catch (err) {
      const failure = err as {
        abandonedWorker?: boolean;
        workerExited?: Promise<void>;
      } | null;
      // The request can time out before its worker releases the index lock.
      if (failure?.abandonedWorker) workerExited = failure.workerExited;
      const leftRunning =
        failure?.abandonedWorker === true
          ? ' Its worker keeps running until the analysis finishes; another refresh is refused until it exits.'
          : '';
      return {
        error: `Refresh of ${repo.name} failed: ${asSentence(err)}${leftRunning} Run \`cimigraph analyze\` in the repository for the full log.`,
      };
    } finally {
      const releaseSlot = () => this.refreshesInFlight.delete(repo.storagePath);
      if (workerExited) void workerExited.then(releaseSlot);
      else releaseSlot();
    }

    await this.refreshRepos();
    // Same verdict as `cimigraph analyze` and `serve`: most edges are missing,
    // so this is a failure, not a refresh.
    if (analysis.graphWriteCollapsed) {
      const { expected, persisted } = analysis.graphWriteCollapsed;
      return {
        error: `${repo.name} was indexed INCOMPLETELY: only ${persisted} of ${expected} expected relationships are readable, so queries will answer with missing edges. Run \`cimigraph analyze --force\` in the repository; if it recurs, check disk space and run \`cimigraph doctor\`.`,
      };
    }
    const refreshed = this.resolveRepoFromCache(repo.repoPath) ?? repo;
    return {
      status: 'refreshed',
      repo: refreshed.name,
      previous,
      ...(await this.refreshSnapshot(refreshed)),
      stats: refreshed.stats ?? {},
      durationMs: Date.now() - startedAt,
    };
  }

  private async refreshSnapshot(repo: RepoHandle) {
    const info = await checkStalenessAsync(repo.repoPath, repo.lastCommit).catch(() => undefined);
    return {
      indexedAt: repo.indexedAt,
      lastCommit: repo.lastCommit,
      // `stalenessPayload` omits `current`; this result always states it, and a
      // check that could not run is `unknown`, never `current`.
      staleness:
        info === undefined
          ? { status: 'unknown' }
          : (stalenessPayload(info, { includeUnknown: true }) ?? { status: 'current' }),
    };
  }
}

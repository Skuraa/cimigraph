import type { ParsedFile, ReferenceSite } from 'cimigraph-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { WorkspaceResolutionIndex } from '../workspace-index.js';
import type { TypeReferenceBinding } from './resolver-types.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import type { ResolutionOutcomeRecorder } from '../resolution-outcome.js';
import type {
  SourceBindingRecorder,
  SourceBindingResolution,
} from '../source-binding-resolution.js';

export interface WorkspaceHooks {
  /**
   * Optional one-shot loader for cross-file import-resolution config
   * (e.g. tsconfig path aliases for TypeScript, go.mod paths for Go,
   * composer.json autoload for PHP). The orchestrator calls this once
   * per workspace pass with the repo root and threads the result into
   * every subsequent `resolveImportTarget` call as the
   * `resolutionConfig` parameter.
   *
   * Languages that don't need any per-workspace config leave this
   * undefined; the orchestrator threads `undefined` to
   * `resolveImportTarget` in that case. Returning `null` is also
   * supported and equivalent to "no config available".
   *
   * May be sync or async — the orchestrator awaits the result. The
   * shape is opaque to the orchestrator (`unknown`); the per-language
   * `resolveImportTarget` casts it to the language's expected shape.
   */
  loadResolutionConfig?(repoPath: string): Promise<unknown> | unknown;

  /**
   * Fresh configuration for a rename preview or capability validation. Providers
   * with workspace caches bypass them here; shared rename never interprets the
   * value or discovers language-specific configuration files itself.
   */
  refreshResolutionConfig?(
    repoPath: string,
    filePaths: readonly string[],
  ): Promise<unknown> | unknown;

  /**
   * Capture metadata from the scan's complete, nonignored candidate paths,
   * before unreadable/large source files are filtered out. Called once for a
   * language present in the scan. The compact result is shared by every
   * resolution pass instead of calling loadResolutionConfig again.
   * Capture failures must throw; consumers must not mutate the result.
   * This is a stable-workspace input boundary, not an atomic filesystem snapshot.
   */
  captureResolutionConfig?(
    repoPath: string,
    filePaths: readonly string[],
  ): Promise<unknown> | unknown;

  /** Optional file-local discriminator for captures that depend on captured
   * project metadata. The same tag reaches the worker and keys its cached facts. */
  fileParseContext?(
    filePath: string,
    source: string,
    resolutionConfig: unknown,
  ): string | undefined;

  /**
   * Restrict this provider's scope-resolution graph mutations to callable-value
   * CALLS edges. Providers with an existing structural edge pipeline can use
   * the shared scope model and callable solver without duplicating their
   * established CALLS, IMPORTS, heritage, or property-dispatch edges.
   *
   * Default: `all`.
   */
  readonly scopeResolutionEdgeMode?: 'all' | 'callable-flow-only';

  /**
   * Restore capture-time per-file side-channel state that `emitScopeCaptures`
   * produces as a side effect into module-level maps, NOT onto the returned
   * `ParsedFile`. Such state never crosses the worker boundary: in worker-mode
   * parses `emitScopeCaptures` runs inside the worker, so its module-level
   * marks are populated in the WORKER process. The main thread then reuses the
   * serialized `ParsedFile` (see `RunScopeResolutionInput.preExtractedParsedFiles`)
   * and skips `extractParsedFile`, so those marks would otherwise be missing in
   * the main process where resolution consumes them.
   *
   * This hook reads the worker-serialized snapshot from
   * `parsed.captureSideChannel` (produced by the matching
   * `LanguageProvider.collectCaptureSideChannel` hook in the worker) and writes
   * it back into the module maps. It does NO tree-sitter parse and needs no
   * source `content` — that is the whole point of #1983 (the prior re-parse
   * replay re-introduced the main-thread tree-sitter OOM on huge `.h`/`.cpp`
   * repos and was replaced by this data-only restore).
   *
   * C++ is the only language with this pattern today: `emitCppScopeCaptures`
   * records ADL call-site arg shapes, inline-/anonymous-namespace ranges,
   * dependent-base names, and file-local linkage into module maps that
   * `populateOwners` and the ADL / two-phase-lookup passes read on the main
   * thread. Without this restore, all of that is empty on the worker path and
   * advanced C++ resolution (ADL / SFINAE-adjacent / inline-namespace) silently
   * produces zero edges.
   *
   * Called by `runScopeResolution` ONLY for pre-extracted files (the worker
   * already populated the marks in-process for freshly extracted files, so the
   * fresh-extract leg never calls this). Runs BEFORE `populateOwners(parsed)`
   * so the resolved-range Sets it repopulates are visible to that hook.
   *
   * Languages whose `emitScopeCaptures` is pure (the contract default — see
   * `scope-extractor.ts`) leave this undefined; the restore is a no-op for them.
   *
   * @param parsed   The pre-extracted ParsedFile being reused. Its
   *                 `captureSideChannel` carries the worker-computed data.
   */
  readonly applyCaptureSideChannel?: (parsed: ParsedFile) => void;

  /**
   * Optional workspace-wide ownership reconciliation for languages whose
   * member owner can be declared in a different file from the owner type.
   * Runs after every file has had `populateOwners(parsed)` applied, but
   * still before `reconcileOwnership`, so stamped ownerIds are copied into
   * the semantic model registries.
   */
  readonly populateWorkspaceOwners?: (
    parsedFiles: readonly ParsedFile[],
    ctx: {
      readonly fileContents: ReadonlyMap<string, string>;
      readonly resolutionConfig?: unknown;
    },
  ) => void;

  /**
   * Optional workspace-wide enrichment of extracted reference sites and their
   * lexical name claims. Providers replace affected ParsedFile/scope records
   * rather than mutating extraction snapshots or finalized indexes. Runs
   * after all files have been extracted and before reference finalization.
   * Use this when a per-file capture needs conservative facts from an
   * imported sibling (for example a compile-time branch constant).
   */
  readonly populateWorkspaceReferences?: (
    parsedFiles: ParsedFile[],
    ctx: {
      readonly fileContents: ReadonlyMap<string, string>;
      readonly treeCache?: { get(filePath: string): unknown };
      readonly resolutionConfig?: unknown;
    },
  ) => void;

  /** Resolve references whose existence depends on a declaration selected by
   * finalized imports and namespace bindings. Return replacement site lists
   * only for affected files, preserving the cached extraction snapshots. */
  readonly resolveDependentReferences?: (
    files: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    workspaceIndex: WorkspaceResolutionIndex,
    allFilePaths: ReadonlySet<string>,
  ) => ReadonlyMap<string, readonly ReferenceSite[]>;

  /** Bind selected type references after workspace scopes and imports are finalized.
   * Other sites continue through the ordinary type registry. */
  readonly bindTypeReferences?: (
    files: readonly ParsedFile[],
    scopes: ScopeResolutionIndexes,
    resolutionConfig: unknown,
  ) => ReadonlyMap<ReferenceSite, TypeReferenceBinding>;

  // ─── Optional toggles ──────────────────────────────────────────────────────

  /**
   * Source-text retention policy for scope-context discovery and
   * post-extraction hooks that receive a `fileContents` context (`populateWorkspaceOwners`,
   * `populateNamespaceSiblings`, `populateRangeBindings`, and
   * `emitPostResolutionEdges`).
   *
   * The default, `all-files`, preserves the existing contract: source text is
   * loaded for every file before any of those hooks run. A resolver may choose
   * `uncached-files` only when all of its hooks derive cached-file facts from
   * `ParsedFile` / capture side-channels and tolerate an empty content string
   * for pre-extracted files. This keeps the durable ParsedFile path at
   * O(uncached source) memory without putting language checks in the shared
   * pipeline.
   */
  readonly postExtractSourceTextPolicy?: 'all-files' | 'uncached-files';

  /** Additional cached files whose captures depend on workspace metadata.
   * Runs before source loading; keep this predicate free of file I/O.
   *
   * `preExtracted` is the reused `ParsedFile` the pass already holds for
   * `filePath`, so a resolver can decide from a capture-time fact it recorded
   * there (for example on `captureSideChannel`) instead of from the path
   * alone. It is undefined when the caller cannot supply the record; answer
   * that case conservatively. */
  readonly requiresPostExtractSourceText?: (
    filePath: string,
    resolutionConfig: unknown,
    preExtracted: ParsedFile | undefined,
  ) => boolean;

  /**
   * Optional hook to expand the set of file paths handed to the scope-
   * resolution run for this language.
   *
   * Called first for the language's primary files, then for each batch of
   * newly discovered paths until all reachable files have been expanded:
   *   - `primaryFilePaths`      — the paths to expand in this batch.
   *   - `preExtractedByPath`    — stored ParsedFiles for this batch.
   *   - `entryFileContents`     — batch source selected by the resolver's
   *                               `postExtractSourceTextPolicy`.
   *   - `allScannedPaths`       — complete set of paths in the repository.
   *   - `resolutionConfig`      — language-specific config (tsconfig paths, …).
   *
   * Return the paths to include. The orchestrator retains previously
   * discovered paths and loads each new path's inputs before the next call.
   *
   * Vue uses this hook to collect the transitive TS/JS import closure of
   * every `.vue` file so that cross-file imports (`import { fn } from './api'`)
   * resolve correctly within a single Vue scope-resolution pass.
   *
   * This hook keeps language-specific scope-context policy inside the language
   * module, preventing shared pipeline code (`phase.ts`) from naming individual
   * languages.
   *
   * Default: undefined (use only `primaryFilePaths`).
   */
  readonly collectScopeContextPaths?: (options: {
    readonly primaryFilePaths: readonly string[];
    readonly preExtractedByPath: ReadonlyMap<string, import('cimigraph-shared').ParsedFile>;
    readonly entryFileContents: ReadonlyMap<string, string>;
    readonly allScannedPaths: ReadonlySet<string>;
    readonly resolutionConfig: unknown;
  }) => Set<string>;

  /**
   * Optional post-resolution hook for emitting language-specific graph edges
   * that cannot be derived from scope captures or import resolution alone.
   *
   * Runs AFTER all standard edge-emission passes (receiver-bound CALLS,
   * free-call fallback, references-via-lookup, and import edges). Receives
   * the fully-resolved graph, all ParsedFiles, the node lookup, the finalized
   * scope indexes, and the raw file-content map.
   *
   * Vue uses this hook to emit:
   *   - `CALLS` (`vue-template-component`) for PascalCase component elements
   *   - `BINDS_EVENT_HANDLER` for `@event="handler"` on component elements
   *   - `EMITS_EVENT` for `emit('eventName', …)` calls in script blocks
   *   - `ACCESSES` (`vue-template-attribute`) for `:prop="var"` bindings
   *
   * Unlike `emitImplicitImportEdges` and `emitHeritageEdges` (which run
   * before MRO construction), this hook runs last, after the full graph is
   * populated, so it can safely query node existence and resolved import
   * targets via `indexes.imports`.
   *
   * Default: undefined (no supplementary edges needed).
   */
  readonly emitPostResolutionEdges?: (
    graph: KnowledgeGraph,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
    indexes: ScopeResolutionIndexes,
    ctx: {
      readonly fileContents: ReadonlyMap<string, string>;
      readonly resolutionConfig?: unknown;
      /** Record source calls recognized by the provider but absent from ordinary lookup. */
      readonly recordResolutionOutcome?: ResolutionOutcomeRecorder;
      /** Observe the source declaration at the provider's actual decision,
       * before runtime target expansion or graph edge deduplication. */
      readonly recordSourceBinding?: SourceBindingRecorder;
      /** Final declaration selection for the source sites this provider requested. */
      readonly sourceBindings?: ReadonlyMap<ReferenceSite, SourceBindingResolution>;
    },
  ) => void;
}

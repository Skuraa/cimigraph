import type {
  ParsedFile,
  ImportEdge,
  GroupedImportKind,
  ParsedImport,
  ScopeId,
  SymbolDefinition,
  ReferenceSite,
  ImportItem,
} from 'cimigraph-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import type { ImportResolutionWorkspace } from './resolver-types.js';
import type { SemanticModel } from '../../model/semantic-model.js';

export interface ImportHooks {
  /** Name the files that supply what a source file takes through its on-demand
   * imports: a wildcard, or a module or package import that makes every file
   * of the module visible without binding a name per file. Only languages
   * whose on-demand imports do not execute their targets may opt in. The
   * finalizer's imports remain intact for lookup; this narrows persisted
   * File→File edges only.
   *
   * The answer governs EVERY import edge of the file whose kind is listed in
   * `onDemandImportEdgeKinds`, whatever statement produced it: an edge whose
   * target is absent from the returned set is not persisted, so an empty set
   * drops them all. A provider that cannot decide one such import must put
   * that import's targets in the set, and so must it for a target whose own
   * evidence is missing or incomplete (facts that met a form they do not
   * model, or failed to gather). Return undefined when the source file's
   * capture or binding evidence is incomplete; every edge of the file is then
   * kept.
   * `parsedFileOf` returns the parsed file of a target in the same pass, so
   * a provider can read facts the target recorded about itself
   * (`graph-bridge/on-demand-targets.ts` lists the candidates, one shared
   * list per group, so a provider can index each list once; a statement
   * split around files that bind its name yields several lists).
   *
   * Facts must survive ParsedFile hydration. The hook receives no source text,
   * must never reparse a cached file, and must not read `scopes` of any parsed
   * file: the emit phase may already have released them to disk. */
  readonly onDemandImportTargets?: (
    parsed: ParsedFile,
    indexes: ScopeResolutionIndexes,
    parsedFileOf: (filePath: string) => ParsedFile | undefined,
    /** The files the resolved references (CALLS, ACCESSES, EXTENDS,
     *  IMPLEMENTS) of a file land in: a provider that selects by its own
     *  facts can keep these too, so a reference resolution proves is never
     *  left without its import edge. */
    resolvedFilesOf?: (filePath: string) => ReadonlySet<string>,
  ) => ReadonlySet<string> | undefined;

  /** Finalized import-edge kinds whose persisted File→File edges
   * `onDemandImportTargets` governs. Default `['wildcard-expanded']`. A
   * language whose ordinary import makes every declaration of a multi-file
   * module or package visible, without binding names per file, lists the kind
   * its edges carry. Edges of any other kind are always persisted. */
  readonly onDemandImportEdgeKinds?: readonly ImportEdge['kind'][];

  /** Store a wildcard import that `resolveImportTarget` answers with a list
   * of files as ONE group over that list, instead of one import edge per
   * file. Only when finalize creates no per-name bindings for the wildcard
   * (`expandsWildcardTo` returns no names). Later resolution can still find
   * names in the reachable files; readers ask about that reachability through
   * `ImportVisibility` (`reaches`, `membership`, `forEachTarget`).
   *
   * Return the same array for every importer of the same package, so the
   * package is stored once. Finalize falls back to one edge per file for any
   * statement where its own results could differ; see
   * `FinalizeHooks.groupsWildcardTargets`. It cannot see the provider's other
   * hooks: none of them may read wildcard targets from `edgesAt`, which no
   * longer lists a grouped import. Compare both forms through the pipeline
   * before opting in. Default: one edge per file. */
  readonly groupsWildcardImportTargets?: boolean;

  /** `ParsedImport` kinds whose statements finalize may store as groups (only
   * `namespace` besides `wildcard`), under the rules of
   * `FinalizeHooks.groupsWildcardTargets`.
   * A file through which a `namespace` statement binds a definition (one
   * named after the import) keeps its own per-file edge; the runs of files
   * between such files are stored as groups. A group is left out of
   * `ImportVisibility.edgesAt`; readers that select imports by name or kind
   * read `statementsAt`, which lists each group as one statement edge, and
   * `importEdgeFiles` / `groupTargets` for its files. A provider hook that
   * reads namespace targets from `edgesAt` must move to those first. Return
   * the same array for every importer of the same module, so the module is
   * stored once; an importer inside the module it imports may get its own
   * list (the module's files without itself), which is stored apart.
   *
   * Comparing the two forms through the pipeline
   * (`CIMIGRAPH_DISABLE_IMPORT_GROUPS=1`) is not enough before opting in: a
   * reader's answer can differ without changing the graph (a claim's status,
   * for example). Run the reader-parity harness
   * (`tools/compiler-conformance/swift/test/resolution/import-reader-parity.test.ts`) and the rename
   * parity test (`test/unit/rename-swift-module-import.test.ts`) over the
   * provider's shapes. Default: none. */
  readonly groupsImportTargetKinds?: readonly GroupedImportKind[];

  /** Resolve names declared by the imported module after its files are known.
   * Shared by route handlers and ordinary scope bindings. May return the input
   * unchanged; changed bindings must be copies so extraction output and
   * parse-cache entries remain unchanged. */
  readonly resolveImportBinding?: (
    parsedImport: ParsedImport,
    resolveTargetFiles: () => readonly string[],
    sourceTextFor: (filePath: string) => string | undefined,
  ) => ParsedImport;

  /**
   * Enumerate names visible through a wildcard import after the target
   * module scope has been linked. Languages that do not support
   * wildcard-style imports leave this undefined.
   */
  readonly expandsWildcardTo?: (
    targetModuleScope: ScopeId,
    parsedFiles: readonly ParsedFile[],
  ) => readonly string[];

  /** Exact local module bindings, excluding definitions owned by nested scopes. */
  readonly moduleExports?: (file: ParsedFile) => ReadonlyMap<string, SymbolDefinition>;

  /** Filter local and transitive export names for wildcard imports. Opting in
   * applies the filter both to re-export closures and imported bindings. */
  readonly filterWildcardNames?: (
    targetModuleScope: ScopeId,
    availableNames: readonly string[],
    parsedFiles: readonly ParsedFile[],
    reexports?: { has(name: string): boolean },
  ) => readonly string[];
  /** `mergeBindings` can merge one complete ordered bucket instead of every
   * growing prefix, with identical precedence, deduplication and ordering. */
  readonly mergeBindingsAreAssociative?: boolean;

  /**
   * Optional hook to emit IMPORTS edges that no syntactic import
   * statement produces. Some languages grant files implicit visibility
   * of one another within a compilation unit (e.g. every file in a
   * build target sees its siblings' top-level declarations without an
   * explicit import). The generic import pipeline only emits File→File
   * IMPORTS edges from finalized `ImportEdge`s, so a language with this
   * implicit-visibility rule has no edge to emit through that path.
   *
   * Runs immediately after `emitHeritageEdges` (so it shares the same
   * pre-MRO surface: writable graph, parsedFiles, nodeLookup). Must be
   * idempotent — the orchestrator may invoke it more than once during
   * re-resolution. Implementations dedup their own emissions.
   *
   * `resolutionConfig` is the opaque per-workspace value returned by
   * `loadResolutionConfig` (same channel threaded into `resolveImportTarget`).
   * Swift uses it to group same-module files by the SPM target subtree;
   * languages that don't need per-workspace config ignore the trailing
   * parameter (it is optional so existing impls keep compiling).
   *
   * Default: undefined (cross-file visibility requires an explicit
   * import; the finalized-ImportEdge pipeline covers it).
   */
  readonly emitImplicitImportEdges?: (
    graph: KnowledgeGraph,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
    resolutionConfig?: unknown,
  ) => void;

  /** Refine ambiguous expressions once their imported declarations are known.
   * Return replacements for the current resolution run; extraction snapshots stay reusable. */
  readonly refineImportedReferences?: (
    files: readonly ParsedFile[],
    scopes: ScopeResolutionIndexes,
    fileContents: ReadonlyMap<string, string>,
  ) => ReadonlyMap<ReferenceSite, ReferenceSite>;

  /**
   * Whether the orchestrator should run `propagateImportedReturnTypes`
   * after finalize. Default `true`. TypeScript with explicit type
   * exports may want a different propagation strategy and opt out.
   */
  readonly propagatesReturnTypesAcrossImports?: boolean;

  /** Opt in to binding imports at their extracted lexical scope, rather than
   * publishing every file's imports at module scope. */
  readonly importsBindAtLexicalScope?: boolean;

  /** Whether class-owned definitions also populate the legacy module lookup
   * bucket. Disable when bare names must follow lexical bindings exclusively.
   * Defaults to true; synthetic declarations remain available for dispatch. */
  readonly ownedMembersBindAtModuleScope?: boolean;

  /**
   * Two `wildcard` re-exports that both DECLARE a name make it AMBIGUOUS in
   * this language — ECMAScript `export *` semantics, where the module simply
   * does not export the name and any binding is a guess. Opt-in: for a
   * language whose wildcard import is `#include`, `require` or a package
   * fan-out, the same name in two files is an overload set or a redeclaration,
   * and refusing it would delete real edges (C++ arity-narrowed overloads
   * across two headers). With unfiltered wildcards, finalize builds the module's
   * public export surface and uses it for namespace chains and named imports.
   * Also refuses a name two wildcards in one binding scope supply as different
   * declarations (Rust glob imports). Forwarded to
   * `FinalizeHooks.wildcardCollisionIsAmbiguous`.
   */
  readonly exclusiveWildcardReexports?: boolean;
  /** Stable identity of an equivalent restriction across publication paths. */
  readonly importRestrictionKey?: (
    restriction: string,
    file: string,
    workspace: ImportResolutionWorkspace,
  ) => string | undefined;
  /** Evaluate a boundary introduced by an import along a re-export chain. */
  readonly importRestrictionAdmits?: (
    restriction: string,
    declaringFile: string,
    importingFile: string,
    workspace: ImportResolutionWorkspace,
    importingScope?: ScopeId,
    source?: ParsedImport,
  ) => boolean;
  /** Declarations contributed by the module itself under this name. */
  readonly moduleItemsNamed?: (
    targetModuleScope: ScopeId,
    name: string,
    parsedFiles: readonly ParsedFile[],
  ) => readonly SymbolDefinition[];
  /** An exact selection for a named import into a nested module. */
  readonly namedItems?: (
    parsedImport: ParsedImport,
    targetFile: string,
    importingFile: string,
    workspace: ImportResolutionWorkspace,
  ) => readonly (SymbolDefinition | ImportItem)[] | undefined;
  /** The named surface of a wildcard's target scope. */
  readonly wildcardItems?: (
    parsedImport: ParsedImport,
    targetFile: string,
    importingFile: string,
    parsedFiles: readonly ParsedFile[],
    workspace: ImportResolutionWorkspace,
  ) => ReadonlyMap<string, readonly (SymbolDefinition | ImportItem)[]> | undefined;

  /**
   * A named import or named re-export can only bind to a MODULE-LEVEL
   * declaration of the target file — ECMAScript semantics, where
   * `import { x }` never reaches a class member. Opt-in: languages that bind
   * module-level members by bare name (static members, module functions)
   * leave it off. Forwarded to `FinalizeHooks.namedImportsBindTopLevelOnly`.
   */
  readonly namedImportsBindTopLevelOnly?: boolean;

  /**
   * Export names `export * from M` never carries into the re-exporting
   * module, although `M` publishes them through `moduleExports` — ECMAScript's
   * `default`. Forwarded to `FinalizeHooks.wildcardReexportExcludedNames`.
   */
  readonly wildcardReexportExcludedNames?: ReadonlySet<string>;

  /**
   * True when a WRITE site is the language's module-export DECLARATION written
   * through a qualified receiver — CommonJS `module.exports.name = …` — rather
   * than a write to a member of some value.
   *
   * Instrumentation only. Consulted after the receiver-bound cases have all
   * failed to type the receiver, to keep the declaration out of the
   * `receiver-unresolved` drops: the receiver is the module's own export
   * object, not a value whose type was lost. It neither emits an edge nor marks
   * the site handled, so whatever the later passes do with the site is
   * unchanged. Omit to record every such site as a drop.
   */
  readonly isModuleExportAssignment?: (
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    parsed: ParsedFile,
  ) => boolean;

  /**
   * Whether the compound-receiver resolver should walk up from a
   * class scope to ancestor (Module) scopes when looking up a
   * method's return-type typeBinding. Default `false`.
   *
   * Set `true` only when the provider stores method return-type
   * bindings on the enclosing Module scope rather than on the class
   * scope. Without this walk-up, chain resolution fails for methods
   * whose return types were hoisted to module scope.
   *
   * Providers that attach return-type bindings directly to the class
   * scope leave this undefined — enabling the walk-up for them would
   * add an unnecessary branch and risk picking up unrelated module-
   * level bindings.
   *
   * The hoisted bindings are keyed by bare member name, so on its own the
   * walk-up accepts whatever binding of that name it meets first — see
   * `hoistedTypeBindingsRequireOwner` for the guard.
   */
  readonly hoistTypeBindingsToModule?: boolean;

  /**
   * With `hoistTypeBindingsToModule`, accept a hoisted binding only when a
   * member of the asked-about class declared it. Default `false`.
   *
   * The Module scope holds one hoisted binding per member NAME, so with
   * `class A { getUser(): User }` and `class B { getUser(): Admin }` in one
   * file only B's survives, and the plain walk-up types `a.getUser()` as
   * `Admin`. It does the same with an imported top-level function of that
   * name, or for a class that has no such member at all. With this toggle,
   * authoritative owner-scoped method lookup first selects a unique member
   * and reads its exact declared return fact. When that fact is absent, a
   * hoisted binding counts only if its `bindingRange` encloses that member's
   * declaration. A known ambiguous or untyped member stops ancestor fallback.
   *
   * Where the provider emits exact declaration return facts, those facts recover
   * overwritten bindings for both A and B. A provider without them conservatively
   * declines the overwritten owner.
   * Multiple declarations sharing one graph ID remain ambiguous. Intermediate
   * hops decline inherited overloads without a proven zero-argument signature.
   * Exact-callee assignment replay can retain matching complete captured
   * parameter metadata, including variadic signatures. Reading a method
   * reference does not invoke its return type. Languages that rely on the plain
   * walk-up leave this off; its behaviour is unchanged.
   */
  readonly hoistedTypeBindingsRequireOwner?: boolean;

  /**
   * Optional: bind for-range loop variables to their element/value types.
   * Languages like Go need to resolve `for _, v := range m` where `m` is
   * `map[K]V` — the variable `v` should bind to `V`. Runs after finalize,
   * before resolution passes. Mutates scope typeBindings via the Map cast
   * convention (see Invariant I8).
   * Default: undefined (no range variable binding).
   */
  readonly populateRangeBindings?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    ctx: {
      /** Read-only member lookup for a range expression whose type depends on overload selection. */
      readonly model?: SemanticModel;
      readonly fileContents: ReadonlyMap<string, string>;
      readonly treeCache?: { get(filePath: string): unknown };
    },
  ) => void;

  /** Select exact references whose binding is needed even when graph edges are streamed. */
  readonly postResolutionBindingSites?: (files: readonly ParsedFile[]) => Iterable<ReferenceSite>;
}

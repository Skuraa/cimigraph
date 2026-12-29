import type {
  SymbolDefinition,
  CallResultAssignmentSite,
  ParsedFile,
  ScopeId,
  NameLookupOptions,
  ReferenceSite,
} from 'cimigraph-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { UnqualifiedCallResolution } from './resolver-types.js';

export interface CallHooks {
  /**
   * Add provider-specific callable value targets beyond the shared
   * Function/Method/Constructor set. This is intentionally a predicate hook:
   * shared flow analysis never branches on a language name or syntax kind.
   */
  readonly isCallableValueTarget?: (def: SymbolDefinition) => boolean;

  /**
   * Whether the compound-receiver resolver should fall back to
   * walking field types when method lookup on the receiver's class
   * fails (the "Phase-9C unified fixpoint" heuristic). Default
   * `true`. Strictly-typed languages should set `false` because the
   * heuristic can produce edges that wouldn't survive a real type
   * check.
   */
  readonly fieldFallbackOnMethodLookup?: boolean;

  /**
   * Whether an extracted call-result assignment takes part in this run. A
   * provider may extract a site that stands only where its own validation
   * (`populateNamespaceSiblings`, `populateRangeBindings`) removed another
   * binding it extracted for the same name. Consulted once per site after
   * those hooks and before any call-result binding is cleared or applied; a
   * site it refuses neither clears that binding nor holds back a receiver
   * read through it. No hook: every site takes part.
   */
  readonly callResultAssignmentApplies?: (
    assignment: CallResultAssignmentSite,
    scopes: ScopeResolutionIndexes,
  ) => boolean;

  /**
   * Allow free-call emission to fall back to a unique workspace-wide
   * callable match when lexical/import bindings miss. Kept opt-in
   * because this mirrors legacy resolver behavior for some languages
   * but is too loose as a default for strict module systems.
   */
  readonly allowGlobalFreeCallFallback?: boolean;

  /**
   * Veto for a single `allowGlobalFreeCallFallback` guess.
   *
   * The fallback picks a callable because its SIMPLE NAME is unique in the
   * workspace — it consults no import and no scope chain. For most languages a
   * large share of those guesses are not merely unlikely but IMPOSSIBLE: Go
   * cannot call an unexported identifier from another package, ESM cannot see a
   * name it did not import, Rust cannot reach an item with no `use` path. This
   * hook is where a language states those rules, so the shared pass can drop
   * the edge instead of publishing a guess that the language forbids.
   *
   * Return `false` to REFUSE (no edge, recorded as `fallback-refused`). Return
   * `true`, or leave the hook undefined, to emit the labeled
   * `global-name-fallback` edge. **Only answer `false` when the call is
   * impossible, not when it is merely unproven** — a wrongly-refused candidate
   * is a lost real edge, whereas a wrongly-allowed one is at least labeled and
   * excluded from flows.
   *
   * Deliberately NOT folded into `isCallableVisibleFromCaller`: that hook also
   * gates precise dispatch paths (implicit-this, member calls), so a rule
   * written for the name-guess tier would silently suppress resolved edges too.
   *
   * `parsedFileOf` reaches the CANDIDATE's parse result — a language whose rule
   * depends on declaration-side facts not carried by `SymbolDefinition` (for
   * example Rust's `pub` form) needs it. `isExported` is the tri-state export
   * marker when the language supplies one; this hook still needs the parse for
   * visibility facts that marker does not represent. It returns `undefined`
   * for a path outside this pass's file set; treat that as "cannot decide"
   * and allow.
   */
  readonly isGlobalNameFallbackPlausible?: (ctx: {
    readonly scopes?: ScopeResolutionIndexes;
    readonly callerParsed: ParsedFile;
    readonly candidate: SymbolDefinition;
    /** Opaque workspace metadata from this provider's loadResolutionConfig. */
    readonly resolutionConfig?: unknown;
    readonly parsedFileOf: (filePath: string) => ParsedFile | undefined;
    /**
     * Raw source of any parsed file, for languages whose visibility rule needs
     * a declaration the parse does not carry (Go's package clause: a test file's
     * `package foo_test` is a different package from its directory's `foo`).
     * Absent when the pipeline has no contents at hand; hooks must then answer
     * from paths alone and, when undecidable, allow.
     */
    readonly sourceTextOf?: (filePath: string) => string | undefined;
    /**
     * The call site, so a language can tell a BARE name from a PATH-QUALIFIED
     * one. Both reach this tier — a qualified call whose qualifier the resolver
     * could not follow falls through to the bare-name search with only its tail
     * name — but they are not the same claim. Rust's `User::new(...)` named its
     * type in source, so refusing it for lacking a `use` of the module would
     * delete an edge the source spells out.
     */
    readonly site: {
      readonly name: string;
      readonly rawQualifiedName?: string;
      /** Lexical call-site scope; absent only for legacy/synthetic hook callers. */
      readonly inScope?: ScopeId;
    };
  }) => boolean;

  /**
   * In this language every `Method` belongs to a class instance, so a
   * FREE (receiver-less) call may resolve to a `Method` only when the
   * caller's enclosing class chain — the class itself plus its MRO —
   * contains the method's owner (#2550). Suppresses the finalize-bucket
   * leak where an unqualified call matched any same-file method by bare
   * name (`materializeBindings` flattens every declaration onto module
   * scope). Java opts in; C# is the intended next adopter.
   *
   * NOT implemented via `LanguageProvider.builtInNames`: that mechanism
   * has unrelated consumers (`parse-worker`'s call-site extraction gate
   * suppresses member calls too; `type-env`'s return-type lookup) which
   * assume a flagged name is never a real repository declaration —
   * false for common method names like `run`/`get`/`compare` (verified
   * regression).
   */
  readonly freeCallsRequireInstanceOwnership?: boolean;

  /** Apply the resolver's language-specific arity verdict to cross-file functions
   * before selecting the target of a free call. */
  readonly checkCrossFileFunctionArity?: boolean;

  /**
   * Optional predicate to identify definitions with file-local linkage
   * (e.g. C `static` functions). When provided, `pickUniqueGlobalCallable`
   * excludes defs where `isFileLocalDef(def) === true` and the def lives
   * in a different file from the caller. This prevents the global free-call
   * fallback from creating CALLS edges to file-local symbols that are
   * logically invisible from the caller's translation unit.
   *
   * Languages without file-local linkage semantics leave this undefined.
   */
  readonly isFileLocalDef?: (def: SymbolDefinition) => boolean;

  /**
   * Optional precise linkage predicate used when callable-value flow joins a
   * declaration graph node (for example a C/C++ prototype in a caller file)
   * to its out-of-file definition. Unlike `isFileLocalDef`, this hook MUST
   * answer only language-level internal/file-local linkage. It must not fold
   * in broader unqualified-name visibility rules such as namespace or member
   * lookup: an explicit declaration already establishes caller visibility.
   *
   * C and C++ provide this hook for `static` free functions. Languages whose
   * declaration/definition identity is already represented by imports or one
   * graph node leave it undefined, disabling cross-file prototype joining.
   */
  readonly hasFileLocalCallableLinkage?: (def: SymbolDefinition) => boolean;

  /**
   * Optional predicate to identify members for which dispatch through
   * an instance receiver is **invalid at the language level** — i.e.
   * calling `instance.member()` would be a compile error or a
   * type-system violation, even if a member of that name exists on
   * the receiver's class. When provided, the receiver-bound calls
   * pass filters out such members at every instance-receiver dispatch
   * case (Case 0 compound receiver, Case 3b chain-typebinding, Case 4
   * simple typeBinding, Case 5 value-receiver bridge) so the resolver
   * does not emit a misleading `CALLS` edge for a call site the
   * language itself would reject.
   *
   * **Reserved for the "instance receiver is invalid" semantic only.**
   * Hooks for languages where static / class-level members are still
   * legally callable through an instance (Python `@staticmethod`,
   * JavaScript `static` methods accessed via the prototype chain in
   * some lookup paths) should return `false` for those members — the
   * filter would silently suppress legitimate edges otherwise. The
   * canonical fit today is Kotlin companion-object methods, where
   * `instance.companionMethod()` is a compile error.
   *
   * Case 2 (class-name receiver) is intentionally unaffected: a call
   * through the class name (`Foo.staticMethod()`) is a legitimate
   * dispatch.
   *
   * Case 0.5 (implicit `this` receiver) currently fires only for
   * languages with `resolveThisViaEnclosingClass === true` (C++ at
   * time of writing), none of which expose static-only semantics. A
   * future language that enables BOTH `resolveThisViaEnclosingClass`
   * AND `isStaticOnly` must wire the filter into Case 0.5's chain
   * walk too — see the inline note in `receiver-bound-calls.ts`.
   *
   * Languages without static-only semantics leave this undefined and
   * the legacy unfiltered behavior applies (every owned member of the
   * receiver class is a dispatch candidate).
   */
  readonly isStaticOnly?: (def: SymbolDefinition) => boolean;

  /**
   * Optional predicate to gate free-call fallback emission by caller-side
   * visibility. When provided, `pickUniqueGlobalCallable` rejects candidates
   * the caller cannot legally reach — e.g., a PHP function in a different
   * namespace with no `use function` import, which PHP runtime would treat
   * as `Call to undefined function`. Returning `false` blocks the candidate;
   * returning `true` allows it; undefined-default keeps current behavior
   * (no visibility filtering, equivalent to "all candidates visible").
   *
   * The hook receives the caller's `ParsedFile` (so it can consult
   * `parsedImports`, `moduleScope`, etc.) and the candidate `SymbolDefinition`.
   * The predicate must be pure: same inputs → same answer.
   *
   * Languages without namespace-scoped function resolution leave this undefined.
   */
  readonly isCallableVisibleFromCaller?: (ctx: {
    readonly callerParsed: ParsedFile;
    readonly candidate: SymbolDefinition;
    /** Arity of the actual call, when known. A visibility veto must not
     *  infer applicability from a name match alone. */
    readonly callArity?: number;
    /** Caller's enclosing scope id. Languages that gate visibility on
     *  caller scope (e.g. C++ two-phase template lookup) consult it;
     *  others ignore. Optional so existing implementations stay valid. */
    readonly callerScope?: ScopeId;
    /** ScopeResolutionIndexes for scope-tree walks. Optional for the
     *  same reason as `callerScope`. */
    readonly scopes?: ScopeResolutionIndexes;
  }) => boolean;

  /**
   * Optional argument-dependent-lookup (ADL / Koenig lookup) hook for
   * languages with C++-style associated-namespace candidate addition.
   *
   * Runs in the free-call fallback alongside ordinary unqualified lookup.
   * The fallback merges ordinary candidates with ADL candidates and applies
   * overload narrowing over the union.
   *
   * The hook inspects the call site's argument types, computes the
   * associated namespace set, and returns either:
   *   - an array of candidate `SymbolDefinition`s to add to the
   *     ordinary-lookup candidate pool.
   *   - `undefined` when ADL contributes no candidates.
   *
   * Languages without C++-style ADL leave this undefined. The
   * cross-language contract is "additive tier" — defining the hook never
   * removes candidates the prior tier would have produced.
   */
  readonly resolveAdlCandidates?: (
    site: {
      readonly name: string;
      readonly arity?: number;
      readonly argumentTypes?: readonly string[];
      readonly atRange: {
        readonly startLine: number;
        readonly startCol: number;
      };
    },
    callerParsed: ParsedFile,
    scopes: ScopeResolutionIndexes,
    parsedFiles: readonly ParsedFile[],
  ) => readonly SymbolDefinition[] | undefined;

  /**
   * Ordinary lexical lookup paired with `resolveAdlCandidates`. The provider
   * preserves shared name-claim selection, then normalizes its declarations
   * and reports whether the selected tier blocks argument-dependent lookup.
   * Both hooks must be supplied to enable that additional candidate tier.
   */
  readonly resolveOrdinaryCallables?: (
    startScope: ScopeId,
    name: string,
    scopes: ScopeResolutionIndexes,
    options?: NameLookupOptions,
  ) => {
    readonly callables: readonly SymbolDefinition[];
    readonly nonCallableFound: boolean;
    readonly blockScopeDeclFound: boolean;
  };

  /**
   * After merging ordinary and argument-dependent lookup, let the provider
   * combine declarations it can prove refer to one callable. Preserve
   * overloads and ambiguous definitions for the normal narrowing pass.
   */
  readonly collapseCallableRedeclarations?: (
    defs: readonly SymbolDefinition[],
    scopes: ScopeResolutionIndexes,
  ) => readonly SymbolDefinition[];

  /** A selected declaration may fail to identify an invocable target at this
   * site. A provider can prove the arguments inapplicable or report an unknown
   * callable identity. Omission retains the selection. */
  readonly invocationRejection?: (
    definition: SymbolDefinition,
    site: ReferenceSite,
    callerFilePath: string,
    scopes: ScopeResolutionIndexes,
  ) => 'inapplicable' | 'unknown' | undefined;

  /** Identify the binary declaration of a call with no workspace receiver
   * target. Its signature is diagnostic evidence; it has no source graph node. */
  readonly externalCallTarget?: (
    filePath: string,
    name: string,
    range: ReferenceSite['atRange'],
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => string | undefined;
  /** A rejected override cannot produce a value for a following member access. */
  readonly isMethodReturnUnavailable?: (
    method: SymbolDefinition,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => boolean;

  /** Resolve an unqualified call before implicit-receiver owner pruning.
   * Undefined declines handling; every returned result is authoritative and
   * must not resume first-match or global-name fallback. */
  readonly resolveUnqualifiedCall?: (
    callsite: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => UnqualifiedCallResolution | undefined;
}

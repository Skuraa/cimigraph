import type { ParsedFile, SymbolDefinition, ReferenceSite, ScopeId } from 'cimigraph-shared';
import type {
  ConstructorCallSite,
  QualifiedConstructorResult,
  ReceiverMemberResolution,
} from './resolver-types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';

export interface ConstructionHooks {
  /**
   * When true, a constructor-form call `Type(...)` links to the Class def
   * itself rather than its explicit Constructor def. Default
   * (undefined/false) targets the explicit Constructor when one exists,
   * else falls back to the Class. Languages whose call graph models
   * `Type(...)` as a reference to the type (not its initializer) — e.g.
   * Swift — opt in.
   */
  readonly constructorCallTargetsClass?: boolean;

  /** A bare constructor's selected type may come from a file-wide import or local binding.
   * Return false only when the declaration is provably invisible at this site. */
  readonly isBareConstructorCandidatePlausible?: (ctx: {
    readonly callerParsed: ParsedFile;
    readonly candidate: SymbolDefinition;
    readonly workspaceParsedFiles: readonly ParsedFile[];
    readonly site: ReferenceSite;
    readonly resolutionConfig?: unknown;
  }) => boolean;

  /**
   * Resolve a written constructor path in the caller's lexical scope and compilation.
   * A call written with a bare name passes that name.
   * Return one declaration list per selected type. A type split across files forms one
   * list. Each compilation of a file can select a different type that the call constructs.
   * Return an empty list for an unresolved path or undefined to defer to ordinary lookup.
   * A provider that decides the call itself returns `{ resolution, additionalTargets? }`.
   * That decision is final and uses the ordinary call outcome recorder.
   */
  readonly resolveQualifiedConstructor?: (ctx: {
    readonly callerParsed: ParsedFile;
    readonly callerScope?: ScopeId;
    readonly workspaceParsedFiles: readonly ParsedFile[];
    readonly rawQualifiedName: string;
    readonly call?: ConstructorCallSite;
    readonly resolutionConfig?: unknown;
  }) => QualifiedConstructorResult | undefined;

  /**
   * When true, the CALLS edge emitted for a constructor-form site
   * (`callForm === 'constructor'`) carries ` (constructor)` appended to its
   * `reason` — `local-call (constructor)`, `import-resolved (constructor)`,
   * `scope-resolution: call (constructor)` — so a consumer can tell
   * "constructs an instance of" apart from "invokes" on the edge alone.
   *
   * Opt-in because the unsuffixed strings are a pinned contract: the legacy
   * DAG vocabulary (`'import-resolved' | 'local-call' | …`, see the
   * same-graph guarantee above) is asserted verbatim by consumers and by the
   * per-language resolver suites, constructor sites included. A language
   * that links a construction site to the TYPE node itself — a struct
   * literal `T{…}` in Zig, where nothing but the marker distinguishes the
   * edge from an invocation in the schema (PR #1432 review) — opts in; the
   * default leaves every existing edge byte-identical.
   *
   * The marker rides in `reason` because relationships carry no arbitrary
   * properties (adding one moves SCHEMA_FINGERPRINT — the IMPLEMENTS
   * `-pointer` precedent in `pipeline/run.ts`). Applies to the free-call
   * fallback, the reference bridge and the receiver-bound paths — a
   * namespace-qualified literal (`mod.T{…}`, Case 1), a type nested in the
   * receiver's class (`A.Item{}`, Case 2) and a dotted type binding (Case 3)
   * all go through `constructionSiteReason` — so an opted-in provider sees
   * one vocabulary whichever path resolved the site.
   */
  readonly markConstructionSites?: boolean;

  /**
   * How this language spells a construction expression, so the compound
   * receiver resolver can type an INLINE constructor receiver — the
   * `Service(db).do_work()` shape, where the receiver is the constructed
   * value itself rather than a binding that holds it (#2708).
   *
   * The rule is the same in every language ("constructing a class yields
   * an instance of that class"); only the surface syntax differs, so the
   * syntax is declared here and the rule lives once in
   * `resolveCompoundReceiverClass`:
   *
   *   - `bare: true`      — `Service(db).m()`     (Python)
   *   - `keyword: 'new'`  — `new Service(db).m()` (JS/TS, C#)
   *   - `selector: 'new'` — `Service.new.m()`     (Ruby)
   *
   * Java is deliberately NOT wired even though it spells construction with
   * `new`: its capture layer already rewrites an `object_creation_expression`
   * receiver to the constructed type's simple name (#2564), so the raw
   * `new Svc()` text never reaches this resolver and the declaration would be
   * unreachable. Measured both ways — Java resolves the shape identically with
   * and without it.
   *
   * Opting in is per-language ON PURPOSE rather than universal, for two
   * reasons. Correctness: `bare` would mistype `stat(&st).field` in C,
   * where a struct and a function may share a name and the free call is
   * NOT a construction. Evidence: PHP, Swift and Dart already
   * resolve this shape through their own capture-side paths (verified
   * per language — the receiver typing here changed nothing for them),
   * so they stay unwired rather than carrying a redundant declaration.
   *
   * `keyword` and `selector` only affect receiver TYPING. `bare` also links
   * the call itself: a free call whose name binds exactly one class, and no
   * callable, emits a CALLS edge to that class (#3950). Which node a
   * construction call links to is a separate question, owned by
   * `constructorCallTargetsClass`. Path-syntax constructors (Rust
   * `Foo::new(x)`) are not covered — they are not member calls and never
   * reach this resolver.
   */
  readonly constructionSyntax?: {
    /** A free call naming a class constructs it: `Service(db)`. */
    readonly bare?: boolean;
    /** Prefix keyword form: `new Service(db)`. */
    readonly keyword?: string;
    /** Member-selector form on the class itself: `Service.new(db)`.
     *  Applies only when the receiver names the CLASS — `factory.new` is an
     *  ordinary call to a member named `new` on an instance and keeps normal
     *  member resolution. KNOWN LIMITATION: a class that OVERRIDES the
     *  selector at class level (Ruby `def self.new` returning some other
     *  type) is still read as construction, because the scope model records
     *  no staticness for a member, so `def new` and `def self.new` are
     *  indistinguishable here. Modelling that needs per-member staticness
     *  from the language provider first. */
    readonly selector?: string;
  };

  /** Check construction once the written type has been resolved. An empty list permits a provider to check an implicit constructor.
   * A rejection is authoritative. Undefined keeps the shared arity-based lookup. */
  readonly resolveConstructorCall?: (
    owner: SymbolDefinition,
    constructors: readonly SymbolDefinition[],
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => ReceiverMemberResolution | undefined;
}

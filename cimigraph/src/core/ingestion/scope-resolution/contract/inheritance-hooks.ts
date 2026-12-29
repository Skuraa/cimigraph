import type { KnowledgeGraph } from '../../../graph/types.js';
import type {
  ParsedFile,
  ScopeId,
  SymbolDefinition,
  TypeRef,
  ReferenceSite,
} from 'cimigraph-shared';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { HeritageTypeArgumentSink } from '../utils/generic-instantiation.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type {
  ReceiverMemberResolution,
  ArityVerdict,
  StructuralImplementationResult,
} from './resolver-types.js';

export interface InheritanceHooks {
  /**
   * Optional parallel MRO that EXCLUDES mixin-like augmentation (e.g., PHP
   * traits). Returns the inheritance-only ancestor chain — the same kind
   * of map as `buildMro` but built only from inheritance edges (EXTENDS).
   *
   * Used by the shared super-branch dispatch in `receiver-bound-calls`
   * so that `parent::method()` walks the inheritance chain only, not the
   * trait-augmented one. PHP semantics: `parent::` explicitly bypasses
   * traits, even when a composed trait shadows a same-named parent method.
   *
   * Languages without mixin-like semantics leave this undefined — callers
   * fall back to `buildMro`/`mroFor`, which for those languages is already
   * the inheritance chain.
   */
  readonly buildExtendsOnlyMro?: (
    graph: KnowledgeGraph,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
  ) => Map<string /* DefId */, string[] /* ancestor DefIds */>;

  /**
   * Optional pre-MRO hook to emit heritage edges (IMPLEMENTS) that the
   * generic `preEmitInheritanceEdges` pass cannot produce. Runs AFTER
   * `preEmitInheritanceEdges` (which emits EXTENDS from `@reference.inherits`
   * sites) and BEFORE `buildMro` (which reads the graph for EXTENDS +
   * IMPLEMENTS). Languages whose heritage declarations are syntactic method
   * calls rather than grammar-level heritage clauses (e.g., Ruby
   * `include`/`extend`/`prepend`) use this hook to emit IMPLEMENTS edges
   * from parsed import or reference data.
   *
   * Receives the graph (writable), parsedFiles, nodeLookup, and the finalized
   * `ScopeResolutionIndexes` — the same scope/import/def model
   * `preEmitInheritanceEdges` resolves against, and already a first-class part
   * of this contract (the structure/binding hooks below take it too), so the
   * trailing `scopes` parameter is not a new type dependency here. It is
   * appended and optional so implementations that don't need scope-aware
   * resolution keep their narrower signature.
   *
   * `scopes` has exactly ONE consumer: the Rust resolver — see
   * `emitRustTraitImplEdges` in languages/rust/scope-resolver.ts — which
   * resolves `impl T for S` trait/struct names through the scope chain +
   * import-aware disambiguation (refusing ambiguous matches) instead of a
   * global last-write-wins simple-name index (#1951). Other implementations
   * (e.g. Ruby `include`/`extend`/`prepend`) ignore it and keep the 3-arg
   * shape. Must be idempotent (the orchestrator may call it more than once
   * during re-resolution).
   *
   * `recordTypeArguments` is the same sink `preEmitInheritanceEdges` writes to:
   * the generic INSTANTIATION a heritage clause was written with, so
   * interface-dispatch fan-out can refuse an implementor of an incompatible one
   * (#2912). An implementation that emits an edge for a generic base
   * (`impl Validator<String> for V`, `class V implements Validator<String>`)
   * should call it with the same (source, target) graph ids it just used;
   * anything not recorded reads as "unknown" and keeps the pre-#2912 fan-out.
   * Ignoring it entirely is correct for a language whose heritage carries no
   * type arguments (Ruby `include`).
   *
   * Default: undefined (no extra heritage edges needed).
   */
  readonly emitHeritageEdges?: (
    graph: KnowledgeGraph,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
    scopes?: ScopeResolutionIndexes,
    recordTypeArguments?: HeritageTypeArgumentSink,
  ) => void;

  /**
   * Optional context-aware variant of `isSuperReceiver`. When defined,
   * the receiver-bound-calls pass prefers this hook over the simple
   * `isSuperReceiver(text)` form. Languages where super classification
   * is purely text-driven (Python, Java, PHP) omit this hook and the
   * simple form is used unchanged.
   *
   * C++ uses this to distinguish `Base::method()` (super call when
   * `Base` is in the caller's MRO) from `Singleton::getInstance()`
   * (ordinary namespace-qualified call). Without this, the regex
   * heuristic `/^[A-Z]\w*::/` misclassifies any uppercase-qualified
   * call as a super-receiver call and routes it through the wrong
   * resolution branch.
   *
   * Returns `true` ONLY when:
   *   - the receiver text parses as `<Name>::<...>` (or another super-
   *     form the language recognizes), AND
   *   - `<Name>` resolves (via scope chain) to a class-like def, AND
   *   - that class is in the MRO of the caller's enclosing class.
   *
   * Returns `false` for namespace-qualified calls, unresolved names,
   * class-qualified calls where the class is NOT in the caller's MRO,
   * and any text the simple `isSuperReceiver` hook also rejects.
   */
  readonly isSuperReceiverInContext?: (
    receiverText: string,
    callerScope: ScopeId,
    scopes: ScopeResolutionIndexes,
  ) => boolean;

  /** Whether an unqualified call inside a type may dispatch to an inherited
   * instance method. Languages such as Swift allow implicit-self lookup,
   * while Python/JavaScript/PHP require an explicit receiver. */
  readonly implicitThisWalksMro?: boolean;

  /** Interface members in this language have no runtime implementation of their own. */
  readonly interfaceMembersAreTypeOnly?: boolean;

  /** Find an implementation of an already selected compile-time signature.
   * This is override matching, not overload applicability at a runtime subtype.
   * Undefined means no matching implementation; unknown retains a boundary. */
  readonly resolveSelectedMethodImplementation?: (
    selected: SymbolDefinition,
    owner: SymbolDefinition,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => ReceiverMemberResolution | undefined;

  /**
   * Opt a receiver type fact into subtype dispatch when Case 4 resolves the
   * receiver's declared class but finds no same-named member on that class or
   * its ancestors. The shared pass walks the concrete subtype closure and
   * emits up to the shared fan-out cap of unique, arity-compatible
   * implementations it can prove.
   *
   * This is deliberately a predicate rather than a language check in shared
   * ingestion. Dynamic languages can enable only type facts whose runtime
   * class may legally supply a member absent from the declared owner (Python's
   * synthesized instance-receiver binding, for example). A declined receiver
   * retains the existing owner/MRO behavior byte-for-byte.
   *
   * `callerIsStatic` is the existing graph-node fact for the callable that
   * contains the site. `receiverBindingIsStatic` is the corresponding fact
   * for the callable where the receiver TypeRef was declared. The latter is
   * load-bearing for closures that inherit an outer receiver binding. Either
   * is undefined when its callable cannot be resolved; providers using these
   * facts to distinguish dispatch kinds should fail closed. `memberName` and
   * `callArity` are the already-captured site facts; providers may return
   * `'suppress'` when those facts prove the language cannot safely infer a
   * subtype target but receiver-blind fallback would be wrong.
   *
   * When enabled, a no-target or overload-ambiguous result is a definitive
   * receiver-bound miss: the pass records a suppression and marks the site
   * handled so receiver-blind name fallback cannot mint a false exact edge.
   */
  readonly resolveMissingReceiverMembersFromSubtypes?: (
    typeRef: TypeRef,
    context: {
      readonly callerIsStatic: boolean | undefined;
      readonly receiverBindingIsStatic: boolean | undefined;
      readonly memberName: string;
      readonly callArity: number | undefined;
    },
  ) => boolean | 'suppress';

  /**
   * Optional language-specific compatibility check for each candidate found by
   * `resolveMissingReceiverMembersFromSubtypes`. It runs in addition to ordinary
   * arity filtering. `unknown` suppresses the whole inferred site rather than
   * publishing a partial subtype fan-out as complete.
   *
   * Python uses this with private capture-side-channel facts to prove that an
   * ordinary positional call fits a target's positional parameter capacity,
   * without adding argument-kind fields to the public `ReferenceSite` schema.
   */
  readonly missingReceiverSubtypeCandidateCompatibility?: (
    callsite: ReferenceSite,
    candidate: SymbolDefinition,
    context: { readonly callerFilePath: string },
  ) => ArityVerdict;

  /** Global token pattern for a provider-validated type expression. A match
   * spans a complete name, including qualifiers, so only free formals bind.
   * Decline when the argument or expression lacks stable declaration identity. */
  readonly qualifiedHeritageTypePattern?: (
    type: string,
    bindings: ReadonlyMap<string, string | null>,
    shadowed?: ReadonlySet<string>,
  ) => RegExp | undefined;

  /** This composite requires the provider’s canonical spelling for heritage comparison. */
  readonly needsHeritageTypeNormalization?: (type: string) => boolean;

  /** A composite method signature needs the names bound in its own declaration. */
  readonly needsScopedOverrideType?: (type: string) => boolean;
  /** Provider-recognized type operand sites when a composite also declares identifiers. */
  readonly heritageTypeOperands?: (
    type: string,
    bindings: ReadonlyMap<string, string | null>,
    shadowed?: ReadonlySet<string>,
  ) => Iterable<RegExpExecArray> | undefined;

  /** Specialize an outer nullable formal according to its declaration's constraints. */
  readonly specializeNullableHeritageFormal?: (
    owner: SymbolDefinition,
    formal: string,
    actual: string,
  ) => string | null;
  /** Canonical comparison spelling, or null when a declaration cannot establish its type identity. */
  readonly normalizeNullableHeritageSignature?: (
    type: string,
    declaration?: { scope: ScopeId; indexes: ScopeResolutionIndexes },
  ) => string | null;

  /**
   * Optional fallback for an UNQUALIFIED inheritance base that the shared
   * chain (`resolveInheritanceBaseInScope`) could not bind. Consulted only by
   * the inheritance pre-pass, which runs before `populateNamespaceSiblings`:
   * a base visible solely through that implicit rule (`class C extends B`,
   * `B` declared in another file of the same namespace) otherwise reaches only
   * the workspace-unique simple-name fallback, which any other namespace
   * declaring a `B` defeats — no inheritance edge, so an empty MRO.
   *
   * The pre-pass skips the hook when the chain bound a base, when the base is
   * written qualified, or when the site holds an explicit name claim (an
   * import that shadows the implicit rule), so it can add an edge but never
   * retarget one. Answer with `resolveSameNamespaceInheritanceBase`
   * (`scope/walkers.ts`) given the provider's namespace fact, or `undefined`
   * to decline.
   */
  readonly resolveImplicitInheritanceBase?: (
    baseName: string,
    derivingClass: SymbolDefinition,
    scopes: ScopeResolutionIndexes,
    /** Written base evidence, including generic arity. Providers that require
     * this evidence must decline when a direct caller omits it. */
    site?: ReferenceSite,
  ) => SymbolDefinition | undefined;

  /**
   * Optional: detect structural (duck-typing) interface implementations.
   * Languages like Go use structural typing — a struct satisfies an
   * interface if its method set is a superset, without an explicit
   * `implements` keyword. Runs after finalize, before resolution passes.
   * Returns: Map<interface_DefId, StructuralImplementor[]>, where each entry
   * names the implementing type AND the form in which it implements.
   *
   * `receiverForm` is not a confidence signal — it is the language's own
   * distinction. In Go the method set of `T` and of `*T` differ (a
   * pointer-receiver method belongs only to `*T`), so `receiverForm: 'pointer'`
   * means the VALUE type does not implement the interface and only `*T` does.
   * `'value'` means both do. Consumers that only want blast radius can ignore
   * it; consumers reasoning about assignability must not.
   *
   * Default: undefined (no structural interface detection).
   */
  readonly detectInterfaceImplementations?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) => StructuralImplementationResult;
}

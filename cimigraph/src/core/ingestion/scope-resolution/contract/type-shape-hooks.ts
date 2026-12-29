import type {
  ReferenceSite,
  SymbolDefinition,
  ConstraintContext,
  ScopeId,
  TypeRef,
} from 'cimigraph-shared';
import type {
  ArityVerdict,
  ElementAccessRoute,
  UnionReceiverContext,
  UnionReceiver,
} from './resolver-types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ConversionRankFn } from '../passes/overload-narrowing.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { DecorationStripper } from '../scope/walkers.js';

export interface TypeShapeHooks {
  /**
   * Per-language constraint compatibility between a callsite and a
   * candidate `def` that carries `templateConstraints` metadata.
   * Mirrors `arityCompatibility` semantics: the three-valued verdict
   * MUST treat `'unknown'` as keep-candidate (monotonicity — adding
   * a predicate can only narrow correctly, never produce a wrong
   * edge). Consulted by `narrowOverloadCandidates` after the arity
   * and parameter-type filters.
   *
   * Optional. Languages without constrained-overload semantics
   * (SFINAE, `requires` clauses, trait bounds, conditional types)
   * leave this undefined and the constraint filter is a pass-through.
   *
   * C++ is the first consumer; see `languages/cpp/constraint-filter.ts`
   * for the Tier-A predicate registry and Kleene 3-valued evaluator.
   */
  readonly constraintCompatibility?: (
    callsite: ReferenceSite,
    def: SymbolDefinition,
    ctx: ConstraintContext,
  ) => ArityVerdict;

  /** Break a tie only after ordinary and argument-dependent lookup have
   * combined their candidates and conversion ranking has completed.
   * Return a member of this set, or undefined to preserve ambiguity. */
  readonly selectMostConstrained?: (
    candidates: readonly SymbolDefinition[],
    ctx: ConstraintContext,
  ) => SymbolDefinition | undefined;

  /**
   * Optional per-language specialization selector for parameterized class
   * lookups (`resolveClassBindingForName`). Receives candidate definitions of
   * the base type along with the raw use-site type arguments (whitespace
   * preserved) and returns the matching specialization(s), or `'ambiguous'`
   * when matching specializations cannot be ordered uniquely. Ambiguity
   * stops lookup. An empty selection permits a primary declaration fallback.
   *
   * Absent by default, preserving exact token-for-token `templateArguments`
   * matching.
   */
  readonly matchTemplateSpecializations?: (
    candidates: readonly SymbolDefinition[],
    wantedArgs: readonly string[],
    context: {
      readonly scopeId: ScopeId;
      readonly scopes: ScopeResolutionIndexes;
    },
  ) => readonly SymbolDefinition[] | 'ambiguous';

  /** Follow a simple `receiver.method()` initializer through the receiver's
   * declared class and unique method, preserving the producer's return scope. */
  readonly followsInstanceCallResultTypes?: boolean;

  /**
   * Element type of a container, reached either by a subscript (`repos[0]`) or
   * by a property-style collection view (`dict.Values`). Returns the element
   * type's simple name, or `undefined` when the container does not unwrap by
   * that route — in which case the caller resumes its normal walk.
   *
   * ONE hook for both routes, deliberately. They were previously two
   * (`unwrapCollectionAccessor` for the property route, `unwrapCollectionElement`
   * for the subscript route), which meant a language implementing one silently
   * got nothing for the other: C# parsed `Dictionary<K,V>` for `.Values` but
   * returned nothing for `list[0]`, and TypeScript did the reverse. Two entries
   * answering one question, each accreting an implementation per language.
   *
   * `via` carries the route so a provider can distinguish them where it matters
   * (a `Dictionary` yields its VALUE type by subscript but either type by
   * accessor name); a provider that does not care can ignore it.
   *
   * Consulted ONLY where the source actually performed the access. It is NOT a
   * general type-name normalizer: unwrapping a container at a bare class lookup
   * would let `repos.find(x)` fold to `Repo.find`, because a container's member
   * set is not its element's. For the same reason it is deliberately separate
   * from `stripTypePreservingDecoration`: a pointer or a nullable leaves the
   * member set unchanged and is safe to strip at the lookup; a container is not.
   *
   * ## The `index` route is REQUIRED, and `undefined` means "not a container"
   *
   * A language that leaves the `index` route unanswered gets NO index folding —
   * the structural fold declines the step rather than passing the position
   * through. That is not a default worth softening. `undefined` used to mean
   * "fall back to identity", on the theory that a capture layer which already
   * reduced the container (Go's `normalizeGoTypeName`, C#/TypeScript's
   * `stripGeneric`) leaves nothing to unwrap. The theory holds for a container;
   * it is false for an ordinary class the source happened to subscript, and
   * `rawName` cannot tell those apart — `repos: User[]` and `grid: Grid` both
   * arrive as a bare resolvable class name. Identity there typed `grid[0].run()`
   * as `Grid.run` and `t[0].Render()` as `Table.Render`: a wrong owner, which
   * this pipeline ranks strictly below a missing edge.
   *
   * The hook is therefore handed `TypeRef.declaredSpelling` — the annotation AS
   * WRITTEN, retained by the scope extractor precisely because capture-time
   * normalization destroys it — falling back to `rawName` only when nothing was
   * normalized away. So a provider sees `User[]`, `List[User]`, `[]*User` or
   * `Dictionary<string, User>`, never the post-reduction `User`, and answering
   * `undefined` for a spelling it does not recognize as a container is an
   * ANSWER, not an absence.
   *
   * Implementations may return a still-DECORATED element name (Go's `[]*User`
   * yields `*User`): the index step looks the element up through
   * `stripTypePreservingDecoration`, so the pointer resolves.
   *
   * A spelling names a type, and the program may declare a type of that name
   * itself (#4461). See {@link indexedTypeName}: when it does, the index step
   * never reaches this hook.
   */
  readonly elementTypeOf?: (containerType: string, via: ElementAccessRoute) => string | undefined;
  /** Element spellings for validating a chain when the provider does not publish
   * indexed receiver owners. Only a proven operand rejection affects resolution. */
  readonly indexValidationElementType?: TypeShapeHooks['elementTypeOf'];

  /**
   * The type a container spelling applies, by the name a program could declare
   * (`Array<User>` → `Array`), so the index step can check whether the program
   * declares that type itself before reading an element off the spelling
   * (#4461). Return `undefined` for a spelling no declaration can take over:
   * built-in sugar (`[User]`) or a name qualified by the standard module.
   *
   * When the name binds in scope to a type the program declares, the step reads
   * the element from that type's subscript (see {@link subscriptMemberName}) and
   * declines when it cannot, instead of trusting `elementTypeOf`: the spelling
   * `Array<User>` says nothing about what a user-declared `Array` returns. A
   * scope binding counts. The workspace-wide unique-name lookup counts only for
   * a type this file can see by `isGlobalNameFallbackPlausible`, because a type
   * the file cannot see does not shadow the standard one. The step declines
   * when a qualified name binds nothing (it may name a module the resolver
   * could not follow), and when the program declares a visible type of that
   * name the lookup could not pick. Absent ⇒ every index step reads the
   * spelling, exactly as before.
   */
  readonly indexedTypeName?: (containerType: string) => string | undefined;

  /**
   * The member name under which this language's captures record a type's
   * subscript declarations, for {@link indexedTypeName}. Only subscripts that
   * one plain operand can select belong under it, and the recorded return type
   * is the element. A declaration whose return type the captures left out (for
   * example a generic parameter) makes the step decline. Absent ⇒ an index on a
   * program-declared type always declines.
   */
  readonly subscriptMemberName?: string;

  /**
   * Prove the concrete class alternatives of a union as written at its declaration.
   * The provider checks constructor identity and call shape. The receiver pass
   * then requires every arm's known method-order prefix to select one declaration.
   */
  readonly unionMembersOf?: (
    spelling: string,
    context: UnionReceiverContext,
  ) => UnionReceiver | undefined;

  /**
   * The type of an element reached from a call's result: a call-result
   * assignment whose `element` names a route this provider emitted (an
   * iteration variable over a returned container, say). Called only with the
   * exactly selected callee and its declared return type, so the answer can
   * depend on what that return type meant where it was written. `undefined`,
   * or no hook, leaves the name unbound; such sites are skipped when no exact
   * callee selection exists.
   */
  readonly callResultElementType?: (
    callee: SymbolDefinition,
    returned: TypeRef,
    route: string,
    scopes: ScopeResolutionIndexes,
  ) => TypeRef | undefined;

  /**
   * Optional: does a CALL written as a receiver apply a type constructor —
   * yield a TYPE — rather than invoke a function? `callee` is the call's
   * function expression as written (`Stack`, `util.List`).
   *
   * A language that spells a generic type as a call (`Stack(u8).init()`
   * calls `init` on the type `Stack(u8)`) has no return-type binding for the
   * callee — it returns `type` — and no construction syntax, so the inline
   * receiver typed nothing even though the bound form (`var t =
   * Stack(u8).init()`, whose binding drops the type arguments) resolved. When
   * this answers true, the compound resolver types the receiver as the class
   * the callee names through a lexical or import binding, including a
   * namespace-qualified callee. A unique workspace name is insufficient. The
   * callee's return-type binding is consulted first and still wins.
   *
   * A predicate rather than a flag so the language decides WHICH calls are
   * type applications, for example by its naming convention for types.
   *
   * Only affects receiver TYPING.
   * Default: undefined (no call is a type application).
   */
  readonly isTypeApplicationCall?: (callee: string) => boolean;

  /**
   * Optional per-slot conversion-rank function for overload resolution.
   * When provided, `narrowOverloadCandidates` uses ranked scoring as a
   * fallback when the exact-type filter produces no match. The function
   * returns a numeric cost (0 = exact, 1 = promotion, 2 = standard
   * conversion, Infinity = incompatible) for converting an argument
   * type to a parameter type.
   *
   * The conversion-rank table is language-specific (issue #1578 pitfall:
   * keep it out of shared overload-narrowing). C++ provides
   * `cppConversionRank`; other languages define their own if needed.
   */
  readonly conversionRankFn?: ConversionRankFn;

  /**
   * Optional per-language argument-type prefixes for conversion-only
   * argument sentinels. When ranking cannot find any viable candidate
   * for a multi-overload set containing one of these sentinels, shared
   * narrowing suppresses the ambiguous set instead of falling back to
   * arity-only candidates. Languages without such sentinels leave this
   * undefined.
   */
  readonly conversionOnlyArgTypePrefixes?: readonly string[];

  /**
   * Optional canonicalizer for a written GENERIC TYPE ARGUMENT, so two
   * spellings of one type compare equal during interface-dispatch
   * instantiation matching (#2912).
   *
   * The case it exists for is a language with predefined ALIASES: C# `string`
   * and `String` are the same type, so `IValidator<string>` must still fan out
   * to `class V : IValidator<String>`. Without the hook the two spellings look
   * like two instantiations and the implementor is pruned — a missing edge,
   * which is the failure direction #2912 is most concerned to avoid.
   *
   * Called ONLY on the two sides of one argument comparison, never on a name
   * used for lookup, so it may map to whatever canonical form the language
   * prefers (`string` → `String`, or the reverse) as long as it is consistent.
   * Languages whose types have one spelling each leave it undefined and the
   * comparison stays exact.
   */
  readonly normalizeTypeArgument?: (name: string) => string;

  /** Select an owner when a declared receiver describes several possible types.
   * Return null when the provider recognizes the type but cannot select a declaration. */
  readonly selectReceiverTypeOwner?: (
    receiver: TypeRef,
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
    isStaticOnly: (member: SymbolDefinition) => boolean,
  ) => SymbolDefinition | null | undefined;

  /**
   * Strip ONE layer of type-preserving decoration off a declared type name,
   * or return `undefined` when there is nothing left to strip.
   *
   * Exists because a declared type is stored as written. Go's
   * `synthesizeGoReceiverBinding` keeps `typeNode.text`, so a pointer-receiver
   * method binds its receiver to the literal `*Host` — which matches no class
   * binding, so receiver-chain resolution declines at the base and every
   * `h.field.method()` in the dominant Go idiom loses its `CALLS` edge (#2766).
   * The stored binding is deliberately left decorated (`method-owners.ts`
   * consumes `*T` vs `T` to model Go's value and pointer method sets), so the
   * normalization belongs at LOOKUP, never as a rewrite of the binding.
   *
   * TYPE-PRESERVING ONLY. Pointer, reference, `const`, nullable, borrow,
   * deref-transparent smart pointer and sigil all leave the member set
   * unchanged. A CONTAINER — array, slice, map, `Option` — does not: stripping
   * one here would type `repos: Repo[]` as `Repo` and let `repos.find(x)` fold
   * to `Repo.find`, a confident wrong edge the ambiguity gate cannot catch
   * because `Repo` binds uniquely. Containers are unwrapped only by an index
   * step that consumed a subscript.
   *
   * Consulted ONLY after every undecorated lookup has failed, and only by
   * receiver-chain base and step resolution — the shared class lookup keeps
   * exact-name behaviour for its other ~two dozen callers, several of which are
   * shaped `findClassBindingInScope(...) ?? otherResolver(...)` and would have
   * their fallback suppressed by a global widening.
   *
   * Leave undefined for languages whose declared types carry no type-preserving
   * decoration. Measured: only Go needs it for a receiver base; Rust, C#, Swift,
   * TypeScript and C++ need it for field types.
   */
  readonly stripTypePreservingDecoration?: DecorationStripper;

  /**
   * Whether the compound-receiver resolver should strip C-style cast
   * expressions from receiver-position text before resolving it —
   * `((Target)((Object)expr)).method()` peels to receiver `expr` with
   * cast type `Target`, and the outermost captured cast type wins as
   * the receiver's class. Default `false`.
   *
   * Java opts in: decompiler output is dense with cast-wrapped
   * receivers, and Java's `(Type) expr` cast syntax makes the paren
   * group textually classifiable. Keep disabled elsewhere:
   * `(...)`-prefixed receiver text is ambiguous across languages
   * (grouping, tuples, IIFEs, C-style declarations), so treating it
   * as a cast would fabricate receiver types — non-opting languages
   * must see receiver text completely untouched.
   *
   * Classifier grammar (exact): a peeled paren group whose content is
   * a simple identifier (`/^[a-zA-Z_]\w*$/`) is captured as the cast
   * type; content matching `Ident(.Ident)*(<...>)?([])*` — dotted,
   * generic, and/or array shapes — is recognized as a cast whose
   * target type cannot be looked up, and the resolver resolves
   * NOTHING for that receiver (never the pre-cast expression's own
   * declared type). Any other paren-group content is not a cast and
   * the text falls through to the normal resolver.
   *
   * A second opting language must extend the classifier grammar or
   * convert this toggle into a per-language classifier hook (the
   * `elementTypeOf` pattern) — do not flip this flag for
   * another language as-is.
   *
   * Known non-goal: the compound-receiver options built from this
   * toggle also feed Case 3b (chain-typeBinding rawNames — declared
   * types / member paths, never cast RHS for Java) and Case 4's
   * compound fallback (`receiverName`, paren-free because Case 0
   * intercepts receivers containing `(` or `.` first), so the
   * stripper is structurally inert on those inputs.
   */
  readonly stripReceiverCastExpressions?: boolean;

  /**
   * Optional: with `stripReceiverCastExpressions`, the cast is a static type assertion
   * (TypeScript `x as T`): the target is looked up in the type namespace, a receiver
   * known to be constructed as `A` stays `A`, and a target that names no class
   * resolves nothing, rather than the operand's own declared type. So does a field or
   * call-chain operand whose own class differs from the target. A recognized but
   * unsupported outer cast target stays unresolved regardless. Default `false`.
   */
  readonly castsAreTypeAssertions?: boolean;
}

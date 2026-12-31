import type {
  ParsedImport,
  SymbolDefinition,
  ScopeId,
  ParsedFile,
  TypeRef,
  Callsite,
  ReferenceSite,
} from 'cimigraph-shared';
import type { ImportResolutionWorkspace, ReceiverMemberResolution } from './resolver-types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { WorkspaceResolutionIndex } from '../workspace-index.js';
import type { SemanticModel } from '../../model/semantic-model.js';

export interface QualifiedNameHooks {
  /**
   * Optionally reclassify an import as a namespace handle after target
   * resolution proves the imported name is itself a module. Returning false
   * retains ordinary named-binding behavior.
   */
  readonly isNamespaceImport?: (
    parsedImport: ParsedImport,
    targetFile: string,
    fromFile: string,
  ) => boolean;
  /** Use moduleExports as the authoritative namespace surface as well. */
  readonly namespaceExportsFromModuleExports?: boolean;

  /** Namespaces occupied by a declaration at the importing site. */
  readonly wildcardCollisionNamespaces?: (
    def: SymbolDefinition,
    importingFile: string,
    workspace: ImportResolutionWorkspace,
    importingScope?: ScopeId,
    source?: ParsedImport,
  ) => readonly string[];

  /**
   * When true, a namespace's exported member may also be a name the target
   * module IMPORTED and publishes as its own — the hub-module shape, a file
   * made only of re-exports (`pub const Terminal = @import("Terminal.zig");`,
   * `pub const Thing = @import("thing.zig").Thing;`). Such a file owns no
   * local binding, so the default local-only export lookup
   * (`findExportedDef`) finds nothing for `terminal.Terminal.init()`,
   * `t: stdx.Thing`, `var p = stdx.PRNG.from_seed()` or `var a:
   * stdx.BoundedArrayType(u8, 4)`, and the receiver-bound namespace paths
   * (Case 1, Case 3, the compound resolver's namespace branch) fall through.
   * With the flag those paths use `findExportedDefIncludingImportedNames`,
   * which reads the finalized channel where the published names live.
   *
   * Off by default: in most languages a module's imports are not its exports
   * (TypeScript `import { X }` publishes nothing), and the finalized edge does
   * not record whether the import was written `pub`. Zig opts in — a hub
   * member a consumer can name through the hub is public by construction.
   */
  readonly namespaceExportsIncludeImportedNames?: boolean;

  /**
   * Whether `member`, a declaration reached through a namespace-qualified
   * reference (`ns.member`, `ns.Type`, `x: ns.Type`) written OUTSIDE the
   * namespace that declares it, is nameable from there.
   *
   * The namespace lookups (`findExportedDef` and the receiver-bound / qualified
   * type paths built on it) read the target module's local bindings and treat
   * every one as a public member; they carry no notion of a module-private
   * declaration. A language whose visibility is decidable from the declaration
   * alone states that rule here, so `ns.hidden` yields no binding instead of a
   * confident `import-resolved` edge to a declaration the language forbids
   * reaching. Returning `false` makes the namespace lookups behave as if the
   * name were not declared.
   *
   * Consulted by: the namespace-member lookup (`findExportedDef`) behind the
   * receiver-bound member / chain / typed-receiver paths and the compound
   * receiver's construction branch, and the namespace-import branch of
   * `findClassBindingInScope` (qualified type references, qualified constructor
   * calls). NOT consulted by the name-guess tiers (that is
   * `isGlobalNameFallbackPlausible`), by member selectors on a value, or by the
   * `value-ref` registration lookup.
   *
   * A bare name bound through an import or a same-namespace sibling is the
   * finalized-binding channel's business (it already decides what an import
   * publishes), and this hook is deliberately not applied there: a sibling
   * file's private declaration IS visible without qualification.
   *
   * **Only answer `false` when the reference is impossible, not when it is
   * merely unproven** — a wrongly-refused member is a lost real edge. Must be
   * pure. Undefined (the default) keeps every namespace member visible, which
   * is the behaviour of every language that does not implement it.
   */
  readonly isNamespaceMemberVisible?: (ctx: { readonly member: SymbolDefinition }) => boolean;

  /** Which owned member kind can also name a type when qualified by this declaration. */
  readonly qualifiedTypeMemberKind?: (
    owner: SymbolDefinition,
  ) => SymbolDefinition['type'] | undefined;

  /**
   * When true, a qualified receiver is walked SEGMENT BY SEGMENT from its
   * verified namespace root instead of being split once at the last dot:
   * `hub.sub.Thing{}` (a namespace republished by a hub — `pub const sub =
   * @import("sub.zig");`), `mod.Outer.Inner{}` (a type nested in a type),
   * `opmod.Op.lookup` (an enum variant reached through the module), and the
   * typed forms `x: mod.Outer.Inner`. Each hop is either a class-like member
   * of the current module(s) / the current class, or a namespace import
   * edge the current module's scope binds under that name; a hop that is
   * ambiguous — two files behind one handle disagree, or a name is both a
   * type and a republished module — resolves nothing rather than picking a
   * first match. Providers with an exclusive public export surface also walk
   * published namespaces. Other providers keep their one-hop lookups unless
   * they enable this flag, as Zig does for its nested module handles.
   */
  readonly resolveNamespaceChains?: boolean;

  /**
   * When true, a receiver's declared type written as a QUALIFIED name
   * (`rp::C x`, `void f(a::Config c)`, a factory returning `rp::C`) that binds
   * nothing through the scope chain is resolved through the same precise route
   * a qualified inheritance base and a qualified type reference take
   * (`resolveQualifiedInheritanceBase`): the qualifier must match the
   * candidate's namespace, and a tie resolves nothing.
   *
   * The shared receiver lookups read a qualifier only as a `.` namespace-import
   * handle, so a language whose qualifier is a namespace PATH with no import
   * handle behind it typed none of these receivers. File includes
   * binds no handle and its index keys `rp::C` under `C`. The alternative —
   * reducing the spelling to its tail at capture — binds the nearest
   * same-named class, which is the class the qualifier was written to exclude.
   *
   * Per-language rather than universal because PHP also keeps qualified
   * (`\`-separated) declared types and resolves them through its own import
   * channel; it was not measured under this route. Off ⇒ every receiver
   * lookup is unchanged. It runs only after every existing lookup missed, and
   * after the template-argument match, so it can add an edge but never
   * retarget one.
   */
  readonly resolveQualifiedTypeSpellings?: boolean;

  /**
   * Optional resolver for a module-qualified FREE call — a call written with
   * an explicit path but no value receiver (Rust `tools::dispatch(...)`, where
   * `tools` names a module, not a variable or a type).
   *
   * These sites are captured as free calls (`callForm === 'free'`) with the
   * written path preserved in `site.rawQualifiedName`. Without this hook the
   * qualifier is inert and the scope-chain walk resolves the bare tail name —
   * which silently binds to a same-named definition in the CALLER's own file
   * when one exists, producing a self-loop and dropping the real cross-module
   * edge (#2730: `fn dispatch` in `sched.rs` calling `tools::dispatch`
   * resolved to itself, so `impact` reported the central dispatcher as
   * risk LOW with 0 affected processes).
   *
   * `emitFreeCallFallback` invokes this BEFORE the implicit-`this` and
   * scope-chain lookups, so an explicit path outranks a lexical shadow.
   * Returning `undefined` (unqualified call, unknown module, or no such
   * member in the named module) falls through to the unchanged chain — the
   * hook is strictly additive and never removes an edge the prior tiers
   * would have produced.
   *
   * By default a lexical NAME CLAIM (`lexicalNames`: a parameter or a local of
   * the same name) still blocks the call before this hook runs. A provider
   * opts into the stronger ordering with `qualifiedFreeCallOutranksNameClaim`.
   *
   * Languages whose qualified calls carry a value/type receiver (`x.foo()`,
   * `Type::foo()`) are served by the receiver-bound-calls pass and leave
   * this undefined.
   */
  readonly resolveQualifiedFreeCall?: (
    site: {
      readonly name: string;
      readonly rawQualifiedName?: string;
      /** Needed to locate the calling MODULE, not just the calling file — a
       *  relative anchor (`super::`) is resolved against the module the call
       *  sits in, which may be an inline `mod` block inside that file. */
      readonly inScope: ScopeId;
    },
    callerParsed: ParsedFile,
    scopes: ScopeResolutionIndexes,
    workspaceIndex: WorkspaceResolutionIndex,
    allFilePaths: ReadonlySet<string>,
  ) => SymbolDefinition | undefined;

  /**
   * Opt-in for providers whose `resolveQualifiedFreeCall` reads a path that
   * cannot be a local binding (a module-qualified path such as `pkg::fn`). When `true`,
   * `emitFreeCallFallback` runs the hook BEFORE the lexical name-claim block,
   * and a defined result for a site with `rawQualifiedName` bypasses that
   * block: the written path names the module, so a local binding of the bare
   * tail (a parameter, a `let`, a loop variable) cannot be what it means.
   * Absent or `false`, the hook runs after the block exactly as before, so a
   * provider that does not set this sees no change in its graph.
   */
  readonly qualifiedFreeCallOutranksNameClaim?: boolean;

  /**
   * Optional resolver for a qualified CALLEE TEXT whose path syntax only the
   * language can read — Rust `rp::make` in `let x = rp::make(); x.m()` and in
   * the inline receiver `rp::make().m()`, where `rp` names a module rather than
   * a value or a type (#3498); Kotlin `com.acme.mod.make` in
   * `val x = com.acme.mod.make()`, where the head names a package that no import
   * binds.
   *
   * The shared walkers never split this text. They hand it over verbatim, with
   * the scope the call sits in, and only after their own lookups found nothing:
   *   - `followChainPostFinalize`, for an undotted typeBinding rawName no scope
   *     binds, and for a dotted one no namespace import types (so the
   *     provider's call-return binding must keep the whole callee path);
   *   - the compound-receiver call branch, for an undotted callee no scope
   *     binds, and for a dotted callee (`a.b.f()`) whose object part resolves to
   *     no class and is no namespace import;
   *   - the receiver-bound drop recorder, so a receiver bound to an in-program
   *     callable with no return annotation records a `receiver-unresolved` drop
   *     instead of passing as an exact miss.
   *
   * Return the callable the path names, or `undefined` when the text is not a
   * qualified path in this language, names nothing in the workspace, or is
   * ambiguous. The shared side reads that callable's `return-annotation` type
   * fact by definition identity, so a callable without one types nothing.
   * Refusal must be cheap: the hook is asked about every name these sites fail
   * to resolve.
   *
   * Return-type chain following may also ask about dotted text before a
   * compound receiver walk. Providers must refuse a path whose head is visible
   * as a value or type; call/member resolution owns those paths.
   *
   * Languages whose qualified callees are dotted member expressions covered by
   * namespace imports (`ns.make()`) leave this undefined.
   */
  readonly resolveQualifiedCallee?: (
    calleeText: string,
    inScope: ScopeId,
    scopes: ScopeResolutionIndexes,
    workspaceIndex: WorkspaceResolutionIndex,
    allFilePaths: ReadonlySet<string>,
    /** Written arguments when resolving an inline call; absent for stored type facts. */
    argumentsText?: string,
    /** Where the call is read, when the site knows it, so a name bound over
     *  only part of a scope (`Scope.typeBindingTakeovers`) is placed against
     *  the call. Absent ⇒ the provider cannot place the call. */
    lookupPosition?: TypeRef['lookupPosition'],
  ) => SymbolDefinition | undefined;

  /**
   * Optional resolver for qualified-receiver member calls where the
   * receiver is a namespace (not a class) and ordinary scope-chain /
   * import resolution doesn't find the member. C++ uses this for
   * `outer::foo()` style calls and to walk through inline-namespace
   * children transitively (`outer::v1::foo` reachable as `outer::foo`).
   *
   * Languages whose qualified-name semantics are already covered by the
   * receiver-bound-calls Case-1 namespace-targets path (e.g., Python's
   * `import X; X.foo()`) leave this undefined.
   *
   * Receiver-bound-calls invokes this hook AFTER Case 1 (namespace
   * imports) and AFTER Case 2 (class-name receiver) fail to resolve.
   * Returns the target def, `'ambiguous'` when multiple inline-namespace
   * children declare the same name (suppresses edge emission), or
   * `undefined` to fall through to the remaining cases.
   */
  readonly resolveQualifiedReceiverMember?: (
    receiverName: string,
    memberName: string,
    callerScope: ScopeId,
    scopes: ScopeResolutionIndexes,
    parsedFiles: readonly ParsedFile[],
    callsite?: Callsite,
  ) => SymbolDefinition | 'ambiguous' | undefined;

  /**
   * Split a qualified CALLEE as written (`rp::make`, `a::b::make`) into the
   * receiver/member pair this language's qualified call captures produce for
   * the same spelling, or `undefined` when the callee is not qualified.
   *
   * A factory call types a receiver in two shapes — bound
   * (`auto x = rp::make(); x.m()`, whose binding records the callee text) and
   * inline (`rp::make().m()`) — and both reach the compound receiver resolver
   * as callee TEXT, while the call itself was resolved from its captured
   * receiver and member. This hook maps the text back onto that pair so the
   * resolver can ask `resolveQualifiedReceiverMember` for the callee's
   * definition and read the return type that definition declares (by
   * definition identity, never by name). Splitting is the language's job: the
   * separator and which segment counts as the receiver are grammar facts; a
   * provider may capture `a::b::make` as `b` / `make`. The caller scope and
   * indexes let it reject dependent or shadowed qualifiers before splitting.
   * The optional position keeps later local declarations from hiding the
   * factory expression; bound receivers pass their producer lookup position.
   *
   * Consulted only for a free-call head whose name binds no callable, and only
   * when `resolveQualifiedReceiverMember` is implemented too. It is asked
   * without call-site arity, so an `'ambiguous'` answer types nothing.
   */
  readonly splitQualifiedCallee?: (
    callee: string,
    callerScope?: ScopeId,
    scopes?: ScopeResolutionIndexes,
    position?: TypeRef['lookupPosition'],
  ) => { readonly receiver: string; readonly member: string } | undefined;

  /**
   * Every receiver spelling under which a namespace import's target is
   * reachable, and the file each spelling names (#2826). Returning
   * `undefined` keeps the shared default: the local binding name alone,
   * mapped to the edge's own target file.
   *
   * Python needs this because one `import a.b.c` statement binds THREE
   * spellings at once — `a`, `a.b` and `a.b.c` — each naming a DIFFERENT
   * file (`a/__init__.py`, `a/b/__init__.py`, `a/b/c.py`), while
   * `ImportEdge` carries only the leaf. The default keyed `a` (its
   * `localName`) to the LEAF, so `a.helper()` resolved into `a/b/c.py`
   * whenever that module happened to export `helper` — a wrong edge — and
   * `a.b.mid()` resolved to nothing at all.
   *
   * Shared code cannot derive this. Swift's `import Foo.Bar` produces an
   * edge shape identical to Python's (`localName: 'Foo'`,
   * `targetExportedName: 'Foo.Bar'`), yet there the FIRST segment is the
   * resolved target and `Foo.Bar` names a nested TYPE; keying it would hand
   * `resolveConstructionExpressionClass` an authoritative namespace — that
   * branch deliberately does not fall through on a miss — and break
   * `Foo.Bar(x)` construction that resolves correctly today. And the
   * `__init__.py` convention that turns a dotted prefix into a file is
   * Python's alone.
   *
   * `moduleFileExists` reports whether a path is a module the workspace
   * actually parsed, so a provider can propose a prefix file and have it
   * dropped when absent (a PEP-420 namespace package has no `__init__.py`)
   * rather than minting a key to a file that is not there.
   */
  readonly namespaceReceiverPaths?: (
    edge: {
      readonly localName: string;
      readonly importPath: string;
      readonly targetFile: string;
      readonly explicitAlias?: boolean;
    },
    moduleFileExists: (filePath: string) => boolean,
  ) => readonly (readonly [spelling: string, targetFile: string])[] | undefined;

  /** Stable identity of the namespace object bound by an import. Equal identities
   * allow distinct receiver paths to remain visible across lexical scopes.
   * Supplying this hook also suppresses same-scope import names with conflicting
   * or unprovably equal identities; a lone namespace with undefined identity
   * remains eligible. Without the hook, same-scope multi-target behavior stays. */
  readonly namespaceBindingIdentity?: (edge: {
    readonly localName: string;
    readonly importPath: string;
    readonly targetFile: string;
    readonly explicitAlias?: boolean;
  }) => string | undefined;

  /** Enclosing class bodies are not lexical environments for namespace lookup.
   * The reference's own class scope remains visible for class-body expressions. */
  readonly namespaceSkipsEnclosingClasses?: boolean;

  /** Prove namespace-valued receiver expressions using provider capture facts.
   * Created once per receiver pass so providers can index local facts and memoize
   * callable results. Targets feed the ordinary namespace-member path; declined
   * call results retain their origin for final unresolved-call accounting. */
  readonly createReceiverNamespaceResolver?: (
    scopes: ScopeResolutionIndexes,
    index: WorkspaceResolutionIndex,
  ) => (
    site: ReferenceSite,
    parsed: ParsedFile,
  ) =>
    | {
        readonly targetFiles?: readonly string[];
        readonly callResultOrigin: {
          readonly name: string;
          readonly inScope: ScopeId;
          /** False when this call is only one possible assignment origin. */
          readonly isDefinite?: boolean;
        };
      }
    | undefined;

  /** Resolve a member directly from a typed receiver. A dispatch result
   * distinguishes a proven runtime implementation from the declared member.
   * An anonymous contract may have no workspace declaration to publish.
   * Decline to retain ordinary owner and namespace lookup. */
  readonly resolveDeclaredReceiverMember?: (
    receiver: TypeRef,
    memberName: string,
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
  ) =>
    | ReceiverMemberResolution
    | {
        readonly kind: 'dispatch';
        readonly declaration?: SymbolDefinition;
        readonly implementation: SymbolDefinition;
      }
    | undefined;

  /**
   * Optional hook for a language whose import statement makes a whole
   * namespace visible. Instead of one binding per importer and name, the
   * provider publishes each namespace ONCE in `namespaceFqnBindings` and lists
   * the namespaces an importing scope sees in `accessibleNamespacesByScope`
   * (with `namespaceLookupTiersByScope` for precedence), so the stored size
   * does not grow with importers times names.
   *
   * Runs immediately after finalize, before the first pass that reads a
   * binding (inheritance resolution), so every later lookup sees the imported
   * names. `populateNamespaceSiblings` runs too late for that: heritage edges
   * and the MRO already exist when it is called. Finalized `indexes.bindings`
   * stays immutable.
   */
  readonly populateImportNamespaces?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
  ) => void;

  /**
   * Optional post-finalize hook to complete provider-owned namespace and type
   * facts that need finalized lexical ownership. Runs after
   * `buildWorkspaceResolutionIndex` and before
   * `propagateImportedReturnTypes`.
   *
   * Use this for languages where a compiler-implicit visibility rule
   * makes names visible across files without a syntactic import —
   * for example a shared-namespace convention where types declared
   * in the same namespace see each other without a `using` / `import`
   * statement. The hook may also refine existing scope type bindings before
   * return propagation, such as distinguishing a qualified constructor from a
   * namespace factory. Add visible bindings through bindingAugmentations;
   * finalized indexes.bindings remains immutable.
   */
  readonly populateNamespaceSiblings?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    ctx: {
      readonly fileContents: ReadonlyMap<string, string>;
      /** Pre-parsed tree-sitter trees keyed by file path. Same cache
       *  the orchestrator hands to `extractParsedFile`; passing it
       *  through here lets per-language hooks read the AST without
       *  triggering a second parse. Cache miss = the hook re-parses
       *  itself; the cache is opt-in for hooks that need AST-level
       *  facts beyond what `ParsedFile` exposes. */
      readonly treeCache?: { get(filePath: string): unknown };
      /** Opaque per-workspace value from `loadResolutionConfig` (same
       *  channel threaded into `resolveImportTarget`). Swift uses it to
       *  group same-module siblings by the SPM target subtree; languages
       *  that don't need per-workspace config ignore it. Optional so
       *  existing impls keep compiling. */
      readonly resolutionConfig?: unknown;
    },
  ) => void;

  /**
   * The QUALIFIED spelling of a declared type whose qualifier capture-time
   * normalization dropped from `rawName` — `models.User` for a binding written
   * `*models.User` and stored as `User` — or `undefined` when the written type
   * names no namespace, or `rawName` still carries it.
   *
   * Exists because a bare `rawName` cannot tell two namespaces' same-named
   * types apart. Its lookup has no qualifier to follow, so a type imported
   * through a namespace binds only by the workspace-wide unique-name fallback,
   * which answers only while the name is unique: once a second package declares
   * a `User`, every receiver typed `models.User` loses its edges, and a package
   * declaring its own `User` binds `models.User` to THAT one through the scope
   * chain. The written spelling (`TypeRef.declaredSpelling`) still has the
   * qualifier; this hook reduces it the way `rawName` was reduced, minus the cut.
   *
   * Receiver typing tries the returned spelling FIRST, through exact workspace
   * qualified bindings or the namespace branch of `findClassBindingInScope` —
   * namespace candidates only come from the files the
   * qualifier's import resolves to, filtered by `isNamespaceMemberVisible` —
   * with the unique-name fallback switched off for that attempt, so a hit is a
   * namespace decision and never a name guess. A miss (an unresolved import,
   * no such type, two of them) is final: the bare `rawName` must not bind a type
   * from another package. Bare lookup remains available when this hook returns
   * no qualified spelling.
   *
   * A string names a file-level import and lookup starts at the enclosing module.
   * This lets a parameter such as `vault *vault.Vault` share the import's name.
   * A provider that binds imports lexically can return the scope that owns the
   * visible namespace along with its spelling.
   *
   * The binding itself is deliberately NOT rewritten to keep the qualifier:
   * `rawName` has many readers, and the compound resolver reads a dotted one as
   * a `value.member` alias path. Only receiver typing needs the distinction.
   *
   * Return a module-visible class spelling (no decoration or type arguments).
   * Providers may also expand a namespace alias using the binding's declaration
   * scope and the supplied indexes. Leave undefined when no expansion is needed.
   * Return null to refuse the written qualified lookup and its fallback.
   */
  readonly qualifiedTypeLookupSpelling?: (
    typeRef: TypeRef,
    scopes?: ScopeResolutionIndexes,
  ) => string | { readonly spelling: string; readonly scope: ScopeId } | null | undefined;

  /**
   * Optional: mirror typeBindings from namespace-import target modules
   * into the importer's module scope. Languages like Go use namespace
   * imports (`import "pkg"`) and need the target package's exported
   * typeBindings visible in the importer's scope chain for cross-package
   * return-type resolution (e.g. `x := pkg.NewUser(); x.Save()` needs
   * `NewUser → User` mirrored from the target package). Runs after
   * `populateNamespaceSiblings` and before `propagateImportedReturnTypes`
   * so the SCC-ordered pass sees the mirrored bindings.
   *
   * `resolutionConfig` is the opaque per-workspace value returned by
   * `loadResolutionConfig` (same channel threaded into `resolveImportTarget`).
   * Swift uses it to group same-module sibling files by the SPM target
   * subtree; languages that don't need per-workspace config ignore the
   * trailing parameter (it is optional so existing impls keep compiling).
   *
   * Default: undefined (no namespace typeBinding mirroring).
   */
  readonly mirrorNamespaceTypeBindings?: (
    parsedFiles: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    workspaceIndex: import('../../scope-resolution/workspace-index.js').WorkspaceResolutionIndex,
    resolutionConfig?: unknown,
  ) => void;
}

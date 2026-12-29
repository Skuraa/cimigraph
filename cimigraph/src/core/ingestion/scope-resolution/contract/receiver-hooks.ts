import type {
  ParsedFile,
  SymbolDefinition,
  ScopeId,
  ReferenceSite,
  TypeRef,
} from 'cimigraph-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ReceiverMemberResolution } from './resolver-types.js';
import type { WorkspaceResolutionIndex } from '../workspace-index.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';

export interface ReceiverHooks {
  /** Names whose failed bare-receiver lookup must produce an explicit outcome. */
  readonly reportedUnboundReceiverNames?: ReadonlySet<string>;

  /** Report a bare receiver call when lookup reached no binder or source target. */
  readonly reportUnboundReceiverCalls?: boolean;

  /** Emit property-access edges for a unique field name when receiver typing
   * is incomplete. Defaults to fieldFallbackOnMethodLookup when unspecified. */
  readonly uniqueNamePropertyFallback?: boolean;

  /**
   * Whether the unique-name property fallback skips enum members — `Property`
   * nodes owned only by an `Enum`. Default `false`. A language whose enum
   * members are reached only through the enum itself (`Mode.Off`, which the
   * precise passes resolve) sets `true`: an untyped `x.Off` is then no
   * evidence of the member, and as a candidate the member would also make a
   * same-named object key elsewhere ambiguous and drop that key's edge (#4216).
   */
  readonly excludeEnumMembersFromNameFallback?: boolean;

  /**
   * Collapse member-call CALLS edges by `(caller, target)` rather
   * than per-site. Default `false` — scope-resolution's contract
   * invariant is per-site dedup.
   *
   * Enable this when the language's graph convention is one edge per
   * caller/target pair regardless of how many syntactic sites exist,
   * e.g. to match a legacy graph's edge count so downstream
   * consumers don't see a migration-induced inflation.
   */
  readonly collapseMemberCallsByCallerTarget?: boolean;

  /**
   * Check whether another file can replace a host receiver in the caller's
   * program. Built once per pass, after the optional scope seal. Property
   * dispatch checks lexical bindings first. Without this hook any top-level
   * declaration keeps the receiver eligible for dispatch.
   */
  readonly createGlobalReceiverLookup?: (
    files: readonly ParsedFile[],
    indexes: ScopeResolutionIndexes,
    resolutionConfig: unknown,
  ) => (caller: ParsedFile, name: string) => boolean;

  /** Optional compatibility rule for bare class-name receivers. Runs before
   * namespace precedence selection, so an incompatible declaration cannot
   * hide a compatible declaration in an enclosing namespace. Value receivers
   * and declared-type lookups keep their existing rules. */
  readonly isBareClassReceiverCandidate?: (ctx: {
    readonly candidate: SymbolDefinition;
    readonly spelling: string;
    readonly inScope: ScopeId;
    readonly scopes: ScopeResolutionIndexes;
  }) => boolean;

  /**
   * Optional language-specific member-lattice lookup. Runs for a resolved
   * simple receiver type before the generic flattened-MRO walk. Languages
   * with lookup-set semantics that cannot be represented by one linear MRO
   * may resolve a member, report ambiguity (which suppresses fallback), or
   * return undefined to retain the shared behavior.
   */
  readonly resolveReceiverMember?: (
    ownerDef: SymbolDefinition,
    memberName: string,
    callsite: ReferenceSite,
    scopes: ScopeResolutionIndexes,
    model: SemanticModel,
    /** When the receiver side is known, exclude members on the opposite side. */
    excludeMember?: (member: SymbolDefinition) => boolean,
  ) => ReceiverMemberResolution | undefined;

  /** A source member added to a receiver type whose declaration lives outside the workspace. */
  readonly resolveExternalReceiverMember?: (
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
  ) => SymbolDefinition | undefined;

  /** Opt this member lookup into compound, super and chained call receivers.
   * Existing providers retain their historical simple-receiver paths. */
  readonly receiverMemberLookupCoversAllCalls?: boolean;

  /** Supply the receiver of a member chain when declaration-site type
   * substitutions determine its owner. Decline for ordinary chain folding.
   * The shared pass still owns member selection and edge publication. */
  readonly resolveReceiverChainOwner?: (
    site: ReferenceSite,
    scopes: ScopeResolutionIndexes,
  ) => { readonly def: SymbolDefinition; readonly declaredSpelling: string } | undefined;

  /** Source identity of a call whose result is this site's immediate receiver.
   * Captured from the AST, never inferred by comparing expression strings.
   * Enables typing from the selected compile-time declaration; an unresolved
   * producer must not fall back to a name-based return-type guess. When present,
   * `projectIndexedResult` determines the receiver spelling and addressability
   * from the selected result. An undefined projection declines resolution.
   * Otherwise the shared pass applies `elementTypeOf` once per trailing
   * index step in the receiver chain (`make()[0].m()`). */
  readonly receiverCallSite?: (
    callsite: ReferenceSite,
    scopes: ScopeResolutionIndexes,
  ) =>
    | {
        readonly name: string;
        readonly range: ReferenceSite['atRange'];
        /** A provider with exact subscript evidence can project a selected result
         * even when the call has no base receiver for the shared chain codec. */
        readonly projectIndexedResult?: (
          result: TypeRef,
        ) => { spelling: string; addressable: boolean } | undefined;
      }
    | undefined;

  /** Suppress all receiver dispatch when a captured type cannot prove its
   * runtime binding. Runs before compound and simple receiver lookup; the
   * caller records a receiver-unresolved outcome. */
  readonly suppressReceiverLookup?: (
    typeRef: TypeRef,
    context: {
      readonly site: ReferenceSite;
      readonly parsed: ParsedFile;
      readonly scopes: ScopeResolutionIndexes;
      readonly index: WorkspaceResolutionIndex;
    },
  ) => boolean;

  /**
   * Enable the receiver-bound Case 0.5 fallback for explicit `this`
   * receivers (`this->m()` / `this.m()`) that resolves against the
   * enclosing class + MRO even when no explicit `this` typeBinding is
   * present in scope.
   *
   * Keep disabled for languages where the existing type-binding path
   * (Case 4) already handles `this` correctly and overload ambiguity
   * suppression must remain unchanged.
   */
  readonly resolveThisViaEnclosingClass?: boolean;

  /**
   * Optional post-resolution pass: emit CALLS edges for member-call sites
   * whose receiver cannot be typed by the scope chain (no `TypeRef`).
   * Dynamically-typed languages with untyped/`mixed`/`Any` parameters use
   * this hook to recover the call edge via workspace-wide method-name
   * lookup, mirroring what their legacy resolvers did.
   *
   * Runs AFTER `emitReceiverBoundCalls` and BEFORE `emitFreeCallFallback`.
   * Implementations MUST:
   *   - Skip sites already in `handledSites` (Invariant I2).
   *   - Add resolved site keys to `handledSites` before returning.
   *   - Stay narrow: a unique workspace-wide match is the safe baseline.
   *     Multi-candidate fallbacks should narrow by arity / argument types
   *     before emitting to keep false-positive rate bounded.
   *
   * Returns the number of edges emitted (for telemetry).
   *
   * Default: undefined (no unresolved-receiver fallback).
   */
  readonly emitUnresolvedReceiverEdges?: (
    graph: KnowledgeGraph,
    scopes: ScopeResolutionIndexes,
    parsedFiles: readonly ParsedFile[],
    nodeLookup: GraphNodeLookup,
    handledSites: Set<string>,
    model: SemanticModel,
  ) => number;
}

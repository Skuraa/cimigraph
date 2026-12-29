import type {
  ScopeId,
  TypeRef,
  SymbolDefinition,
  ParsedFile,
  ReferenceSite,
  ParsedImport,
  SourcePosition,
  NameClaimResult,
} from 'cimigraph-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { TypeReferenceSuppressionReason } from '../resolution-outcome.js';

/** A LinearizeStrategy receives the full ancestor map so C3-style
 *  algorithms (which need to merge each parent's MRO) can implement
 *  themselves. Python's depth-first first-seen only consumes
 *  `directParents` and `parentsByDefId`. */
export type LinearizeStrategy = (
  classDefId: string,
  directParents: readonly string[],
  parentsByDefId: ReadonlyMap<string, readonly string[]>,
) => string[];

/** Result of `ScopeResolver.arityCompatibility` — mirrors `RegistryProviders.arityCompatibility`. */
export type ArityVerdict = 'compatible' | 'unknown' | 'incompatible';

export interface UnionReceiverContext {
  readonly declaredAtScope: ScopeId;
  readonly position: TypeRef['lookupPosition'];
  readonly classOfArm: (name: string) => SymbolDefinition | undefined;
  readonly scopes: ScopeResolutionIndexes;
  readonly parsedFiles: readonly ParsedFile[];
  readonly incompleteBases?: ReadonlySet<string>;
  readonly callerFile: string;
  readonly site: ReferenceSite;
}

export interface UnionReceiver {
  readonly arms: readonly SymbolDefinition[];
  readonly acceptsMember: (member: SymbolDefinition) => boolean;
}

/** Authoritative binding or refusal for a provider-owned type-reference site. */
export type TypeReferenceBinding =
  | { readonly definition: SymbolDefinition }
  | {
      readonly reason: TypeReferenceSuppressionReason;
      readonly detail: string;
      readonly candidateIds?: readonly string[];
    };

export type ReceiverMemberResolution =
  | {
      readonly kind: 'resolved';
      readonly definition: SymbolDefinition;
      /** A selected member's result may be declared outside its receiver's scope. */
      readonly resultType?: { readonly spelling: string; readonly scope: ScopeId };
    }
  | {
      readonly kind: 'ambiguous' | 'unknown' | 'inapplicable';
      readonly candidateIds: readonly string[];
      /** A local declaration typed by argument inference before a later
       * applicability check failed. This does not select a callee. */
      readonly inferredArgument?: { readonly name: string; readonly type: TypeRef };
      /** False when candidate enumeration itself could not be completed. */
      readonly candidateSetComplete?: boolean;
      readonly detail?: string;
    };

/** The executable target can be known even when no source signature was selected. */
export type UnqualifiedCallResolution =
  | ReceiverMemberResolution
  | {
      readonly kind: 'implementation';
      readonly definition: SymbolDefinition;
      readonly candidateIds: readonly string[];
      /** A declaration whose return type every viable signature shares. */
      readonly commonReturnSource?: SymbolDefinition;
    };

export interface ConstructorCallSite {
  readonly site: ReferenceSite;
  readonly scopes: ScopeResolutionIndexes;
  readonly constructorsOf: (owner: SymbolDefinition) => readonly SymbolDefinition[];
}

/** A bound type may be split across declarations or constructed in several compilations. */
export type QualifiedConstructorResult =
  | readonly (readonly SymbolDefinition[])[]
  | {
      readonly resolution: ReceiverMemberResolution;
      readonly additionalTargets?: readonly SymbolDefinition[];
    };

export interface ImportResolutionContext {
  readonly parsedFiles: readonly ParsedFile[];
  readonly parsedImport?: ParsedImport;
}

/** What `resolveImportTarget` resolves against: the workspace's files, their
 *  paths, and the opaque value `loadResolutionConfig` returned. */
export interface ImportResolutionWorkspace {
  readonly parsedFiles: readonly ParsedFile[];
  readonly allFilePaths: ReadonlySet<string>;
  readonly resolutionConfig: unknown;
}

/** Re-exported for ScopeResolver consumers — same shape as
 *  `RegistryProviders.constraintCompatibility`'s third parameter. */
export type { ConstraintContext } from 'cimigraph-shared';

/** How a container's element was reached in the source. `await` is the
 *  value an awaitable wrapper yields — name-free, like `index`; it carries
 *  `name?: undefined` so a provider that reads `via.name` after ruling out
 *  `index` keeps type-checking. A provider answers `undefined` for any route
 *  it does not recognize, which is an answer ("not that kind of container"),
 *  so a language without an await route keeps the fold's identity behaviour. */
export type ElementAccessRoute =
  | {
      readonly kind: 'index';
      /** Record a proven invalid operand so later name lookups skip this reference. */
      readonly rejectOperand?: () => undefined;
      /** The indexed value cannot bind the selected project member. Suppress its fallback lookup. */
      readonly markMemberlessElement?: () => void;
      /** Member selected directly on this indexed value, when validating the final subscript. */
      readonly selectedMember?: string;
      /** Per-step output for a subscript whose result is known by identity.
       * Its spelling alone can select a different class at the container. */
      readonly elementResult?: {
        binding?: { readonly definition: SymbolDefinition; readonly scope: ScopeId };
      };
      /** An independent walk already checked the operand using established
       * container types. A candidate from a heuristic cannot reject it again. */
      readonly operandChecked?: boolean;
      /** Provider-classified literal or the lexical operand's declared type. */
      readonly operand?: { readonly kind: 'literal' | 'type'; readonly value: string };
      /** A provider can inspect a name whose declaration supplied no written type. */
      readonly untypedBinding?: () =>
        | {
            readonly name: string;
            readonly route: Extract<ElementAccessRoute, { kind: 'index' }>;
          }
        | undefined;
      /** Imports and type parameters are resolved where the respective type was written. */
      readonly declarationContext?: {
        readonly scope: ScopeId;
        readonly position?: SourcePosition;
        readonly indexes: ScopeResolutionIndexes;
        readonly operandBinding?: TypeRef;
        /** The subscript can use a different lexical environment from the container. */
        readonly useSite: { readonly inScope: ScopeId; readonly atRange?: SourcePosition };
      };
      /** Can a visible declaration override a built-in name used by this rule? */
      readonly hasDeclaration?: (
        name: string,
        matches?: (claim: NameClaimResult) => boolean,
      ) => boolean;
    }
  | { readonly kind: 'await'; readonly name?: undefined }
  | { readonly kind: 'accessor'; readonly name: string };

/** One structurally-detected implementor plus the receiver form in which it
 *  satisfies the interface (see `detectInterfaceImplementations`). */
export interface StructuralImplementor {
  readonly structDefId: string;
  readonly receiverForm: 'value' | 'pointer';
}

/**
 * One interface whose satisfaction check could not be COMPLETED for at least
 * one candidate type — not one that was checked and came out negative.
 *
 * The distinction is the whole point (#2873): a detector that reports only
 * positives makes "nobody implements this" and "we could not tell whether
 * anybody implements this" byte-identical, and the second one silently becomes
 * a confident zero in `impact`. Consumers must not turn these into edges; they
 * exist so a query can say it is answering with a lower bound.
 */
export interface UndecidedSatisfaction {
  readonly interfaceDefId: string;
  readonly interfaceName: string;
  readonly filePath: string;
  /** How many candidate types went unjudged for this interface. */
  readonly undecidedCandidates: number;
  /**
   * The candidate types themselves, by name.
   *
   * Both sides are recorded because a query arrives from either one. Asking
   * `impact` about the IMPLEMENTATION — the case #2873 reports — never touches
   * the interface node at all: the walk starts at a method whose owner has no
   * heritage edge precisely because the check was undecided, so an
   * interface-keyed record alone would leave that query unhedged.
   */
  readonly candidateNames: readonly string[];
}

/** What `detectInterfaceImplementations` answers: the positives, plus the
 *  questions it could not answer. */
export interface StructuralImplementationResult {
  readonly implementations: Map<string, readonly StructuralImplementor[]>;
  /** Concrete methods matched to contract declarations by the provider after
   * substituting the arguments of an observed generic interface. */
  readonly methodImplementations?: ReadonlyMap<SymbolDefinition, ReadonlySet<SymbolDefinition>>;
  readonly undecided: readonly UndecidedSatisfaction[];
}

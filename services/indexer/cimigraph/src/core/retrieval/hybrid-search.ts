/**
 * Hybrid Search with Reciprocal Rank Fusion (RRF)
 *
 * Combines BM25 (keyword) and semantic (embedding) search results.
 * Uses RRF to merge rankings without needing score normalization.
 *
 * This is the same approach used by Elasticsearch, Pinecone, and other
 * production search systems.
 */

import { type BM25SearchResult, type FTSSearchResponse, redactPaths } from './bm25-index.js';
import type { SemanticSearchResult } from './types.js';
import { rethrowSymbolIdentityError } from './query-result-integrity.js';

/**
 * RRF constant - standard value used in the literature
 * Higher values give more weight to lower-ranked results
 */
const RRF_K = 60;

export interface HybridSearchResult {
  filePath: string;
  score: number; // RRF score
  rank: number; // Final rank
  sources: ('bm25' | 'semantic')[]; // Which methods found this

  // Metadata from semantic search (if available)
  nodeId?: string;
  name?: string;
  label?: string;
  startLine?: number;
  endLine?: number;

  // Original scores for debugging
  bm25Score?: number;
  semanticScore?: number;
}

/**
 * Perform hybrid search combining BM25 and semantic results
 *
 * @param bm25Results - Results from BM25 keyword search
 * @param semanticResults - Results from semantic/embedding search
 * @param limit - Maximum results to return
 * @returns Merged and re-ranked results
 */
export const mergeWithRRF = (
  bm25Results: BM25SearchResult[],
  semanticResults: SemanticSearchResult[],
  limit: number = 10,
): HybridSearchResult[] => {
  const merged = new Map<string, HybridSearchResult>();

  // Guard against undefined/null inputs (#1489) — when the keyword lane is
  // unavailable, bm25Results can arrive as undefined and the for-loop would
  // throw "bm25Results is not iterable".
  const safeBm25 = bm25Results ?? [];
  const safeSemantic = semanticResults ?? [];

  // Process BM25 results
  for (let i = 0; i < safeBm25.length; i++) {
    const r = safeBm25[i];
    const rrfScore = 1 / (RRF_K + i + 1); // i+1 because rank starts at 1

    merged.set(r.filePath, {
      filePath: r.filePath,
      score: rrfScore,
      rank: 0, // Will be set after sorting
      sources: ['bm25'],
      bm25Score: r.score,
    });
  }

  // Process semantic results and merge
  for (let i = 0; i < safeSemantic.length; i++) {
    const r = safeSemantic[i];
    const rrfScore = 1 / (RRF_K + i + 1);

    const existing = merged.get(r.filePath);
    if (existing) {
      // Found by both methods (or multiple semantic chunks in the same file) - add scores
      existing.score += rrfScore;
      if (!existing.sources.includes('semantic')) {
        existing.sources.push('semantic');
      }

      // Preserve metadata from the highest-ranked semantic hit for this file
      if (existing.semanticScore === undefined) {
        existing.semanticScore = 1 - r.distance;
        existing.nodeId = r.nodeId;
        existing.name = r.name;
        existing.label = r.label;
        existing.startLine = r.startLine;
        existing.endLine = r.endLine;
      }
    } else {
      // Only found by semantic
      merged.set(r.filePath, {
        filePath: r.filePath,
        score: rrfScore,
        rank: 0,
        sources: ['semantic'],
        semanticScore: 1 - r.distance,
        nodeId: r.nodeId,
        name: r.name,
        label: r.label,
        startLine: r.startLine,
        endLine: r.endLine,
      });
    }
  }

  // Sort by RRF score descending
  const sorted = Array.from(merged.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  // Assign final ranks
  sorted.forEach((r, i) => {
    r.rank = i + 1;
  });

  return sorted;
};

/** A ranked entry from one retrieval lane, keyed by node identity. */
export interface RrfLaneEntry {
  /** Stable node key, e.g. `${kbId}|${graphId}|${revision}|${nodeUid}`. */
  key: string;
  nodeUid?: string;
  name?: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  /** Lane-native score, kept for debugging only — RRF uses ranks. */
  nativeScore?: number;
}

export interface RrfLaneResult extends RrfLaneEntry {
  /** Sum of per-lane reciprocal-rank contributions. */
  score: number;
  rank: number;
  /** Zero-based indexes of lanes that produced this key. */
  lanes: number[];
  /** Best (smallest) rank this key achieved in any single lane. */
  bestLaneRank: number;
}

/**
 * Key-based RRF fusion for the enterprise pipeline (design §6.3). Unlike
 * {@link mergeWithRRF} (filePath-keyed, legacy desktop behavior), a node may
 * appear several times within ONE lane (multiple chunks of the same node):
 * first fold each node to its best in-lane rank, then fuse across lanes with
 * RRF(d) = Σ 1/(k + rank_i(d)), then re-rank by the fused score.
 *
 * Metadata is carried from the occurrence holding the best lane rank.
 */
export const mergeLanesWithRRF = (
  lanes: readonly (readonly RrfLaneEntry[])[],
  options?: { k?: number; limit?: number },
): RrfLaneResult[] => {
  const k = options?.k ?? RRF_K;
  const limit = options?.limit ?? 10;

  // Fold each lane INDEPENDENTLY to per-key best rank (position order = rank
  // order). A global fold would keep only one lane's hit per key and silently
  // drop the other lanes' reciprocal-rank contributions.
  const bestPerLane = new Map<string, Map<number, { rank: number; entry: RrfLaneEntry }>>();
  lanes.forEach((lane, laneIndex) => {
    lane.forEach((entry, position) => {
      const rank = position + 1;
      const perLane = bestPerLane.get(entry.key) ?? new Map<number, { rank: number; entry: RrfLaneEntry }>();
      const existing = perLane.get(laneIndex);
      if (!existing || rank < existing.rank) perLane.set(laneIndex, { rank, entry });
      bestPerLane.set(entry.key, perLane);
    });
  });

  // Sum reciprocal-rank contributions per key across lanes.
  const ranked = Array.from(bestPerLane.entries())
    .map(([key, perLane]) => {
      const hits = Array.from(perLane.entries());
      const score = hits.reduce((acc, [, hit]) => acc + 1 / (k + hit.rank), 0);
      const [bestLane, best] = hits.reduce((acc, cur) => (cur[1].rank < acc[1].rank ? cur : acc));
      return {
        ...best.entry,
        score,
        rank: 0,
        lanes: hits.map(([lane]) => lane).sort((a, b) => a - b),
        bestLaneRank: best.rank,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  ranked.forEach((r, i) => {
    r.rank = i + 1;
  });
  return ranked;
};

/**
 * Format hybrid results for LLM consumption
 */
export const formatHybridResults = (results: HybridSearchResult[]): string => {
  if (results.length === 0) {
    return 'No results found.';
  }

  const formatted = results.map((r, i) => {
    const sources = r.sources.join(' + ');
    const location =
      r.startLine !== undefined ? ` (lines ${r.startLine}-${r.endLine ?? r.startLine})` : '';
    const label = r.label ? `${r.label}: ` : 'File: ';
    const name = r.name || r.filePath.split(/[/\\]/).pop() || r.filePath;

    return `[${i + 1}] ${label}${name}
    File: ${r.filePath}${location}
    Found by: ${sources}
    Relevance: ${r.score.toFixed(4)}`;
  });

  return `Found ${results.length} results:\n\n${formatted.join('\n\n')}`;
};

/**
 * Execute keyword + semantic search and merge with RRF. Both lanes are
 * injected, keeping this module environment-agnostic (design §3): the
 * desktop product injects LadybugDB FTS and vector search; the enterprise
 * pipeline injects Elasticsearch lexical and kNN lanes.
 *
 * When the keyword lane is unavailable (missing indexes, opted-out index)
 * falls back to semantic-only results instead of crashing (#1489); in the
 * disabled case no keyword query is issued at all. A failing semantic lane
 * degrades to keyword-only and is flagged via `semanticFailed` so callers
 * can apply the design §6.3 degradation rules (hybrid→lexical, semantic
 * never silently faked).
 */
export const hybridSearch = async (
  query: string,
  limit: number,
  keywordSearch: (query: string, limit: number) => Promise<FTSSearchResponse>,
  semanticSearch: (query: string, limit: number) => Promise<SemanticSearchResult[]>,
): Promise<{
  results: HybridSearchResult[];
  ftsAvailable: boolean;
  ftsQueryErrors: readonly string[];
  ftsMissingIndexes: readonly string[];
  semanticFailed: boolean;
}> => {
  // Both lanes run concurrently; corruption errors are re-thrown after the
  // sibling settles so neither lane queries after its session is released.
  const [keyword, semantic] = await Promise.allSettled([
    (async (): Promise<FTSSearchResponse> => {
      try {
        return await keywordSearch(query, limit);
      } catch (error) {
        rethrowSymbolIdentityError(error);
        return {
          results: [],
          ftsAvailable: false,
          // Only the server log consumes these diagnostics. Do not keep a
          // stack, nested cause, or arbitrary non-Error rejection value.
          nonBenignErrors: [
            (error instanceof Error ? redactPaths(error.message).slice(0, 300) : '') ||
              'FTS search raised an unexpected error',
          ],
        };
      }
    })(),
    Promise.resolve(semanticSearch(query, limit)).then(
      (results) => ({ failed: false as const, results: results ?? [] }),
      (error) => {
        rethrowSymbolIdentityError(error);
        return { failed: true as const, results: [] as SemanticSearchResult[] };
      },
    ),
  ]);
  if (keyword.status === 'rejected') throw keyword.reason;
  if (semantic.status === 'rejected') throw semantic.reason;
  const fts = keyword.value;
  return {
    results: mergeWithRRF(fts.results, semantic.value.results, limit),
    ftsAvailable: fts.ftsAvailable,
    ftsQueryErrors: fts.nonBenignErrors ?? [],
    ftsMissingIndexes: fts.missingIndexes ?? [],
    semanticFailed: semantic.value.failed,
  };
};

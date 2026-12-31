/**
 * Full-Text Search (BM25 lane) — portable core
 *
 * Query-time text normalization, per-file top-3 score aggregation and
 * availability/diagnostic accounting, decoupled from any specific store.
 * Callers inject one `FtsTableQuery` per searchable table (LadybugDB FTS in
 * the desktop product, Elasticsearch in the enterprise pipeline) and this
 * module produces the merged `FTSSearchResponse` both lanes already share.
 *
 * Reads fresh state on every query (no cached tables to drift). The one
 * exception is an explicit opt-out (#3091): a `disabledReason` short-circuits
 * to an empty, unavailable response without issuing any query at all.
 */

import {
  assertIdentityFields,
  assertSymbolIdentity,
} from './query-result-integrity.js';
import {
  applyCjkSegmentationIfEnabled,
  MAX_CJK_SEGMENTATION_QUERY_LENGTH,
} from './cjk-segmentation.js';

export interface BM25SearchResult {
  filePath: string;
  score: number;
  rank: number;
  nodeIds?: string[];
}

export interface FTSSearchResponse {
  results: BM25SearchResult[];
  /** True when a query succeeded, or every searchable table is proven empty. */
  ftsAvailable: boolean;
  /**
   * Redacted (via {@link redactPaths}) message(s) from per-table queries that
   * failed for a reason OTHER than "index doesn't exist" (#2767) — a real
   * query/connection error was previously indistinguishable from a
   * genuinely-missing index. Populated whenever ANY table hit a non-benign
   * error, regardless of whether other tables succeeded.
   */
  nonBenignErrors?: string[];
  /** Configured table names that could not be queried because their index is missing. */
  missingIndexes?: string[];
}

/**
 * Optional-field shape rather than a discriminated union: this project builds
 * with `strict: false` (no `strictNullChecks`), under which TypeScript's
 * control-flow narrowing across an `if/else` on a boolean discriminant is
 * unreliable. `rows` present means success; `rows` absent means failure, with
 * `benign`/`message` describing why (`benign: true` = index missing).
 */
export interface FTSQueryOutcome {
  rows?: Array<{ filePath: string; score: number; nodeId: string; name?: string }>;
  benign?: boolean;
  message?: string;
}

/**
 * One searchable table. `run` receives the normalized query text (see
 * {@link normalizeFtsQuery}) and returns rows or a failure outcome; the
 * injected adapter owns SQL/cypher/DSL construction and error classification.
 * `provenEmpty: true` lets an adapter assert the table has no rows without
 * issuing a query (the "zero matches" vs "index missing" disambiguation).
 */
export interface FtsTableQuery {
  name: string;
  provenEmpty?: boolean;
  run(normalizedQuery: string, limit: number): Promise<FTSQueryOutcome>;
}

/** FTS opt-out reason recorded for an index (#3091); short-circuits search. */
export type FtsDisabledReason = 'disabled-by-policy' | 'unsupported-store';

/**
 * Collapse line-terminators and tabs to single spaces. Applied
 * unconditionally at both index time and query time — the two must never
 * diverge, or MATCH terms stop agreeing with indexed terms.
 */
export const normalizeFtsText = (text: string): string =>
  text.replace(/[\r\n\t]+/g, ' ').trim();

/**
 * Build the query-time search text: CJK segmentation (when enabled) composed
 * BEFORE whitespace normalization, in the SAME order as the write path
 * (normalizeFtsText(applyCjkSegmentationIfEnabled(text))). Segmentation is
 * skipped for pathologically long queries (MAX_CJK_SEGMENTATION_QUERY_LENGTH)
 * — the query still searches correctly, just without CJK sub-phrase
 * segmentation. Index-time writers MUST use this same function.
 */
export const normalizeFtsQuery = (query: string): string =>
  normalizeFtsText(
    query.length <= MAX_CJK_SEGMENTATION_QUERY_LENGTH
      ? applyCjkSegmentationIfEnabled(query)
      : query,
  );

/**
 * Strip absolute path fragments from diagnostic messages before they reach
 * logs or clients. Replaces drive-letter and POSIX home-directory rooted
 * substrings with a placeholder.
 */
export const redactPaths = (message: string): string =>
  message
    .replace(/[A-Za-z]:\\[^\s'"]*/g, '[path]')
    .replace(/(?:\/(?:home|Users|root|mnt)\/[^\s'"]*)/g, '[path]');

/**
 * Search the injected tables and merge by filePath, summing scores for the
 * same file. Availability rules (inherited from the LadybugDB lane):
 *  - any successful query  → ftsAvailable = true
 *  - every table proven empty → ftsAvailable = true (a genuine zero-match)
 *  - otherwise → ftsAvailable = false, with missing/nonBenign diagnostics
 *
 * Queries run sequentially, mirroring the connection-contention-avoiding
 * behavior of the original implementation.
 */
export const searchFTS = async (
  query: string,
  tables: readonly FtsTableQuery[],
  limit: number = 20,
  disabledReason?: FtsDisabledReason,
): Promise<FTSSearchResponse> => {
  if (disabledReason) return { results: [], ftsAvailable: false };
  const searchQuery = normalizeFtsQuery(query);
  const resultsByTable: FTSQueryOutcome['rows'][] = [];
  let queriesSucceeded = 0;
  const nonBenignErrors: string[] = [];
  const missingIndexes: string[] = [];

  for (const table of tables) {
    if (table.provenEmpty) continue;
    let outcome: FTSQueryOutcome;
    try {
      outcome = await table.run(searchQuery, limit);
    } catch (e) {
      outcome = { benign: false, message: e instanceof Error ? e.message : String(e) };
    }
    if (outcome.rows) {
      queriesSucceeded++;
      resultsByTable.push(outcome.rows);
    } else if (outcome.benign) {
      missingIndexes.push(table.name);
    } else {
      nonBenignErrors.push(redactPaths(outcome.message ?? 'Unknown FTS query error'));
    }
  }

  const allTablesEmpty =
    tables.length > 0 && tables.every((table) => table.provenEmpty === true);
  const ftsAvailable = queriesSucceeded > 0 || allTablesEmpty;

  // Collect all node scores per filePath, asserting identity fields on rows
  // that carry them, so corruption cannot silently propagate into rankings.
  const fileNodeScores = new Map<string, Array<{ score: number; nodeId: string }>>();
  for (const rows of resultsByTable) {
    for (const r of rows) {
      assertSymbolIdentity(r.nodeId);
      if (r.name !== undefined) assertIdentityFields(r.name, r.filePath);
      if (!fileNodeScores.has(r.filePath)) fileNodeScores.set(r.filePath, []);
      fileNodeScores.get(r.filePath)!.push({ score: r.score, nodeId: r.nodeId });
    }
  }

  // Sum the top-3 highest-scoring nodes per file and collect their nodeIds.
  // Summing all nodes naively inflates scores for files with many mediocre
  // matches (e.g. test files) over files with a single highly-relevant symbol.
  const merged = new Map<string, { filePath: string; score: number; nodeIds: string[] }>();
  for (const [filePath, entries] of fileNodeScores) {
    const top3 = [...entries].sort((a, b) => b.score - a.score).slice(0, 3);
    merged.set(filePath, {
      filePath,
      score: top3.reduce((acc, e) => acc + e.score, 0),
      nodeIds: top3.map((e) => e.nodeId).filter((id) => id),
    });
  }

  // Sort by score descending and add rank
  const sorted = Array.from(merged.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return {
    results: sorted.map((r, index) => ({
      filePath: r.filePath,
      score: r.score,
      rank: index + 1,
      nodeIds: r.nodeIds,
    })),
    ftsAvailable,
    ...(nonBenignErrors.length > 0 && { nonBenignErrors }),
    ...(missingIndexes.length > 0 && { missingIndexes }),
  };
};

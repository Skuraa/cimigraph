/**
 * Portable retrieval core contracts (design §3/§6.3).
 *
 * Covers the injectable BM25 lane (searchFTS), both RRF fusions (filePath-keyed
 * legacy + node-keyed enterprise), the query-time CJK/whitespace normalization
 * pipeline, path redaction, the two-lane hybridSearch orchestration with its
 * degradation rules, and the HTTP-only embedding identity.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  FtsTableQuery,
  normalizeFtsQuery,
  normalizeFtsText,
  redactPaths,
  searchFTS,
} from '../../../src/core/retrieval/bm25-index.js';
import {
  formatHybridResults,
  hybridSearch,
  mergeLanesWithRRF,
  mergeWithRRF,
  RrfLaneEntry,
} from '../../../src/core/retrieval/hybrid-search.js';
import {
  applyCjkSegmentationIfEnabled,
  initialiseSearchFTSCjkSegmentation,
} from '../../../src/core/retrieval/cjk-segmentation.js';
import { resolveEmbeddingIdentity } from '../../../src/core/retrieval/embedding-identity.js';
import { SymbolIdentityError } from '../../../src/core/retrieval/query-result-integrity.js';
import { EMBEDDING_TEXT_TEMPLATE_VERSION } from '../../../src/core/retrieval/types.js';

const table = (
  name: string,
  run: FtsTableQuery['run'],
  provenEmpty?: boolean,
): FtsTableQuery => ({ name, run, provenEmpty });

const rows = (file: string, ...specs: Array<[string, number, string]>) =>
  specs.map(([nodeId, score, sym]) => ({ filePath: file, score, nodeId, name: sym }));

describe('normalizeFtsText / normalizeFtsQuery', () => {
  it('collapses line terminators and tabs to single spaces', () => {
    expect(normalizeFtsText('a\r\nb\t\tc')).toBe('a b c');
    expect(normalizeFtsText('  padded  ')).toBe('padded');
  });

  it('is the identity function for plain ASCII when segmentation is off', () => {
    vi.stubEnv('CIMIGRAPH_FTS_CJK_SEGMENTATION', '');
    expect(initialiseSearchFTSCjkSegmentation()).toBe('none');
    expect(normalizeFtsQuery('hello world')).toBe('hello world');
  });

  it('composes CJK bigram segmentation before whitespace normalization', () => {
    vi.stubEnv('CIMIGRAPH_FTS_CJK_SEGMENTATION', 'bigram');
    expect(initialiseSearchFTSCjkSegmentation()).toBe('bigram');
    // Same example as segmentCjkSpans' doc: ERP审批流程 -> ERP 审批 批流 流程
    expect(normalizeFtsQuery('ERP审批流程')).toBe('ERP 审批 批流 流程');
    expect(applyCjkSegmentationIfEnabled('一二三')).toBe('一二 二三');
  });

  it('skips segmentation for pathologically long queries but still normalizes', () => {
    vi.stubEnv('CIMIGRAPH_FTS_CJK_SEGMENTATION', 'bigram');
    initialiseSearchFTSCjkSegmentation();
    const long = '一'.repeat(2001);
    expect(normalizeFtsQuery(long)).toBe(long);
    expect(normalizeFtsQuery(`${long}\t`)).toBe(long);
  });

  it('rejects an unsupported segmentation mode at resolution time', () => {
    vi.stubEnv('CIMIGRAPH_FTS_CJK_SEGMENTATION', 'trigram');
    expect(() => initialiseSearchFTSCjkSegmentation()).toThrow(/CIMIGRAPH_FTS_CJK_SEGMENTATION/);
  });
});

describe('redactPaths', () => {
  it('strips drive-letter and POSIX home rooted fragments', () => {
    expect(redactPaths('boom at D:\\secret\\mod.ts')).toBe('boom at [path]');
    expect(redactPaths('/home/u/key and /Users/x/a.ts plus /mnt/data')).toBe(
      '[path] and [path] plus [path]',
    );
  });
});

describe('searchFTS', () => {
  it('short-circuits to an unavailable empty response when disabled', async () => {
    const run = vi.fn();
    const res = await searchFTS('q', [table('t', run)], 20, 'disabled-by-policy');
    expect(res).toEqual({ results: [], ftsAvailable: false });
    expect(run).not.toHaveBeenCalled();
  });

  it('reports missing indexes separately from real query errors', async () => {
    const res = await searchFTS('q', [
      table('missing', async () => ({ benign: true, message: 'no such table' })),
      table('ok', async () => ({ rows: rows('a.ts', ['n1', 3, 'alpha']) })),
    ]);
    expect(res.ftsAvailable).toBe(true);
    expect(res.missingIndexes).toEqual(['missing']);
    expect(res.nonBenignErrors).toBeUndefined();
    expect(res.results.map((r) => r.filePath)).toEqual(['a.ts']);
  });

  it('classifies every-table-proven-empty as available', async () => {
    const res = await searchFTS('q', [
      table('t1', vi.fn(), true),
      table('t2', async () => ({ rows: [] })),
    ]);
    // t2 succeeded with zero rows -> available, no diagnostics.
    expect(res.ftsAvailable).toBe(true);
    expect(res.results).toEqual([]);
    expect(res.missingIndexes).toBeUndefined();
  });

  it('marks unavailable only when no table answered and none is proven empty', async () => {
    const res = await searchFTS('q', [
      table('missing', async () => ({ benign: true, message: 'no such table' })),
      table('broken', async () => ({ message: 'corrupt at C:\\x\\idx' })),
    ]);
    expect(res.ftsAvailable).toBe(false);
    expect(res.missingIndexes).toEqual(['missing']);
    expect(res.nonBenignErrors).toEqual(['corrupt at [path]']);
  });

  it('redacts and reports a thrown query error without failing other tables', async () => {
    const res = await searchFTS('q', [
      table('throws', async () => {
        throw new Error('connection refused at E:\\db\\fts');
      }),
      table('ok', async () => ({ rows: rows('b.ts', ['n2', 1, 'beta']) })),
    ]);
    expect(res.ftsAvailable).toBe(true);
    expect(res.nonBenignErrors).toEqual(['connection refused at [path]']);
    expect(res.results).toHaveLength(1);
  });

  it('sums only the top-3 node scores per file and ranks files by that sum', async () => {
    const res = await searchFTS('q', [
      table('ok', async () => ({
        rows: [
          ...rows('many.ts', ['n1', 5, 'a'], ['n2', 4, 'b'], ['n3', 3, 'c'], ['n4', 2, 'd'], ['n5', 1, 'e']),
          ...rows('one.ts', ['n9', 10, 'z']),
        ],
      })),
    ]);
    expect(res.results).toHaveLength(2);
    expect(res.results[0]).toMatchObject({
      filePath: 'many.ts',
      score: 5 + 4 + 3,
      rank: 1,
      nodeIds: ['n1', 'n2', 'n3'],
    });
    expect(res.results[1]).toMatchObject({ filePath: 'one.ts', score: 10, rank: 2 });
  });

  it('rejects a corrupt node identity instead of ranking it', async () => {
    await expect(
      searchFTS('q', [table('bad', async () => ({ rows: rows('a.ts', ['bad\0id', 1, 'x']) }))]),
    ).rejects.toBeInstanceOf(SymbolIdentityError);
  });
});

describe('mergeWithRRF (filePath-keyed legacy fusion)', () => {
  const bm25 = (file: string, score: number) => ({ filePath: file, score, rank: 0 });
  const sem = (file: string, distance: number, nodeId = 'n') => ({
    nodeId,
    name: file,
    label: 'Function',
    filePath: file,
    distance,
  });

  it('boosts files found by both lanes', () => {
    const out = mergeWithRRF([bm25('a.ts', 9), bm25('b.ts', 8)], [sem('b.ts', 0.1)], 10);
    expect(out[0].filePath).toBe('b.ts');
    expect(out[0].sources).toEqual(['bm25', 'semantic']);
    expect(out[0].score).toBeCloseTo(1 / 61 + 1 / 62, 10);
    expect(out[1].filePath).toBe('a.ts');
    expect(out.map((r) => r.rank)).toEqual([1, 2]);
  });

  it('carries metadata from the highest-ranked semantic hit of the file', () => {
    const out = mergeWithRRF(
      [],
      [sem('a.ts', 0.5, 'first'), sem('a.ts', 0.9, 'second')],
      10,
    );
    expect(out).toHaveLength(1);
    expect(out[0].nodeId).toBe('first');
    expect(out[0].semanticScore).toBeCloseTo(1 - 0.5, 10);
  });

  it('tolerates null/undefined lanes (#1489)', () => {
    expect(mergeWithRRF(undefined as never, [], 5)).toEqual([]);
    expect(mergeWithRRF([], undefined as never, 5)).toEqual([]);
  });
});

describe('mergeLanesWithRRF (node-keyed fusion, design §6.3)', () => {
  const entry = (key: string, name?: string): RrfLaneEntry => ({ key, name });

  it('folds same-key hits within a lane to their best rank before fusing', () => {
    // k1 appears at lane-0 rank 1 AND rank 3; folding keeps rank 1.
    const out = mergeLanesWithRRF([[entry('k1', 'best'), entry('kx'), entry('k1', 'dup')]]);
    expect(out).toHaveLength(2);
    const k1 = out.find((r) => r.key === 'k1')!;
    expect(k1.score).toBeCloseTo(1 / 61, 10);
    expect(k1.bestLaneRank).toBe(1);
    expect(k1.name).toBe('best'); // metadata from the best-ranked occurrence
    expect(k1.lanes).toEqual([0]);
  });

  it('sums reciprocal ranks across lanes so agreement wins', () => {
    const out = mergeLanesWithRRF([
      [entry('agree'), entry('only0')],
      [entry('agree'), entry('only1')],
    ]);
    expect(out[0]).toMatchObject({ key: 'agree', score: 2 / 61, bestLaneRank: 1, lanes: [0, 1] });
    expect(out[0].rank).toBe(1);
    expect(out.slice(1).every((r) => r.score < 2 / 61)).toBe(true);
  });

  it('honors the limit option', () => {
    const lane = [entry('a'), entry('b'), entry('c'), entry('d')];
    expect(mergeLanesWithRRF([lane], { limit: 2 })).toHaveLength(2);
  });
});

describe('hybridSearch (injectable two-lane orchestration)', () => {
  const kw = (files: string[], available = true) => async () => ({
    results: files.map((f, i) => ({ filePath: f, score: 10 - i, rank: i + 1 })),
    ftsAvailable: available,
  });
  const sem = (files: string[]) => async () =>
    files.map((f, i) => ({
      nodeId: `n${i}`,
      name: f,
      label: 'Function',
      filePath: f,
      distance: 0.1 * i,
    }));

  it('merges both healthy lanes', async () => {
    const out = await hybridSearch('q', 10, kw(['a.ts']), sem(['b.ts']));
    expect(out.ftsAvailable).toBe(true);
    expect(out.semanticFailed).toBe(false);
    expect(out.ftsQueryErrors).toEqual([]);
    expect(out.results.map((r) => r.filePath)).toEqual(['a.ts', 'b.ts']);
  });

  it('degrades to semantic-only when the keyword lane is unavailable', async () => {
    const out = await hybridSearch('q', 10, kw([], false), sem(['s.ts']));
    expect(out.ftsAvailable).toBe(false);
    expect(out.results.map((r) => r.filePath)).toEqual(['s.ts']);
    expect(out.results[0].sources).toEqual(['semantic']);
  });

  it('records a redacted error when the keyword lane throws, still returning semantic hits', async () => {
    const out = await hybridSearch(
      'q',
      10,
      async () => {
        throw new Error('boom at F:\\idx\\fts');
      },
      sem(['s.ts']),
    );
    expect(out.ftsAvailable).toBe(false);
    expect(out.ftsQueryErrors).toEqual(['boom at [path]']);
    expect(out.results.map((r) => r.filePath)).toEqual(['s.ts']);
  });

  it('flags semantic failure and serves keyword-only results', async () => {
    const out = await hybridSearch(
      'q',
      10,
      kw(['k.ts']),
      async () => {
        throw new Error('embedding endpoint down');
      },
    );
    expect(out.semanticFailed).toBe(true);
    expect(out.results.map((r) => r.filePath)).toEqual(['k.ts']);
  });

  it('propagates symbol-identity corruption instead of degrading', async () => {
    await expect(
      hybridSearch(
        'q',
        10,
        kw(['k.ts']),
        async () => {
          throw new SymbolIdentityError();
        },
      ),
    ).rejects.toBeInstanceOf(SymbolIdentityError);
  });
});

describe('formatHybridResults', () => {
  it('renders the empty case', () => {
    expect(formatHybridResults([])).toBe('No results found.');
  });

  it('lists sources and location per result', () => {
    const text = formatHybridResults([
      {
        filePath: 'src/a.ts',
        score: 0.0325,
        rank: 1,
        sources: ['bm25', 'semantic'],
        label: 'Function',
        name: 'doWork',
        startLine: 10,
        endLine: 20,
      },
    ]);
    expect(text).toContain('Found 1 result');
    expect(text).toContain('Function: doWork');
    expect(text).toContain('(lines 10-20)');
    expect(text).toContain('Found by: bm25 + semantic');
  });
});

describe('resolveEmbeddingIdentity (HTTP-only)', () => {
  it('throws when HTTP embedding is not configured', () => {
    vi.stubEnv('CIMIGRAPH_EMBEDDING_URL', '');
    vi.stubEnv('CIMIGRAPH_EMBEDDING_MODEL', '');
    expect(() => resolveEmbeddingIdentity()).toThrow(/CIMIGRAPH_EMBEDDING_URL/);
  });

  it('derives a stable identity from the configured endpoint and model', () => {
    vi.stubEnv('CIMIGRAPH_EMBEDDING_URL', 'https://e.example/v1');
    vi.stubEnv('CIMIGRAPH_EMBEDDING_MODEL', 'test-model');
    vi.stubEnv('CIMIGRAPH_EMBEDDING_DIMS', '512');
    const id = resolveEmbeddingIdentity();
    expect(id.model).toBe('test-model');
    expect(id.dimensions).toBe(512);
    expect(id.provider).toMatch(/^http:[0-9a-f]{64}$/);
    expect(resolveEmbeddingIdentity()).toEqual(id);
  });
});

describe('types', () => {
  it('pins the embedding text template version', () => {
    expect(EMBEDDING_TEXT_TEMPLATE_VERSION).toBe(1);
  });
});

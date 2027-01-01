// Repair plan B acceptance: the builder's embedding configuration is the
// retrieval module's own DEFAULT_EMBEDDING_CONFIG merged with explicit
// overrides, validated at startup, and the shared chunker guarantees that
// every accepted node yields at least one embedding input — the foundation
// the zero-document policy in search-index-builder.test.js builds on. This file
// exercises the REAL compiled dist (services/indexer/cimigraph/dist).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nodeIdentity } from '../src/graph-reader.js';
import { resolveEmbeddingConfig, validateEmbeddingConfig } from '../src/search-index-builder.js';

// The dist is a git-ignored build artifact; keep `npm test` green on fresh
// clones by skipping (not failing) the dist-backed cases when absent.
let distMissing = false;
try {
  await import('../../cimigraph/dist/core/retrieval/index.js');
} catch {
  distMissing = true;
}

test('the merged default embedding config validates', async (t) => {
  if (distMissing) return t.skip('cimigraph retrieval dist not built');
  const { config } = await resolveEmbeddingConfig();
  assert.equal(config.dimensions, 384);
  assert.equal(config.chunkSize, 1200);
  assert.ok(validateEmbeddingConfig(config) === config);
});

test('explicit overrides win over defaults', async (t) => {
  if (distMissing) return t.skip('cimigraph retrieval dist not built');
  const { config } = await resolveEmbeddingConfig({ dimensions: 512, modelId: 'test-model' });
  assert.equal(config.dimensions, 512);
  assert.equal(config.modelId, 'test-model');
  assert.equal(config.chunkSize, 1200, 'untouched defaults survive the merge');
});

test('invalid budgets, overlaps and dimensions are rejected at startup', () => {
  const bad = [
    { dimensions: 0 },
    { chunkSize: -1 },
    { maxInputChars: 1.5 },
    { overlap: 1200 },
    { overlap: -1 },
    { modelId: 42 },
  ];
  for (const patch of bad) {
    assert.throws(
      () => validateEmbeddingConfig({ overlap: 100, ...patch }),
      /invalid embedding config/,
    );
  }
});

test('every node yields at least one embedding input: empty body', async (t) => {
  if (distMissing) return t.skip('cimigraph retrieval dist not built');
  const { mod, config } = await resolveEmbeddingConfig();
  const node = {
    id: 'n1',
    name: 'Empty',
    label: 'Function',
    filePath: 'src/empty.ts',
    content: '',
    startLine: 3,
    endLine: 3,
  };
  const inputs = [];
  for await (const input of mod.iterateEmbeddingInputs(node, config)) inputs.push(input);
  assert.equal(inputs.length, 1, 'empty-body nodes still produce the header input');
  assert.ok(inputs[0].text.includes('Empty'));
});

test('single-line functions with a body produce exactly one input', async (t) => {
  if (distMissing) return t.skip('cimigraph retrieval dist not built');
  const { mod, config } = await resolveEmbeddingConfig();
  const node = {
    id: 'n2',
    name: 'oneLiner',
    label: 'Function',
    filePath: 'src/one.ts',
    content: 'function oneLiner() { return 1; }',
    startLine: 1,
    endLine: 1,
  };
  const inputs = [];
  for await (const input of mod.iterateEmbeddingInputs(node, config)) inputs.push(input);
  assert.equal(inputs.length, 1);
  assert.ok(inputs[0].text.includes('oneLiner'));
  // Chunk positions must land inside the node's own bounds.
  assert.ok(inputs[0].startLine >= 1 && (inputs[0].endLine ?? 1) <= 1);
});

test('node identity converts lineBase 0 graphs to 1-based lines', () => {
  const d = { id: 'x', label: 'Function', properties: { name: 'f', filePath: 'a.ts', startLine: 4, endLine: 9 } };
  assert.deepEqual(
    ['id', 'name', 'filePath', 'startLine', 'endLine'].map((k) => nodeIdentity(d, { lineBase: 1 })[k]),
    ['x', 'f', 'a.ts', 4, 9],
  );
  assert.deepEqual(
    ['startLine', 'endLine'].map((k) => nodeIdentity(d, { lineBase: 0 })[k]),
    [5, 10],
  );
  // Non-integer lines stay undefined instead of being coerced to 0.
  const weird = { id: 'y', label: 'File', properties: { name: 'z', filePath: 'z.ts', startLine: '4' } };
  assert.equal(nodeIdentity(weird, { lineBase: 1 }).startLine, undefined);
});

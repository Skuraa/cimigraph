import { describe, expect, it, vi } from 'vitest';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { SCOPE_RESOLVERS } from '../../src/core/ingestion/scope-resolution/pipeline/registry.js';

// Keep the real registration and dispatch paths, count their corrections
// before the parity validator can mask missing parse-time owners.
const stats = vi.hoisted(() => ({ methods: 0, fields: 0, nested: 0 }));
vi.mock(
  '../../src/core/ingestion/scope-resolution/pipeline/reconcile-ownership.js',
  async (original) => {
    const real =
      await original<
        typeof import('../../src/core/ingestion/scope-resolution/pipeline/reconcile-ownership.js')
      >();
    return {
      ...real,
      reconcileOwnership(...args: Parameters<typeof real.reconcileOwnership>) {
        const result = real.reconcileOwnership(...args);
        stats.methods += result.methodsRegistered;
        stats.fields += result.fieldsRegistered;
        stats.nested += result.nestedTypesRegistered;
        return result;
      },
    };
  },
);

const c = 'int price(){return 2;} int checkout(){return price();}';
const js = 'function price(){return 2;} function checkout(){return price();}';
const java = 'class Cart { int price(){return 2;} int checkout(){return price();} }';
const cases: Record<string, [string, string]> = {
  c: ['c', c],
  cpp: ['cpp', c],
  csharp: ['cs', java],
  java: ['java', java],
  javascript: ['js', js],
  typescript: ['ts', js],
  dart: ['dart', c],
  python: [
    'py',
    'class Cart:\n    def price(self):\n        return 2\n    def checkout(self):\n        return self.price()\n',
  ],
  go: ['go', 'package cart\nfunc price() int { return 2 }\nfunc checkout() int { return price() }'],
  rust: ['rs', 'fn price()->i32 {2} fn checkout()->i32 {price()}'],
  swift: ['swift', 'func price() -> Int { return 2 }\nfunc checkout() -> Int { return price() }'],
  kotlin: ['kt', 'fun price() = 2\nfun checkout() = price()'],
  ruby: ['rb', 'def price\n  2\nend\ndef checkout\n  price()\nend'],
  php: ['php', '<?php ' + js],
  r: ['R', 'price <- function() 2\ncheckout <- function() price()'],
  'objective-c': ['m', c],
  vue: ['vue', '<script setup lang="ts">\n' + js + '\n</script>\n<template><div/></template>'],
  zig: ['zig', 'fn price() i32 { return 2; }\nfn checkout() i32 { return price(); }'],
  cobol: [
    'cob',
    '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. CART.\n       PROCEDURE DIVISION.\n       CHECKOUT.\n           PERFORM PRICE.\n           STOP RUN.\n       PRICE.\n           DISPLAY "2".\n',
  ],
};
const limits: Record<string, Partial<typeof stats>> = JSON.parse(
  readFileSync(new URL('../../tools/contracts/semantic-debt.json', import.meta.url), 'utf8'),
).ownership;
const pool = createTempDirPool('cimigraph-resolvers-');
describe('per-language caller and ownership regression', () => {
  it('covers every registered provider', () =>
    expect(Object.keys(cases).sort()).toEqual([...SCOPE_RESOLVERS.keys()].sort()));
  for (const [language, [ext, source]] of Object.entries(cases)) {
    it(
      language,
      async () => {
        const repo = pool.dir();
        writeFileSync(join(repo, 'Cart.' + ext), source + '\n');
        stats.fields = stats.methods = stats.nested = 0;
        const { graph, scopeExtractionFailures } = await runPipelineFromRepo(repo, () => {}, {
          skipGraphPhases: true,
          workerPoolSize: 1,
        });
        const calls = [...graph.iterRelationships()]
          .filter((e) => e.type === 'CALLS')
          .map((e) => e.sourceId + ' -> ' + e.targetId)
          .sort();
        expect(scopeExtractionFailures).toEqual([]);
        expect(calls).toHaveLength(1);
        for (const metric of Object.keys(stats) as (keyof typeof stats)[]) {
          expect(stats[metric], language + ' ' + metric).toBeLessThanOrEqual(
            limits[language]?.[metric] ?? 0,
          );
        }
        expect(calls.some((x) => /checkout.* -> .*price/i.test(x))).toBe(true);
      },
      30000,
    );
  }
});

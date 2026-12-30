import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { probeModuleLoad } from '../helpers/module-load-probe.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entry = 'engine/native-query.js';
const forbidden = /(?:^dist\/(?:mcp|cli)\/|(?:^|[\\/])@modelcontextprotocol[\\/])/;
const queryPool = 'dist/core/lbug/pool-adapter.js';

it('native query starts in Node without loading an adapter or the MCP SDK (R10)', async () => {
  const probe = await probeModuleLoad({ entry, anchor: queryPool, minModules: 20 });
  expect(probe.matching(forbidden)).toEqual([]);
}, 90_000);

it('native query cannot reach adapters through literal lazy imports either (R10)', async () => {
  // Walk emitted JS so type-only imports cannot be mistaken for runtime edges.
  // Keep tree shaking off, so optional operations are part of the boundary.
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: [`dist/${entry}`],
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    treeShaking: false,
    metafile: true,
    write: false,
  });
  const inputs = Object.keys(metafile.inputs);
  expect(inputs).toContain(queryPool);
  const forbiddenEdges = Object.entries(metafile.inputs).flatMap(([from, input]) =>
    input.imports.filter(({ path }) => forbidden.test(path)).map(({ path }) => `${from} → ${path}`),
  );
  expect(forbiddenEdges).toEqual([]);
}, 90_000);

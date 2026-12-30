import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The service roles (API, parser, query, indexer) run on the engine build and
// must keep working without the optional adapters. They may import only the
// engine-owned areas of that build, never its command line or MCP layers.
const root = join(import.meta.dirname, '..', 'src');
const engineOwned = ['config', 'core', 'engine', 'storage'];
// The trusted offline import deliberately drives the command line.
const adapters = new Set(['index-repository.js']);

test('service modules import only engine-owned areas of the engine build', () => {
  const offenders = [];
  for (const file of readdirSync(root).filter(
    (name) => name.endsWith('.js') && !adapters.has(name),
  )) {
    for (const [match, area] of readFileSync(join(root, file), 'utf8').matchAll(
      /cimigraph\/dist\/([a-z-]+)\//g,
    ))
      if (!engineOwned.includes(area)) offenders.push(`${file}: ${match}`);
  }
  assert.deepEqual(offenders, []);
});

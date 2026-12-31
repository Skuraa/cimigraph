import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');

test('all deployment images and application entry points are distinct', () => {
  const manifest = read('deployment.yaml');
  assert.doesNotMatch(manifest, /ReadWriteMany|\/snapshots|CIMIGRAPH_(?:INDEX|SNAPSHOT)_ROOT/);
  assert.doesNotMatch(read('Dockerfile.query'), /cimigraph\/dist|git clone/);
  const images = [...manifest.matchAll(/^ +image: (\S+)/gm)].map(match => match[1].split(':')[0]);
  assert.deepEqual(images.sort(), [
    'cimigraph-api', 'cimigraph-indexer', 'cimigraph-migrate', 'cimigraph-parser',
    'cimigraph-query', 'cimigraph-web', 'neo4j', 'postgres', 'redis',
  ]);
  for (const service of ['web', 'api', 'parser', 'indexer', 'query', 'migrate']) {
    const file = read('Dockerfile.' + service);
    const command = JSON.parse(file.match(/^CMD (.+)$/m)[1]);
    if (service === 'web') assert.equal(command[1], 'docker-server.mjs');
    else {
      assert.ok(read('enterprise/' + command[1]));
      if (command[1] === 'src/server.js') assert.equal(command[2], service);
    }
  }
});

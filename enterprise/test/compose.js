import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const compose = fileURLToPath(
  new URL('../../deploy/docker-compose.services.yaml', import.meta.url),
);
const dockerEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
const skip =
  spawnSync('docker', ['compose', 'version'], { env: dockerEnv, stdio: 'ignore' }).status !== 0 &&
  'Docker Compose not installed';
// Rendering needs neither a Docker daemon nor credentials from the operator's environment.
const fixtures = {
  CIMIGRAPH_API_IMAGE: 'api:test',
  CIMIGRAPH_ENGINE_IMAGE: 'cli:test',
  DATABASE_URL: 'postgresql://cimigraph:example@postgres/cimigraph',
  POSTGRES_PASSWORD: 'example',
  CIMIGRAPH_NEO4J_PASSWORD: 'compose-fixture',
  CIMIGRAPH_TOKENS:
    '[{"token":"compose-fixture-caller-not-for-production","knowledgeBases":[],"write":false}]',
  CIMIGRAPH_INTERNAL_TOKEN: 'compose-fixture-internal-not-for-production',
};
const render = (env, profile = []) =>
  spawnSync(
    'docker',
    ['compose', '--env-file', '/dev/null', '-f', compose, ...profile, 'config', '--format', 'json'],
    { env: { ...dockerEnv, ...env }, encoding: 'utf8' },
  );

for (const image of ['CIMIGRAPH_API_IMAGE', 'CIMIGRAPH_ENGINE_IMAGE']) {
  test(`compose requires an explicit ${image} instead of a placeholder`, { skip }, () => {
    const { [image]: omitted, ...env } = fixtures;
    const output = render(env);
    assert.notEqual(output.status, 0, 'missing image must be rejected during rendering');
    assert.match(output.stderr, new RegExp(image));
  });
}

test(
  'compose gates startup on the database TCP listener and the completed migration',
  { skip },
  () => {
    const output = render(fixtures);
    assert.equal(output.status, 0, output.stderr);
    const { services } = JSON.parse(output.stdout);
    const { postgres, migrate } = services;
    assert.deepEqual(postgres.healthcheck.test, [
      'CMD',
      'pg_isready',
      '-h',
      '127.0.0.1',
      '-U',
      'cimigraph',
      '-d',
      'cimigraph',
    ]);
    assert.equal(migrate.depends_on.postgres.condition, 'service_healthy');
    assert.deepEqual(migrate.command, ['node', 'src/migrate.js']);
    for (const name of ['cimigraph-parser', 'cimigraph-query', 'cimigraph-indexer'])
      assert.equal(services[name].depends_on.migrate.condition, 'service_completed_successfully');
  },
);

test(
  'compose uses one public gateway and a read-only query snapshot with writable tmp',
  { skip },
  () => {
    for (const profile of [[], ['--profile', 'cache']]) {
      const cached = profile.length > 0;
      const output = render(
        cached ? { ...fixtures, CIMIGRAPH_REDIS_URL: 'redis://cache:6379' } : fixtures,
        profile,
      );
      assert.equal(output.status, 0, output.stderr);
      const { services } = JSON.parse(output.stdout);
      assert.deepEqual(
        Object.keys(services).filter((name) => services[name].ports),
        ['cimigraph-api'],
      );
      const api = services['cimigraph-api'];
      const query = services['cimigraph-query'];
      const worker = services['cimigraph-indexer'];
      assert.ok(!('DATABASE_URL' in api.environment));
      assert.equal(query.image, fixtures.CIMIGRAPH_ENGINE_IMAGE);
      assert.equal(worker.image, query.image);
      assert.equal(query.environment.CIMIGRAPH_REDIS_URL, cached ? 'redis://cache:6379' : '');
      assert.equal(worker.environment.CIMIGRAPH_INDEX_SOURCES, '[]');
      assert.equal(services['cimigraph-parser'].environment.CIMIGRAPH_INDEX_SOURCES, '[]');
      const root = query.environment.CIMIGRAPH_SNAPSHOT_ROOT;
      assert.equal(root, worker.environment.CIMIGRAPH_INDEX_ROOT);
      const readerMount = query.volumes.find((v) => v.target === root);
      const writerMount = worker.volumes.find((v) => v.target === root);
      assert.equal(readerMount.source, writerMount.source);
      assert.equal(readerMount.read_only, true);
      assert.notEqual(writerMount.read_only, true);
      assert.equal(query.read_only, true);
      assert.ok(query.tmpfs.some((entry) => entry.startsWith('/tmp:')));
    }
  },
);

test(
  'Compose waits for the private graph store and shares its config only internally',
  { skip },
  () => {
    const output = render(fixtures);
    assert.equal(output.status, 0, output.stderr);
    const { services } = JSON.parse(output.stdout);
    assert.equal(services.neo4j.ports, undefined);
    assert.ok(
      services.neo4j.volumes.some(
        ({ source, target }) => source === 'neo4jdata' && target === '/data',
      ),
    );
    assert.equal(services.migrate.depends_on.neo4j.condition, 'service_healthy');
    assert.equal(services['cimigraph-api'].environment.CIMIGRAPH_NEO4J_PASSWORD, undefined);
    for (const name of ['migrate', 'cimigraph-query', 'cimigraph-parser', 'cimigraph-indexer']) {
      assert.equal(services[name].environment.CIMIGRAPH_GRAPH_BACKEND, 'neo4j');
      assert.equal(services[name].environment.CIMIGRAPH_NEO4J_URL, 'bolt://neo4j:7687');
    }
  },
);

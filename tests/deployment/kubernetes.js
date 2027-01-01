import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, parseAllDocuments } from 'yaml';
import { Deployment } from 'kubernetes-models/apps/v1';
import { Job } from 'kubernetes-models/batch/v1';
import { Service, PersistentVolumeClaim } from 'kubernetes-models/v1';

const read = (file) => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const manifest = read('deployment.yaml');
const resources = parseAllDocuments(manifest).map((doc) => {
  assert.deepEqual(doc.errors, []);
  return doc.toJS();
});
const workloads = resources.filter((r) => r.kind === 'Deployment');
const services = resources.filter((r) => r.kind === 'Service');
const podFor = (name) => workloads.find((w) => w.metadata.name === name).spec.template.spec;
const envFor = (container, name) => container.env.find((entry) => entry.name === name)?.value;

test('complete deployment has independent images, services and storage', () => {
  const models = { Deployment, Service, PersistentVolumeClaim };
  for (const resource of resources) new models[resource.kind](resource).validate();
  assert.deepEqual(workloads.map((w) => w.metadata.name).sort(), [
    'cimigraph-api',
    'cimigraph-graph-indexer',
    'cimigraph-search-index-gc',
    'cimigraph-search-indexer',
    'cimigraph-web',
    'elasticsearch',
    'neo4j',
    'postgres',
    'redis',
  ]);
  const images = new Set();
  for (const workload of workloads) {
    const pod = workload.spec.template.spec;
    assert.equal(workload.spec.selector.matchLabels.app, workload.metadata.name);
    assert.equal(workload.spec.template.metadata.labels.app, workload.metadata.name);
    if (workload.metadata.name.startsWith('cimigraph-')) {
      assert.ok(!pod.volumes?.some((volume) => volume.persistentVolumeClaim));
      if (workload.metadata.name === 'cimigraph-graph-indexer')
        assert.ok(pod.volumes.some((volume) => volume.name === 'tmp' && volume.emptyDir));
    }
    for (const container of [...(pod.initContainers ?? []), ...pod.containers]) {
      images.add(container.image);
      assert.ok(!container.env?.some((e) => e.name === 'CIMIGRAPH_ROLE'));
    }
    for (const volume of pod.volumes ?? [])
      if (volume.persistentVolumeClaim)
        assert.ok(
          resources.some(
            (r) =>
              r.kind === 'PersistentVolumeClaim' &&
              r.metadata.name === volume.persistentVolumeClaim.claimName,
          ),
        );
  }
  for (const name of ['api', 'indexer', 'web', 'db-migrate']) {
    assert.ok([...images].some((image) => image.startsWith('cimigraph-' + name + ':')));
    const dockerfile = read('services/' + name + '/Dockerfile');
    assert.doesNotMatch(dockerfile, /^COPY .*\.\.\//m);
  }
  const claims = resources.filter((r) => r.kind === 'PersistentVolumeClaim');
  assert.deepEqual(claims.map((r) => r.metadata.name).sort(), [
    'elasticsearch',
    'neo4j',
    'postgres',
  ]);
  assert.equal(images.size, 8);
  for (const service of services) {
    assert.equal(service.spec.selector.app, service.metadata.name);
    assert.ok(workloads.some((w) => w.metadata.name === service.metadata.name));
  }
});

test('web routes to the API service and the API initializes the database', () => {
  const service = services.find((s) => s.metadata.name === 'cimigraph-api');
  const web = podFor('cimigraph-web').containers[0];
  assert.equal(
    envFor(web, 'CIMIGRAPH_UPSTREAM_URL'),
    'http://cimigraph-api:' + service.spec.ports[0].port,
  );
  const pod = podFor('cimigraph-api');
  const [api] = pod.containers;
  assert.equal(api.name, 'api');
  assert.match(api.image, /^cimigraph-api:/);
  assert.equal(
    pod.topologySpreadConstraints[0].labelSelector.matchLabels.app,
    service.metadata.name,
  );
  assert.equal(pod.initContainers[0].name, 'db-migrate');
  assert.match(pod.initContainers[0].image, /^cimigraph-db-migrate:/);
});

test('index workloads share an image and use their matching npm and Node entry points', () => {
  const { scripts } = JSON.parse(read('services/indexer/enterprise/package.json'));
  assert.equal(scripts.start, scripts['graph-indexer']);
  assert.match(read('services/indexer/Dockerfile'), /CMD \["node", "src\/graph-indexer\.js"\]/);
  const graph = podFor('cimigraph-graph-indexer').containers[0];
  assert.match(graph.image, /^cimigraph-indexer:/);
  assert.ok(!graph.env.some(({ name }) => /^CIMIGRAPH_(SEARCH|EMBEDDING)_/.test(name)));
  const api = podFor('cimigraph-api').containers[0];

  // The example Job stays commented out so applying the manifest never initializes ES.
  const example = manifest.match(/^# apiVersion: batch\/v1[\s\S]*$/m);
  assert.ok(example);
  const job = parse(example[0].replace(/^# ?/gm, ''));
  new Job(job).validate();
  assert.equal(job.metadata.name, 'cimigraph-search-index-admin-init');
  for (const role of ['graph-indexer', 'search-indexer', 'search-index-gc', 'search-index-admin']) {
    const pod =
      role === 'search-index-admin' ? job.spec.template.spec : podFor('cimigraph-' + role);
    const [container] = pod.containers;
    assert.equal(container.name, role);
    assert.equal(container.image, graph.image);
    const entry = 'src/' + role + '.js';
    assert.deepEqual(container.command, ['node', entry]);
    assert.equal(scripts[role], 'node ' + entry);
    assert.ok(read('services/indexer/enterprise/' + entry));
    if (role !== 'graph-indexer') {
      for (const key of ['CIMIGRAPH_SEARCH_ES_URL', 'CIMIGRAPH_SEARCH_ES_INDEX']) {
        assert.ok(envFor(api, key));
        assert.equal(envFor(container, key), envFor(api, key));
      }
    }
  }
});

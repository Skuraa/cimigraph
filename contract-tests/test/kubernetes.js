import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
import { Deployment } from 'kubernetes-models/apps/v1';
import { Service } from 'kubernetes-models/v1';
import { PersistentVolumeClaim } from 'kubernetes-models/v1';

test('complete deployment has independent images, services and storage', () => {
  const models = { Deployment, Service, PersistentVolumeClaim };
  const resources = parseAllDocuments(readFileSync(new URL('../../deployment.yaml', import.meta.url), 'utf8')).map(doc => {
    assert.deepEqual(doc.errors, []);
    const resource = doc.toJS();
    new models[resource.kind](resource).validate();
    return resource;
  });
  const workloads = resources.filter(r => r.kind === 'Deployment');
  const images = new Set();
  for (const workload of workloads) {
    const pod = workload.spec.template.spec;
    if (['cimigraph-indexer', 'cimigraph-backend'].includes(workload.metadata.name)) {
      assert.ok(!pod.volumes?.some(volume => volume.persistentVolumeClaim));
      if (workload.metadata.name === 'cimigraph-indexer')
        assert.ok(pod.volumes.some(volume => volume.name === 'tmp' && volume.emptyDir));
    }
    for (const container of [...(pod.initContainers ?? []), ...pod.containers]) {
      images.add(container.image);
      assert.ok(!container.env?.some(e => e.name === 'CIMIGRAPH_ROLE'));
    }
    for (const volume of pod.volumes ?? [])
      if (volume.persistentVolumeClaim)
        assert.ok(resources.some(r => r.kind === 'PersistentVolumeClaim' && r.metadata.name === volume.persistentVolumeClaim.claimName));
  }
  for (const name of ['backend','indexer','web','migrate']) {
    assert.ok([...images].some(image => image.startsWith('cimigraph-' + name + ':')));
    const dockerfile = readFileSync(new URL('../../services/' + name + '/Dockerfile', import.meta.url), 'utf8');
    assert.doesNotMatch(dockerfile, /^COPY .*\.\.\//m);
  }
  const claims = resources.filter(r => r.kind === 'PersistentVolumeClaim');
  assert.deepEqual(claims.map(r => r.metadata.name).sort(), ['neo4j', 'postgres']);
  assert.equal(workloads.length, 6);
  assert.equal(images.size, 7);
  for (const service of resources.filter(r => r.kind === 'Service'))
    assert.ok(workloads.some(w => w.spec.template.metadata.labels.app === service.spec.selector.app));
});

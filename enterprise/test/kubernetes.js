import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse, parseAllDocuments } from 'yaml';
import { Deployment } from 'kubernetes-models/apps/v1';
import { Service } from 'kubernetes-models/v1';
import { PodDisruptionBudget } from 'kubernetes-models/policy/v1';
import { Job } from 'kubernetes-models/batch/v1';

test('render Kustomize and validate resource schemas and selectors', () => {
  const resources = parseAllDocuments(
    execFileSync('kubectl', ['kustomize', '../deploy/k8s'], { encoding: 'utf8' }),
  ).map((doc) => doc.toJS());
  const job = parse(readFileSync('../deploy/index-job.yaml', 'utf8'));
  const models = { Deployment, Service, PodDisruptionBudget, Job };
  for (const data of [...resources, job]) new models[data.kind](data).validate();
  const deploy = resources.find((x) => x.kind === 'Deployment').spec;
  const service = resources.find((x) => x.kind === 'Service').spec;
  const budget = resources.find((x) => x.kind === 'PodDisruptionBudget').spec;
  assert.ok(deploy.replicas > budget.minAvailable && budget.minAvailable >= 1);
  assert.deepEqual(service.selector, deploy.template.metadata.labels);
  assert.deepEqual(budget.selector, deploy.selector);
  const pod = deploy.template.spec;
  const api = pod.containers[0];
  assert.equal(pod.initContainers[0].image, api.image);
  assert.equal(api.ports[0].name, service.ports[0].targetPort);
  assert.equal(api.readinessProbe.httpGet.path, '/readyz');
  assert.equal(api.livenessProbe.httpGet.path, '/livez');
  assert.ok(!pod.volumes);
  assert.equal(job.spec.template.spec.volumes[0].persistentVolumeClaim.readOnly, true);
});

test('native API mounts the same snapshots as the writer Job, read-only', () => {
  const resources = parseAllDocuments(
    execFileSync('kubectl', ['kustomize', '../deploy/k8s-native'], { encoding: 'utf8' }),
  ).map((doc) => doc.toJS());
  const deploy = resources.find((x) => x.kind === 'Deployment');
  new Deployment(deploy).validate();
  const job = parse(
    execFileSync(
      'kubectl',
      [
        'patch',
        '--local',
        '-f',
        '../deploy/index-job.yaml',
        '--type=strategic',
        '--patch-file',
        '../deploy/index-job-native.patch.yaml',
        '-o',
        'yaml',
      ],
      { encoding: 'utf8' },
    ),
  );
  new Job(job).validate();
  for (const obj of [deploy, job]) {
    const spec = obj.spec.template.spec;
    const container = spec.containers[0];
    const root = container.env.find((x) => x.name === 'CIMIGRAPH_SNAPSHOT_ROOT').value;
    const mount = container.volumeMounts.find((x) => x.mountPath === root);
    assert.equal(root, '/snapshots');
    assert.equal(!!mount.readOnly, obj === deploy);
    assert.equal(
      spec.volumes.find((x) => x.name === mount.name).persistentVolumeClaim.claimName,
      'cimigraph-snapshots',
    );
    assert.match(container.image, /cimigraph\/cli:/);
    assert.ok(container.env.some((x) => x.name === 'DATABASE_URL'));
  }
});

test('bounded indexer pool shares source policy with the API and has no Kubernetes credentials', () => {
  const data = parse(readFileSync('../deploy/index-workers.yaml', 'utf8'));
  new Deployment(data).validate();
  assert.equal(data.spec.replicas, 2);
  assert.equal(data.spec.strategy.rollingUpdate.maxSurge, 0);
  const pod = data.spec.template.spec;
  const worker = pod.containers[0];
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(worker.resources.limits.memory, '4Gi');
  assert.equal(worker.resources.limits.cpu, '2');
  assert.equal(worker.command[1], '/app/enterprise/src/index-worker.js');
  const api = parse(readFileSync('../deploy/k8s/api.yaml', 'utf8')).spec.template.spec.containers[0];
  const source = (c) => c.env.find((x) => x.name === 'CIMIGRAPH_INDEX_SOURCES').valueFrom.secretKeyRef.name;
  assert.equal(source(api), source(worker));
  assert.equal(
    pod.volumes.find((v) => v.name === 'snapshots').persistentVolumeClaim.claimName,
    'cimigraph-snapshots',
  );
});

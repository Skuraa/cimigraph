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
  const resources = parseAllDocuments(execFileSync('kubectl', ['kustomize', '../deploy/k8s'], { encoding: 'utf8' }))
    .map(doc => doc.toJS());
  const job = parse(readFileSync('../deploy/index-job.yaml', 'utf8'));
  const models = { Deployment, Service, PodDisruptionBudget, Job };
  for (const data of [...resources, job]) new models[data.kind](data).validate();
  const deploy = resources.find(x => x.kind === 'Deployment').spec;
  const service = resources.find(x => x.kind === 'Service').spec;
  const budget = resources.find(x => x.kind === 'PodDisruptionBudget').spec;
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

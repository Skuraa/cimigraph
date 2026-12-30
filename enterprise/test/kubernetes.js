import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parseAllDocuments } from 'yaml';
import { Deployment } from 'kubernetes-models/apps/v1';
import { Service } from 'kubernetes-models/v1';
import { PodDisruptionBudget } from 'kubernetes-models/policy/v1';

const render = (dir) =>
  parseAllDocuments(execFileSync('kubectl', ['kustomize', dir], { encoding: 'utf8' })).map((doc) =>
    doc.toJS(),
  );

test('legacy single-process base: explicit compatibility role and consistent selectors', () => {
  const resources = render('../deploy/compat/k8s');
  const models = { Deployment, Service, PodDisruptionBudget };
  for (const data of resources) new models[data.kind](data).validate();
  const deploy = resources.find((x) => x.kind === 'Deployment').spec;
  const service = resources.find((x) => x.kind === 'Service').spec;
  const budget = resources.find((x) => x.kind === 'PodDisruptionBudget').spec;
  assert.ok(deploy.replicas > budget.minAvailable && budget.minAvailable >= 1);
  assert.deepEqual(service.selector, deploy.template.metadata.labels);
  assert.deepEqual(budget.selector, deploy.selector);
  const api = deploy.template.spec.containers[0];
  assert.equal(api.env.find((e) => e.name === 'CIMIGRAPH_ROLE')?.value, 'all');
  assert.equal(api.readinessProbe.httpGet.path, '/readyz');
  assert.equal(api.livenessProbe.httpGet.path, '/livez');
});

test('role split: public API, internal query and parser with disjoint credentials (K02/K04)', () => {
  const resources = render('../deploy/k8s-roles');
  const deployments = resources.filter((x) => x.kind === 'Deployment');
  assert.equal(deployments.length, 4);
  const byRole = Object.fromEntries(
    deployments.flatMap((d) => {
      new Deployment(d).validate();
      const container = d.spec.template.spec.containers[0];
      const role = container.env.find((e) => e.name === 'CIMIGRAPH_ROLE')?.value;
      return role ? [[role, { deploy: d, container }]] : [];
    }),
  );
  assert.deepEqual(Object.keys(byRole).sort(), ['api', 'parser', 'query']);
  // Services select their own pods and stay cluster-internal.
  const services = resources.filter((x) => x.kind === 'Service');
  assert.deepEqual(services.map((s) => s.metadata.name).sort(), [
    'cimigraph-api',
    'cimigraph-parser',
    'cimigraph-query',
  ]);
  for (const service of services) {
    new Service(service).validate();
    const owner = byRole[service.metadata.name.split('-')[1]];
    assert.equal(service.spec.type, 'ClusterIP');
    assert.deepEqual(service.spec.selector, owner.deploy.spec.selector.matchLabels);
    assert.equal(service.spec.ports[0].targetPort, owner.container.ports[0].name);
  }
  for (const { deploy, container } of Object.values(byRole)) {
    assert.ok(deploy.spec.replicas >= 1);
    assert.equal(deploy.spec.template.spec.automountServiceAccountToken, false);
    assert.equal(container.readinessProbe.httpGet.path, '/readyz');
    assert.equal(container.livenessProbe.httpGet.path, '/livez');
  }
  const envNames = (c) => new Set(c.env.map((e) => e.name));
  // The gateway process has no database, Git or source-policy access at all.
  for (const forbidden of ['DATABASE_URL', 'CIMIGRAPH_INDEX_SOURCES', 'GIT_ASKPASS'])
    assert.ok(!envNames(byRole.api.container).has(forbidden), forbidden);
  for (const role of ['parser', 'query']) {
    const name = `cimigraph-${role}`;
    const port = services.find((s) => s.metadata.name === name).spec.ports[0].port;
    assert.equal(
      byRole.api.container.env.find((e) => e.name === `CIMIGRAPH_${role.toUpperCase()}_URL`).value,
      `http://${name}:${port}`,
    );
  }
  // Internal authentication is a shared secret between the gateway and roles.
  const internal = (c) =>
    c.env.find((e) => e.name === 'CIMIGRAPH_INTERNAL_TOKEN')?.valueFrom?.secretKeyRef;
  assert.equal(internal(byRole.api.container)?.name, 'cimigraph-internal');
  assert.deepEqual(internal(byRole.api.container), internal(byRole.parser.container));
  assert.deepEqual(internal(byRole.api.container), internal(byRole.query.container));
  // K04: only the parser side ever sees approved sources; the query service
  // carries no Git credentials at all.
  assert.ok(envNames(byRole.query.container).has('CIMIGRAPH_REDIS_URL'));
  assert.ok(!envNames(byRole.query.container).has('CIMIGRAPH_INDEX_SOURCES'));
  assert.ok(!envNames(byRole.query.container).has('GIT_ASKPASS'));
  assert.ok(envNames(byRole.parser.container).has('CIMIGRAPH_INDEX_SOURCES'));
  // One schema owner per rollout: exactly one migrate initContainer in total.
  assert.equal(deployments.filter((d) => d.spec.template.spec.initContainers?.length).length, 1);
});

test('the role split renders an execution pool without a separate apply', () => {
  const resources = render('../deploy/k8s-roles');
  const pools = resources.filter(
    (r) =>
      r.kind === 'Deployment' &&
      r.spec.template.spec.containers.some((c) =>
        c.command?.includes('/app/enterprise/src/index-worker.js'),
      ),
  );
  assert.equal(pools.length, 1, 'one indexer pool must ship in the same render');
  assert.equal(pools[0].spec.replicas, 2);
  assert.ok(
    !resources.some((r) => r.kind === 'Service' && r.metadata.name === pools[0].metadata.name),
  );
});

test('the role split provides native queries with a read-only snapshot and writable tmp', () => {
  const resources = render('../deploy/k8s-roles');
  const workloads = resources.filter((r) => r.kind === 'Deployment');
  const query = workloads.find((r) => r.metadata.name === 'cimigraph-query').spec.template.spec;
  const container = query.containers[0];
  assert.match(container.image, /cimigraph\/cli:/);
  assert.ok(container.command.includes('/app/enterprise/src/server.js'));
  assert.equal(container.env.find((e) => e.name === 'PORT')?.value, '8080');
  assert.equal(container.env.find((e) => e.name === 'HOST')?.value, '0.0.0.0');
  const root = container.env.find((e) => e.name === 'CIMIGRAPH_SNAPSHOT_ROOT')?.value;
  assert.equal(root, '/snapshots');
  const snapshots = container.volumeMounts.find((v) => v.mountPath === root);
  assert.equal(snapshots.readOnly, true);
  assert.deepEqual(query.volumes.find((v) => v.name === snapshots.name).persistentVolumeClaim, {
    claimName: 'cimigraph-snapshots',
    readOnly: true,
  });
  const tmp = container.volumeMounts.find((v) => v.mountPath === '/tmp');
  assert.notEqual(tmp.readOnly, true);
  assert.ok(query.volumes.find((v) => v.name === tmp.name).emptyDir);
  const worker = workloads.find((r) => r.metadata.name === 'cimigraph-indexer').spec.template.spec;
  const writer = worker.containers[0];
  assert.equal(writer.image, container.image);
  assert.equal(writer.env.find((e) => e.name === 'CIMIGRAPH_INDEX_ROOT').value, root);
  const writerMount = writer.volumeMounts.find((v) => v.mountPath === root);
  assert.notEqual(writerMount.readOnly, true);
  assert.deepEqual(worker.volumes.find((v) => v.name === writerMount.name).persistentVolumeClaim, {
    claimName: 'cimigraph-snapshots',
  });
  for (const role of ['api', 'parser']) {
    const pod = workloads.find((r) => r.metadata.name === `cimigraph-${role}`).spec.template.spec;
    assert.ok(!pod.volumes?.some((v) => v.persistentVolumeClaim));
  }
});

test('legacy native overlay keeps its compatibility role', () => {
  const resources = render('../deploy/compat/k8s-native');
  const deploy = resources.find((x) => x.kind === 'Deployment');
  new Deployment(deploy).validate();
  const container = deploy.spec.template.spec.containers[0];
  assert.equal(container.env.find((e) => e.name === 'CIMIGRAPH_ROLE')?.value, 'all');
  const root = container.env.find((x) => x.name === 'CIMIGRAPH_SNAPSHOT_ROOT').value;
  const mount = container.volumeMounts.find((x) => x.mountPath === root);
  assert.equal(root, '/snapshots');
  assert.equal(mount.readOnly, true);
  assert.match(container.image, /cimigraph\/cli:/);
  assert.equal(
    deploy.spec.template.spec.volumes.find((x) => x.name === mount.name).persistentVolumeClaim
      .claimName,
    'cimigraph-snapshots',
  );
});

test('bounded indexer pool shares source policy with the parser and has no Kubernetes credentials', () => {
  const resources = render('../deploy/k8s-roles');
  const deploy = (name) =>
    resources.find((r) => r.kind === 'Deployment' && r.metadata.name === name);
  const data = deploy('cimigraph-indexer');
  new Deployment(data).validate();
  assert.equal(data.spec.replicas, 2);
  assert.deepEqual(data.spec.strategy, { type: 'Recreate' });
  const pod = data.spec.template.spec;
  const worker = pod.containers[0];
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(worker.resources.limits.memory, '4Gi');
  assert.equal(worker.resources.limits.cpu, '2');
  assert.equal(worker.command[1], '/app/enterprise/src/index-worker.js');
  const parser = deploy('cimigraph-parser').spec.template.spec.containers[0];
  const source = (c) =>
    c.env.find((x) => x.name === 'CIMIGRAPH_INDEX_SOURCES').valueFrom.secretKeyRef.name;
  assert.equal(source(parser), source(worker));
  assert.equal(
    pod.volumes.find((v) => v.name === 'snapshots').persistentVolumeClaim.claimName,
    'cimigraph-snapshots',
  );
});

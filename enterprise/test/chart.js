// K01: the Helm chart must render the same three-service topology the
// kustomize and Compose files describe. Requires the helm binary; skips with
// an explicit message when it is absent (the checklist delivery record lists
// whether this ran).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parseAllDocuments } from 'yaml';
import { Deployment } from 'kubernetes-models/apps/v1';
import { Service } from 'kubernetes-models/v1';
import { Job } from 'kubernetes-models/batch/v1';

const hasHelm = () => {
  try {
    execFileSync('helm', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

test(
  'helm chart renders the unified service topology (K01)',
  { skip: !hasHelm() && 'helm not installed' },
  () => {
    const rendered = execFileSync(
      'helm',
      ['template', 'cimigraph', '../deploy/chart', '--set', 'snapshotStorage.nativeQuery=true'],
      { encoding: 'utf8' },
    );
    const resources = parseAllDocuments(rendered).map((doc) => doc.toJS());
    const deployments = resources.filter((x) => x.kind === 'Deployment');
    const byRole = Object.fromEntries(
      deployments.map((d) => {
        new Deployment(d).validate();
        const container = d.spec.template.spec.containers[0];
        return [
          container.env.find((e) => e.name === 'CIMIGRAPH_ROLE')?.value ?? 'indexer',
          { d, container },
        ];
      }),
    );
    assert.deepEqual(Object.keys(byRole).sort(), ['api', 'indexer', 'parser', 'query']);
    const envNames = (c) => new Set(c.env.map((e) => e.name));
    // The gateway holds no database access at all.
    for (const forbidden of ['DATABASE_URL', 'CIMIGRAPH_INDEX_SOURCES', 'GIT_ASKPASS'])
      assert.ok(!envNames(byRole.api.container).has(forbidden), forbidden);
    // Parser and query authenticate the gateway with the shared internal token.
    const secretName = (c, key) => c.env.find((e) => e.name === key)?.valueFrom?.secretKeyRef?.name;
    for (const role of ['parser', 'query'])
      assert.equal(
        secretName(byRole[role].container, 'CIMIGRAPH_INTERNAL_TOKEN'),
        'cimigraph-internal',
      );
    // Only the parser (and indexer) ever see the approved source list.
    assert.ok(!envNames(byRole.query.container).has('CIMIGRAPH_INDEX_SOURCES'));
    assert.equal(
      byRole.indexer.container.env.find((e) => e.name === 'CIMIGRAPH_INDEX_ROOT').value,
      '/snapshots',
    );
    assert.equal(byRole.indexer.d.spec.strategy.rollingUpdate.maxSurge, 0);
    assert.equal(byRole.query.container.image, byRole.indexer.container.image);
    // Read-only native snapshot mount on the query service when enabled.
    const root = byRole.query.container.env.find((e) => e.name === 'CIMIGRAPH_SNAPSHOT_ROOT').value;
    assert.equal(
      byRole.query.container.volumeMounts.find((m) => m.mountPath === root).readOnly,
      true,
    );
    // Every service stays cluster-internal; the API is the entry point.
    const services = resources.filter((x) => x.kind === 'Service');
    for (const service of services) {
      new Service(service).validate();
      assert.equal(service.spec.type, 'ClusterIP');
    }
    assert.ok(services.some((s) => s.metadata.name === 'cimigraph-api'));
    // Exactly one migration owner: the hooked Job, never a role pod.
    const jobs = resources.filter((x) => x.kind === 'Job');
    assert.equal(jobs.length, 1);
    new Job(jobs[0]).validate();
    assert.match(jobs[0].metadata.annotations['helm.sh/hook'], /pre-install/);
    assert.match(jobs[0].metadata.annotations['helm.sh/hook'], /pre-upgrade/);
    assert.equal(jobs[0].spec.template.spec.containers[0].command[1], 'src/migrate.js');
    for (const { d } of Object.values(byRole))
      assert.equal(d.spec.template.spec.automountServiceAccountToken, false);
  },
);

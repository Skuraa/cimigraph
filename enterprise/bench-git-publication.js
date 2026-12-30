// Run against ready split-role benchmark stacks with the same local Git mirror.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { indexingClient } from './integration/knowledge-base.js';

const [mirror, first, second, ...origins] = process.argv.slice(2);
assert.ok(mirror && first && second && origins.length === 2);
const contexts = origins.map((baseUrl) => {
  const args = {
    baseUrl,
    token: process.env.BENCH_API_TOKEN,
    knowledgeBaseId: process.env.BENCH_KB || 'fixture',
    graphId: process.env.BENCH_GRAPH || 'repo',
  };
  return { ...args, client: indexingClient(args) };
});
const gitUrl = process.env.BENCH_GIT_URL || 'https://example.org/fixture.git';
const setCommit = (sha) =>
  execFileSync('git', ['-C', mirror, 'update-ref', 'refs/heads/main', sha]);
let revisions = new Map();
let expectedStats;
for (const [strategy, sha] of [
  ['full', first],
  ['incremental', second],
  ['skipped', second],
]) {
  setCommit(sha);
  expectedStats = undefined;
  for (const { client, baseUrl, token, knowledgeBaseId, graphId } of contexts) {
    const start = performance.now();
    const submitted = await client.submit('bench-' + graphId + '-' + strategy, gitUrl, 'main');
    const phases = {};
    let status;
    do {
      status = await client.status(submitted.jobId);
      phases[status.stage] ??= Number((performance.now() - start).toFixed(3));
      if (['succeeded', 'skipped', 'failed', 'cancelled'].includes(status.status)) break;
      if (performance.now() - start > 600000) throw new Error('Index job timed out');
      await sleep(80);
    } while (true);
    console.log(
      JSON.stringify({
        baseUrl,
        strategy,
        sha,
        wallMs: performance.now() - start,
        jobMs: Date.parse(status.finishedAt) - Date.parse(status.startedAt),
        phases,
        status,
      }),
    );
    assert.equal(status.status, strategy === 'skipped' ? 'skipped' : 'succeeded');
    assert.equal(status.strategy, strategy === 'skipped' ? 'unchanged' : strategy);
    assert.equal(status.commit, sha);
    if (strategy === 'skipped') assert.equal(status.revision, revisions.get(baseUrl));
    else revisions.set(baseUrl, status.revision);
    const url = `${baseUrl}/api/v1/knowledge-bases/${knowledgeBaseId}/graphs/${graphId}`;
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    const metadata = await response.json();
    expectedStats ??= metadata.stats;
    assert.deepEqual(metadata.stats, expectedStats);
    const page = await fetch(url + '/pages/0?revision=' + metadata.revision, { headers });
    assert.equal(page.status, 200);
    assert.ok((await page.json()).length > 0);
    if (process.env.BENCH_SOURCE_FILE) {
      const native = await fetch(url + '/tools/read_file', {
        method: 'POST',
        headers,
        body: JSON.stringify({ path: process.env.BENCH_SOURCE_FILE, revision: metadata.revision }),
      });
      const body = await native.json();
      assert.equal(native.status, 200, JSON.stringify(body));
      assert.ok(body.result.content.length > 0);
    }
    console.log(
      JSON.stringify({ baseUrl, strategy, stats: metadata.stats, pages: metadata.pages }),
    );
  }
}

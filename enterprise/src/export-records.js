import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';

export async function* exportRecords(dbPath) {
  const { withLbugDb, closeLbug } = await import('../../cimigraph/dist/core/lbug/lbug-adapter.js');
  const { streamGraphNdjson } = await import('../../cimigraph/dist/server/api.js');
  const pipe = new PassThrough();
  const lines = createInterface({ input: pipe, crlfDelay: Infinity });
  const abort = new AbortController();
  // Use the same graph projection as the local Web UI, excluding source bodies.
  // Handle errors here so a partial stream can never be committed as successful.
  let failure;
  const producer = withLbugDb(dbPath, () => streamGraphNdjson(pipe, false, abort.signal), {
    readOnly: true,
    skipFts: true,
  })
    .catch((error) => {
      failure = error;
    })
    .finally(() => pipe.end());
  try {
    for await (const line of lines) yield JSON.parse(line);
    await producer;
    if (failure) throw failure;
  } finally {
    abort.abort();
    lines.close();
    pipe.destroy();
    await producer;
    await closeLbug();
  }
}

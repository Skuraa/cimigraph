// Stream the engine-owned graph projection out of a snapshot LadybugDB. The
// projection itself lives in the engine (cimigraph/src/engine/graph-export.ts);
// this adapter adds only the publisher's streaming discipline: capture
// producer errors so a partial stream can never be committed as successful,
// release the engine session when the consumer abandons the iteration.
export async function* exportRecords(dbPath) {
  const { withLbugDb, closeLbug } = await import('../../cimigraph/dist/core/lbug/lbug-adapter.js');
  const { streamGraphRecords } = await import('../../cimigraph/dist/engine/graph-export.js');
  // Same projection as the local Web UI: no source bodies, no full-text side
  // channel, opened read-only.
  const queue = [];
  let done = false;
  let closed = false;
  let failure;
  let wake;
  let admit;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const producer = withLbugDb(
    dbPath,
    async () => {
      for await (const record of streamGraphRecords(false)) {
        if (closed) break;
        queue.push(record);
        notify();
        await new Promise((resolve) => {
          admit = resolve;
        });
      }
    },
    { readOnly: true, skipFts: true },
  ).then(
    () => {
      done = true;
      notify();
    },
    (error) => {
      failure = error;
      done = true;
      notify();
    },
  );
  try {
    for (;;) {
      if (queue.length) {
        const record = queue.shift();
        admit?.();
        admit = undefined;
        yield record;
      } else if (done) {
        if (failure) throw failure;
        return;
      } else {
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    }
  } finally {
    closed = true;
    admit?.();
    // Let the producer observe the abandoned consumer before closing.
    await producer.catch(() => {});
    await closeLbug();
  }
}

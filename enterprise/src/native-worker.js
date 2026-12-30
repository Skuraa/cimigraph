// Short-lived IPC worker: one read-only native query per process. All policy
// and validation live in the engine (cimigraph/src/engine/native-query.ts);
// this file only bridges the service's fork protocol onto that interface, so
// the service holds no MCP or engine internals.
// Stop orphaned workers as soon as their event loop observes the IPC closure.
process.once('disconnect', () => process.exit(1));

process.once('message', async (input) => {
  let reply;
  try {
    const { runNativeQuery } = await import('../../cimigraph/dist/engine/native-query.js');
    const outcome = await runNativeQuery(input);
    reply = outcome.ok
      ? { ok: true, result: outcome.result }
      : { status: outcome.status, message: outcome.message };
  } catch {
    reply = { status: 503, message: 'Snapshot query failed' };
  }
  process.send(reply, () => process.exit(0));
});

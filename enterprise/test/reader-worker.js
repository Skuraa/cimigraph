// Test double for the engine's native worker. With `releaseFile` it keeps
// reading the snapshot until that file exists, so a test can inspect an
// in-flight read; without it the worker fails the way an unavailable engine does.
process.once('message', async ({ args }) => {
  if (args.releaseFile) {
    const { existsSync } = await import('node:fs');
    while (!existsSync(args.releaseFile)) await new Promise((resolve) => setTimeout(resolve, 10));
    process.send({ ok: true, result: { held: true } }, () => process.exit(0));
  } else
    process.send({ status: 503, message: 'Analysis worker unavailable' }, () => process.exit(0));
});

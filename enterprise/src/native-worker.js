import { execFileSync } from 'node:child_process';

process.once('disconnect', () => process.exit(1));

async function readSource({ op, args, commit }) {
  if (op !== 'read_file') return { status: 404, message: 'Unknown read operation' };
  const path = args.path;
  const valid =
    typeof path === 'string' &&
    path.length <= 4096 &&
    !path.includes('\0') &&
    !path.split(/[\\/]/).some((part) => !part || part === '..' || part === '.') &&
    Object.entries(args).every(([key, value]) => {
      if (key === 'path') return true;
      if (!['startLine', 'endLine', 'maxLines'].includes(key)) return false;
      if (!Number.isInteger(value) || value < 0 || value > 1000000) return false;
      return key !== 'maxLines' || (value >= 1 && value <= 500);
    });
  if (!valid) return { status: 400, message: 'Invalid tool arguments' };
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== commit) return { status: 409, message: 'Snapshot mismatch' };
  try {
    execFileSync('git', ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', path], {
      stdio: 'ignore',
    });
  } catch {
    return { status: 404, message: 'File not in snapshot' };
  }
  const { readCheckoutFile } = await import('../../cimigraph/dist/engine/read-checkout-file.js');
  const result = await readCheckoutFile(process.cwd(), path, args);
  if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024)
    return { status: 413, message: 'Narrow the query' };
  return { ok: true, result };
}

process.once('message', async (input) => {
  let reply;
  try {
    reply = await readSource(input);
  } catch {
    reply = { status: 503, message: 'Snapshot query failed' };
  }
  process.send(reply, () => process.exit(0));
});

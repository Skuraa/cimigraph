import { execFileSync } from 'node:child_process';
// A short-lived, one-checkout registry keeps process-wide engine pools separate across tenants.
import { join } from 'node:path';
import { LocalBackend } from '../../cimigraph/dist/mcp/local/local-backend.js';
import { findToolDefinition } from '../../cimigraph/dist/mcp/tools.js';
import { loadMeta, registerRepo } from '../../cimigraph/dist/storage/repo-manager.js';
import { assertMcpReadOnlyToolCall } from '../../cimigraph/dist/mcp/read-only-policy.js';

function valid(args, schema) {
  if (!schema.required.every((key) => Object.hasOwn(args, key))) return false;
  for (const [k, v] of Object.entries(args)) {
    if (
      !Object.hasOwn(schema.properties, k) ||
      ['repo', 'worktree', 'branch', 'service', 'subgroup', 'crossDepth', 'dry_run', 'plan_token'].includes(k)
    )
      return false;
    const s = schema.properties[k];
    if (s.type === 'array') {
      if (
        !Array.isArray(v) ||
        v.length > 64 ||
        !v.every((item) => typeof item === 'string' && item.length <= 256)
      )
        return false;
    } else if (s.type === 'integer' ? !Number.isInteger(v) : typeof v !== s.type) return false;
    if (s.enum && !s.enum.includes(v)) return false;
    if (typeof v === 'string' && (v.length > 4096 || v.includes('\0'))) return false;
    if (typeof v === 'number' && (!Number.isFinite(v) || v < (s.minimum ?? 0) || v > (s.maximum ?? 1000000)))
      return false;
    if (['limit', 'maxLines', 'max_symbols'].includes(k) && (!Number.isInteger(v) || v < 1 || v > 500))
      return false;
    if (k === 'base_ref' && !/^[0-9a-f]{7,40}$/i.test(v)) return false;
  }
  return true;
}

async function run({ op, args, commit }) {
  const tool = op === 'rename_preview' ? 'rename' : op;
  if (!valid(args, findToolDefinition(tool).inputSchema))
    return { status: 400, message: 'Invalid tool arguments' };
  if (tool === 'read_file') {
    if (args.path.split(/[\\/]/).some((part) => !part || part === '..' || part === '.'))
      return { status: 400, message: 'Invalid path' };
    try {
      execFileSync('git', ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', args.path], {
        stdio: 'ignore',
      });
    } catch {
      return { status: 404, message: 'File not in snapshot' };
    }
  }
  if (tool === 'rename') args.dry_run = true;
  if (tool === 'detect_changes') {
    if (!args.base_ref) return { status: 400, message: 'Provide a base_ref commit for comparison' };
    args.scope = 'compare';
  }
  assertMcpReadOnlyToolCall(tool, args, true);
  const root = process.cwd(),
    meta = await loadMeta(join(root, '.cimigraph'));
  if (!meta || meta.lastCommit !== commit) return { status: 409, message: 'Snapshot mismatch' };
  await registerRepo(root, meta, { name: 'published' });
  const engine = new LocalBackend();
  try {
    if (!(await engine.init())) throw new Error('Unavailable index');
    const result = await engine.callTool(tool, { ...args, repo: root });
    if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024)
      return { status: 413, message: 'Narrow the query' };
    return { ok: true, result };
  } finally {
    await engine.dispose();
  }
}
process.once('message', async (input) => {
  let reply;
  try {
    reply = await run(input);
  } catch {
    reply = { status: 503, message: 'Snapshot query failed' };
  }
  process.send(reply, () => process.exit(0));
});

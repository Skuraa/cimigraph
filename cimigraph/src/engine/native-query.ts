/**
 * Engine: read-only native query interface.
 *
 * Runs one allow-listed engine tool against one published, immutable snapshot
 * checkout. This is the seam the query service consumes: argument validation
 * against the tool contracts, the read-only policy, snapshot registration and
 * the result budget are engine-owned so a service can offer native analysis
 * without importing the MCP protocol layer (no SDK, no transports, no tool
 * listing). The service supplies only: the operation name, the caller's
 * arguments and the commit the snapshot was published at.
 *
 * Process isolation remains the caller's job — the query service forks one
 * short-lived process per call. It guards engine caches, not the operating
 * system: untrusted input needs a real sandbox at the deployment boundary.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { LocalQueryBackend } from './local/local-query-backend.js';
import { assertMcpReadOnlyToolCall } from './read-only-policy.js';
import { findToolDefinition } from './tools.js';
import { loadMeta, registerRepo } from '../storage/repo-manager.js';

/** Result ceiling: larger answers must be narrowed by the caller, not streamed. */
export const NATIVE_RESULT_MAX_BYTES = 4 * 1024 * 1024;

export interface NativeQueryInput {
  /** Allow-listed operation, e.g. 'impact', 'read_file', 'rename_preview'. */
  op: string;
  /** Caller arguments, validated against the tool contract before dispatch. */
  args: Record<string, unknown>;
  /** The commit the snapshot was published at; a mismatch refuses to answer. */
  commit: string;
}

export type NativeQueryOutcome =
  | { ok: true; result: unknown }
  | { ok: false; status: number; message: string };

/** Parameters the dispatch layer refuses outright — they select engines or writes. */
const FORBIDDEN_ARGUMENTS = [
  'repo',
  'worktree',
  'branch',
  'service',
  'subgroup',
  'crossDepth',
  'dry_run',
  'plan_token',
];

function valid(
  args: Record<string, unknown>,
  schema: { required: string[]; properties: Record<string, any> },
): boolean {
  if (!schema.required.every((key) => Object.hasOwn(args, key))) return false;
  for (const [k, v] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, k) || FORBIDDEN_ARGUMENTS.includes(k)) return false;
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
    if (
      typeof v === 'number' &&
      (!Number.isFinite(v) || v < (s.minimum ?? 0) || v > (s.maximum ?? 1000000))
    )
      return false;
    if (
      ['limit', 'maxLines', 'max_symbols'].includes(k) &&
      (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 500)
    )
      return false;
    if (k === 'base_ref' && !/^[0-9a-f]{7,40}$/i.test(String(v))) return false;
  }
  return true;
}

/**
 * Execute one read-only tool call in the CURRENT process against the current
 * working directory (the snapshot checkout). The caller's fork wrapper owns
 * the process boundary; this function owns everything inside it.
 */
export async function runNativeQuery(input: NativeQueryInput): Promise<NativeQueryOutcome> {
  const tool = input.op === 'rename_preview' ? 'rename' : input.op;
  const definition = findToolDefinition(tool);
  if (!definition || !valid(input.args, definition.inputSchema))
    return { ok: false, status: 400, message: 'Invalid tool arguments' };
  const args: Record<string, unknown> = { ...input.args };
  if (tool === 'read_file') {
    const path = String(args.path ?? '');
    if (path.split(/[\\/]/).some((part) => !part || part === '..' || part === '.'))
      return { ok: false, status: 400, message: 'Invalid path' };
    try {
      execFileSync('git', ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', path], {
        stdio: 'ignore',
      });
    } catch {
      return { ok: false, status: 404, message: 'File not in snapshot' };
    }
  }
  if (tool === 'rename') args.dry_run = true; // preview only; published snapshots are immutable
  if (tool === 'detect_changes') {
    if (!args.base_ref)
      return { ok: false, status: 400, message: 'Provide a base_ref commit for comparison' };
    args.scope = 'compare';
  }
  assertMcpReadOnlyToolCall(tool, args, true);
  const root = process.cwd();
  const meta = await loadMeta(join(root, '.cimigraph'));
  if (!meta || meta.lastCommit !== input.commit)
    return { ok: false, status: 409, message: 'Snapshot mismatch' };
  await registerRepo(root, meta, { name: 'published' });
  const engine = new LocalQueryBackend();
  try {
    if (!(await engine.init())) throw new Error('Unavailable index');
    const result = await engine.callTool(tool, { ...args, repo: root });
    if (Buffer.byteLength(JSON.stringify(result)) > NATIVE_RESULT_MAX_BYTES)
      return { ok: false, status: 413, message: 'Narrow the query' };
    return { ok: true, result };
  } finally {
    await engine.dispose();
  }
}

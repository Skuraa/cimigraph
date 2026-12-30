import fs from 'node:fs/promises';
import path from 'node:path';
import { READ_FILE_DEFAULT_MAX_LINES } from './tools.js';

export async function readCheckoutFile(
  root: string,
  rawPath: string,
  params: { startLine?: unknown; endLine?: unknown; maxLines?: unknown },
) {
  const toInteger = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined;
  const startLine = toInteger(params?.startLine);
  const endLine = toInteger(params?.endLine);
  if (endLine !== undefined && startLine === undefined) {
    return { error: '"endLine" requires "startLine".' };
  }
  const repoRoot = path.resolve(root);
  const fullPath = path.resolve(repoRoot, rawPath);
  const fullRel = path.relative(repoRoot, fullPath);
  // `startsWith('..')` is the CodeQL path-injection sanitizer. Narrow it to
  // the `..` segment so a repo file named `..config` is not a traversal.
  if (
    path.isAbsolute(fullRel) ||
    (fullRel.startsWith('..') && (fullRel === '..' || fullRel.startsWith(`..${path.sep}`)))
  ) {
    return { error: 'Path traversal denied.' };
  }
  let realRoot: string;
  let realFull: string;
  try {
    [realRoot, realFull] = await Promise.all([fs.realpath(repoRoot), fs.realpath(fullPath)]);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { error: `File not found: ${rawPath}` };
    throw err;
  }
  const realRel = path.relative(realRoot, realFull);
  if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    return { error: 'Path traversal denied.' };
  }
  const raw = await fs.readFile(realFull, 'utf-8');
  const lines = raw.split('\n');
  if (startLine !== undefined) {
    if (endLine !== undefined && endLine < 0) {
      return { error: '"endLine" must be an integer >= 0.' };
    }
    const start = Math.max(0, startLine);
    const end = endLine !== undefined ? Math.min(lines.length, endLine + 1) : lines.length;
    return {
      path: fullRel,
      content: lines.slice(start, end).join('\n'),
      startLine: start,
      endLine: end - 1,
      totalLines: lines.length,
    };
  }
  const requestedMaxLines = toInteger(params?.maxLines);
  if (requestedMaxLines !== undefined && requestedMaxLines < 0) {
    return { error: '"maxLines" must be an integer >= 0 (0 = no cap).' };
  }
  const maxLines = requestedMaxLines ?? READ_FILE_DEFAULT_MAX_LINES;
  if (maxLines > 0 && lines.length > maxLines) {
    return {
      path: fullRel,
      content: lines.slice(0, maxLines).join('\n'),
      startLine: 0,
      endLine: maxLines - 1,
      totalLines: lines.length,
      truncated: true,
      suggestion: 'Re-issue with startLine/endLine for the window you need.',
    };
  }
  return { path: fullRel, content: raw, totalLines: lines.length };
}

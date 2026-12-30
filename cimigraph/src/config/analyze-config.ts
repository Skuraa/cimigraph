import fs from 'node:fs';
import path from 'node:path';
import { MAX_REPO_CONTROL_FILE_BYTES, readRepoControlFile } from './repo-control-file.js';
import { normalizeRouterAliases } from '../core/ingestion/languages/go/route-config.js';
import type { RouteFrameworkAlias } from '../core/ingestion/language-provider.js';

interface AnalysisConfig {
  fetchWrappers?: string[];
  routeFrameworkAliases?: RouteFrameworkAlias[];
  routeHandlerWrappers?: string[];
}

function names(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${key} must be a non-empty array of names`);
  }
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(item.trim())) {
      throw new Error(`Invalid identifier in ${key}`);
    }
    unique.add(item.trim());
  }
  return [...unique].slice(0, 100);
}

function configLevel(input: unknown, source: string): AnalysisConfig {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`${source} must be an object`);
  }
  const values = input as Record<string, unknown>;
  const result: AnalysisConfig = {};
  if (Object.hasOwn(values, 'fetchWrappers')) result.fetchWrappers = names(values.fetchWrappers, 'fetchWrappers');
  if (Object.hasOwn(values, 'goHandlerWrappers')) result.routeHandlerWrappers = names(values.goHandlerWrappers, 'goHandlerWrappers');
  if (Object.hasOwn(values, 'goRouterAliases')) result.routeFrameworkAliases = normalizeRouterAliases(values.goRouterAliases, 'goRouterAliases');
  return result;
}

function parseConfig(raw: string, source: string): AnalysisConfig {
  const input = JSON.parse(raw.replace(/^\uFEFF/, ''));
  const config = configLevel(input, source);
  return Object.hasOwn(input, 'analyze')
    ? { ...config, ...configLevel(input.analyze, source + '.analyze') }
    : config;
}

/** Only language resolution settings cross the checkout boundary. */
export async function loadAnalyzeConfig(repoRoot: string): Promise<AnalysisConfig> {
  const file = '.cimigraphrc';
  const raw = await readRepoControlFile(repoRoot, file);
  const config = raw === null ? {} : parseConfig(raw, file);
  const override = process.env.CIMIGRAPH_RC?.trim();
  if (!override) return config;
  if (!path.isAbsolute(override)) throw new Error('CIMIGRAPH_RC must be an absolute path');
  return { ...config, ...parseConfig(readBoundedConfigFile(override), 'CIMIGRAPH_RC') };
}

/**
 * Read an explicitly named config file through one descriptor, never by path
 * after the check, so it cannot be swapped between the check and the read.
 *
 * O_NONBLOCK makes opening a FIFO return at once instead of blocking in
 * open(2) until a writer appears; fstat then rejects it. It changes nothing
 * for a regular file (same reasoning as `readNestedGitignore`). The read stops
 * one byte past the limit, so a file that grows after fstat is rejected
 * before it is decoded rather than read to EOF.
 */
function readBoundedConfigFile(filePath: string): string {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('not a regular file');
    const tooLarge = () => new Error(`larger than ${MAX_REPO_CONTROL_FILE_BYTES} bytes`);
    if (stat.size > MAX_REPO_CONTROL_FILE_BYTES) throw tooLarge();
    const buffer = Buffer.alloc(MAX_REPO_CONTROL_FILE_BYTES + 1);
    let length = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > MAX_REPO_CONTROL_FILE_BYTES) throw tooLarge();
    }
    return buffer.toString('utf-8', 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

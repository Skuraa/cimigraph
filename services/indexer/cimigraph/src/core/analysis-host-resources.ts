/** Host inputs for the pure phase-admission policy. No native/model imports. */
import os from 'node:os';
import { effectiveRamBytes } from './ingestion/utils/effective-ram.js';
import { workerHeapCapEnforceable } from './ingestion/workers/worker-heap-limit.js';
import {
  resolveAnalysisResourceBudget,
  type AnalysisResourceBudget,
  type AnalysisResourceRequest,
} from './analysis-resource-budget.js';

const MIB = 1024 * 1024;

function positiveEnvironment(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive safe integer for bounded analysis`);
  return value;
}

export interface HostAnalysisResourceOptions {
  totalMb?: number;
  mainHeapMb?: number;
  mainHeapLimitMb?: number;
  workers?: number;
  includeParsing?: boolean;
  /** Whether this invocation needs embedding/model capacity. */
  includeEmbeddings: boolean;
  supervisorBytes?: number;
  /** Share one host envelope among concurrent auto-sync analyses. */
  concurrency?: number;
  /** Whether parser workers get their own heap cap; defaults to what this
   * process's V8 flags allow (`workerHeapCapEnforceable`). */
  workerHeapCapEnforced?: boolean;
}

export function resolveHostAnalysisResources(
  options: HostAnalysisResourceOptions,
): AnalysisResourceBudget {
  const concurrency = options.concurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new Error('Analysis concurrency must be a positive safe integer');
  const http = Boolean(process.env.CIMIGRAPH_EMBEDDING_URL && process.env.CIMIGRAPH_EMBEDDING_MODEL);
  const effectiveMemoryBytes = Math.floor(effectiveRamBytes() / concurrency);
  const request: AnalysisResourceRequest = {
    effectiveMemoryBytes,
    availableCpus: Math.max(1, Math.floor(os.availableParallelism() / concurrency)),
    totalMb: options.totalMb,
    mainHeapMb: options.mainHeapMb,
    mainHeapLimitMb: options.mainHeapLimitMb,
    workers: options.workers ?? positiveEnvironment('CIMIGRAPH_WORKER_POOL_SIZE'),
    workerHeapMb: positiveEnvironment('CIMIGRAPH_WORKER_HEAP_MB'),
    embeddingThreads: options.includeEmbeddings
      ? positiveEnvironment('CIMIGRAPH_EMBEDDING_THREADS')
      : undefined,
    preferredWorkers: 16,
    includeParsing: options.includeParsing,
    includeEmbeddings: options.includeEmbeddings,
    workerHeapCapEnforced: options.workerHeapCapEnforced ?? workerHeapCapEnforceable(),
    modelMemoryMb: options.includeEmbeddings && !http ? 2048 : 0,
    supervisorBytes: options.supervisorBytes,
  };
  return resolveAnalysisResourceBudget(request);
}

/** Charge the retained frontend once, including a floor for its IPC/runtime. */
export function analysisSupervisorReservation(): number {
  return Math.max(192 * MIB, Math.ceil(process.memoryUsage().rss / MIB) * MIB);
}

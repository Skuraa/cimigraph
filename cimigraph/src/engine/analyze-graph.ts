import type { PipelineProgress } from 'cimigraph-shared';
import { runPipelineFromRepo, type PipelineOptions } from '../core/ingestion/pipeline.js';
import type { GraphStreamRecord } from './graph-export.js';

type AnalysisOptions = Pick<
  PipelineOptions,
  | 'signal'
  | 'pdg'
  | 'parseCache'
  | 'parseWorkerUrl'
  | 'workerResources'
  | 'routeHookConfig'
  | 'fetchWrappers'
>;

/**
 * Analyze a checked-out repository and expose the complete graph to a storage
 * adapter. Keep the graph in memory for now: the CSV emit modes offload edges
 * into files whose reader belongs to the existing local database publisher.
 */
export async function analyzeGraph(
  repoPath: string,
  onProgress: (progress: PipelineProgress) => void,
  options: AnalysisOptions = {},
) {
  const { graph, totalFileCount, unavailableScopeLanguageFiles, scopeExtractionFailures } =
    await runPipelineFromRepo(repoPath, onProgress, {
      signal: options.signal,
      pdg: options.pdg,
      parseCache: options.parseCache,
      parseWorkerUrl: options.parseWorkerUrl,
      workerResources: options.workerResources,
      routeHookConfig: options.routeHookConfig,
      fetchWrappers: options.fetchWrappers,
    });

  if (unavailableScopeLanguageFiles || scopeExtractionFailures.length)
    throw new Error('Graph analysis is incomplete');

  let communities = 0;
  let processes = 0;
  for (const node of graph.iterNodes()) {
    if (node.label === 'Community') communities++;
    if (node.label === 'Process') processes++;
  }

  function* records(): Generator<Exclude<GraphStreamRecord, { type: 'error' }>> {
    for (const node of graph.iterNodes()) {
      const properties = { ...node.properties };
      delete properties.content;
      yield { type: 'node', data: { id: node.id, label: node.label, properties } };
    }
    for (const edge of graph.iterRelationships()) {
      yield { type: 'relationship', data: edge };
    }
  }

  return {
    stats: {
      nodes: graph.nodeCount,
      edges: graph.relationshipCount,
      files: totalFileCount,
      communities,
      processes,
    },
    records: records(),
  };
}

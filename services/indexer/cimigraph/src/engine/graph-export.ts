import type { GraphNode, GraphRelationship } from 'cimigraph-shared';
export type GraphStreamRecord =
  | { type: 'node'; data: GraphNode }
  | { type: 'relationship'; data: GraphRelationship }
  | { type: 'error'; error: string };

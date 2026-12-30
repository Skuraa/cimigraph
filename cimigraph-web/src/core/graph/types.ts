/**
 * Web-specific graph types.
 *
 * Shared types (NodeLabel, GraphNode, etc.) should be imported
 * directly from 'cimigraph-shared' at call sites.
 *
 * This file only defines web-specific additions.
 */
import type { GraphNode, GraphRelationship } from 'cimigraph-shared';

// Web-specific: in-memory graph container (used by the published graph explorer)
export interface KnowledgeGraph {
  nodes: GraphNode[];
  relationships: GraphRelationship[];
  nodeCount: number;
  relationshipCount: number;
  addNode: (node: GraphNode) => void;
  addRelationship: (relationship: GraphRelationship) => void;
}

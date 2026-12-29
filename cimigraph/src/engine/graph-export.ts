/**
 * Engine: streaming graph codec.
 *
 * Transport-free projection of the open LadybugDB graph as records — the same
 * projection the local Web UI streams, excluding source bodies unless asked.
 * The HTTP route (`server/api.ts`), the managed index publisher
 * (`enterprise/src/export-records.js`) and any other adapter consume this
 * module; none of them owns the projection. That direction is load-bearing:
 * an adapter may depend on the engine, never the reverse, so a service can
 * export a graph without loading an HTTP server, the CLI or MCP.
 *
 * The queries run against the connection the caller opened with `withLbugDb`.
 * Open it read-only: these reads never write, and a write-mode open engages
 * the checkpoint machinery (`.shadow` sidecar) that races the file-handle
 * release on Windows (see api-readonly-wiring.test.ts for the history).
 */
import { executeQuery, streamQuery } from '../core/lbug/lbug-adapter.js';
import { NODE_TABLES, type GraphNode, type GraphRelationship } from 'cimigraph-shared';

export type GraphStreamRecord =
  | { type: 'node'; data: GraphNode }
  | { type: 'relationship'; data: GraphRelationship }
  | { type: 'error'; error: string };

/** A table that has nothing to project is skipped, not treated as a failure. */
export const isIgnorableGraphQueryError = (err: unknown): boolean => {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes('does not exist') ||
    message.includes('not found') ||
    message.includes('No table named')
  );
};

const ROUTE_NODE_CORE_PROJECTION =
  'n.id AS id, n.name AS name, n.filePath AS filePath, ' +
  'n.responseKeys AS responseKeys, n.errorKeys AS errorKeys, n.middleware AS middleware';

const LEGACY_ROUTE_NODE_QUERY = `MATCH (n:\`Route\`) RETURN ${ROUTE_NODE_CORE_PROJECTION}`;

const isMissingRouteRuntimePropertyError = (err: unknown): boolean => {
  const message = err instanceof Error ? err.message : String(err);
  const mentionsRuntimeProperty = ['runtimeConfirmed', 'runtimeSource', 'runtimeStatus'].some(
    (property) => message.includes(property),
  );

  return (
    mentionsRuntimeProperty &&
    (/cannot find property/i.test(message) ||
      /property .* does not exist/i.test(message) ||
      /property .* not found/i.test(message))
  );
};

const GRAPH_RELATIONSHIP_QUERY =
  `MATCH (a)-[r:CodeRelation]->(b) RETURN a.id AS sourceId, b.id AS targetId, ` +
  `r.type AS type, r.confidence AS confidence, r.reason AS reason, r.step AS step`;

const quoteNodeTable = (table: string): string => `\`${table.replace(/`/g, '``')}\``;

export const getNodeQuery = (table: string, includeContent: boolean): string => {
  const tableLabel = quoteNodeTable(table);

  if (table === 'BasicBlock') {
    // Taint/PDG substrate (issue #2080) — BasicBlock has no name/content
    // columns. Project only its declared columns: a default `n.name`
    // projection raises a Ladybug "Cannot find property name" binder error
    // (not matched by isIgnorableGraphQueryError), which would 500 the graph
    // endpoint the moment BasicBlock joins NODE_TABLES, even on an empty table.
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine, n.text AS text`;
  }
  if (table === 'File') {
    return includeContent
      ? `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.content AS content`
      : `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath`;
  }
  if (table === 'Folder') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath`;
  }
  if (table === 'Community') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.label AS label, n.heuristicLabel AS heuristicLabel, n.cohesion AS cohesion, n.symbolCount AS symbolCount`;
  }
  if (table === 'Process') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.label AS label, n.heuristicLabel AS heuristicLabel, n.processType AS processType, n.stepCount AS stepCount, n.communities AS communities, n.entryPointId AS entryPointId, n.terminalId AS terminalId`;
  }
  if (table === 'Route') {
    return `MATCH (n:${tableLabel}) RETURN ${ROUTE_NODE_CORE_PROJECTION}, n.runtimeConfirmed AS runtimeConfirmed, n.runtimeSource AS runtimeSource, n.runtimeStatus AS runtimeStatus`;
  }
  if (table === 'Tool') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.description AS description`;
  }
  if (table === 'Destination') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine, n.address AS address, n.broker AS broker, n.resolution AS resolution, n.configKey AS configKey, n.configDefault AS configDefault`;
  }
  return includeContent
    ? `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine, n.content AS content`
    : `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine`;
};

export const mapGraphNodeRow = (table: string, row: any, includeContent: boolean): GraphNode => ({
  id: row.id ?? row[0],
  label: table as GraphNode['label'],
  properties: {
    // `?? ''` keeps NodeProperties.name a `string` even for label rows that
    // project no name/label column (BasicBlock — taint/PDG substrate #2080).
    // Without it, BasicBlock rows carry name:undefined (masked by the cast
    // below) and the web layer (Header search, circles/tree layout) derefs
    // `.name` unguarded → TypeError once M1 emits blocks. `row.text` gives a
    // BasicBlock a sensible fallback name before the empty-string floor.
    name: row.name ?? row.label ?? row.text ?? row[1] ?? '',
    filePath: row.filePath ?? row[2],
    startLine: row.startLine,
    endLine: row.endLine,
    text: row.text,
    content: includeContent ? row.content : undefined,
    responseKeys: row.responseKeys,
    errorKeys: row.errorKeys,
    middleware: row.middleware,
    // Normalize legacy Route projections to the modern contract. Source is
    // provenance; only runtimeConfirmed === true is authoritative.
    runtimeConfirmed: table === 'Route' ? (row.runtimeConfirmed ?? false) : undefined,
    runtimeSource: table === 'Route' ? row.runtimeSource : undefined,
    runtimeStatus: table === 'Route' ? row.runtimeStatus : undefined,
    // The Destination overlay written by `pipeline-phases/spring-destinations.ts`.
    // Gated on the label for the same reason as the Route columns above: no
    // other node query projects them, so an ungated read would put a key on
    // every node in the graph.
    //
    // `?? undefined` is not decoration. LadybugDB returns NULL columns as
    // `null`, and `address` is the cross-repository JOIN KEY that a destination
    // carries ONLY when it resolved. Passing the `null` straight through would
    // serialize `"address": null` for every unresolved destination, turning an
    // ABSENT property — which cannot match anything — into a PRESENT one that
    // every other unresolved destination shares. That is the false connection
    // the keying rule exists to prevent, reintroduced at the API boundary, so
    // the null is normalized back to absent for all five columns alike.
    address: table === 'Destination' ? (row.address ?? undefined) : undefined,
    broker: table === 'Destination' ? (row.broker ?? undefined) : undefined,
    resolution: table === 'Destination' ? (row.resolution ?? undefined) : undefined,
    configKey: table === 'Destination' ? (row.configKey ?? undefined) : undefined,
    configDefault: table === 'Destination' ? (row.configDefault ?? undefined) : undefined,
    heuristicLabel: row.heuristicLabel,
    cohesion: row.cohesion,
    symbolCount: row.symbolCount,
    description: row.description,
    processType: row.processType,
    stepCount: row.stepCount,
    communities: row.communities,
    entryPointId: row.entryPointId,
    terminalId: row.terminalId,
  } as GraphNode['properties'],
});

export const mapGraphRelationshipRow = (row: any): GraphRelationship => ({
  id: `${row.sourceId}_${row.type}_${row.targetId}`,
  type: row.type,
  sourceId: row.sourceId,
  targetId: row.targetId,
  confidence: row.confidence,
  reason: row.reason ?? '',
  step: row.step,
});

/** Materialize the whole projection. For callers that need arrays, not a stream. */
export const buildGraph = async (
  includeContent = false,
): Promise<{ nodes: GraphNode[]; relationships: GraphRelationship[] }> => {
  const nodes: GraphNode[] = [];
  for (const table of NODE_TABLES) {
    try {
      const rows = await executeQuery(getNodeQuery(table, includeContent));
      for (const row of rows) {
        nodes.push(mapGraphNodeRow(table, row, includeContent));
      }
    } catch (err) {
      if (table === 'Route' && isMissingRouteRuntimePropertyError(err)) {
        const rows = await executeQuery(LEGACY_ROUTE_NODE_QUERY);
        for (const row of rows) {
          nodes.push(mapGraphNodeRow(table, row, includeContent));
        }
        continue;
      }
      if (!isIgnorableGraphQueryError(err)) {
        throw err;
      }
    }
  }

  const relationships: GraphRelationship[] = [];
  const relRows = await executeQuery(GRAPH_RELATIONSHIP_QUERY);
  for (const row of relRows) {
    relationships.push(mapGraphRelationshipRow(row));
  }

  return { nodes, relationships };
};

/**
 * Bridge a row-at-a-time query onto an async iterator with backpressure: the
 * cursor advances only once the consumer has taken the pending row, so a slow
 * consumer never makes the engine buffer a whole table. Abandoning the
 * iterator (a disconnecting client, a failed write) unblocks the cursor and
 * makes the next row callback throw, which closes the query result.
 */
async function* rowsOf(cypher: string): AsyncGenerator<any> {
  const queue: unknown[] = [];
  let finished = false;
  let failure: unknown;
  let wake: (() => void) | undefined;
  let admit: (() => void) | undefined;
  let closed = false;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const producer = streamQuery(cypher, async (row) => {
    if (closed) throw new Error('Graph record consumer stopped');
    queue.push(row);
    notify();
    await new Promise<void>((resolve) => {
      admit = resolve;
    });
  }).then(
    () => {
      finished = true;
      notify();
    },
    (err) => {
      failure = err;
      finished = true;
      notify();
    },
  );
  try {
    for (;;) {
      if (queue.length) {
        yield queue.shift();
        admit?.();
        admit = undefined;
      } else if (finished) {
        if (failure) throw failure;
        return;
      } else {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  } finally {
    closed = true;
    queue.length = 0;
    admit?.();
    // The row callback throws on its next turn; wait for that rejection so the
    // cursor is closed before control returns to the abandoned consumer.
    await producer.catch(() => {});
  }
}

/**
 * Visit every record of the open graph in stream order: all nodes, grouped by
 * label, then every relationship. `includeContent` opts in to File bodies.
 */
export async function* streamGraphRecords(
  includeContent = false,
): AsyncGenerator<GraphStreamRecord> {
  for (const table of NODE_TABLES) {
    try {
      for await (const row of rowsOf(getNodeQuery(table, includeContent))) {
        yield { type: 'node', data: mapGraphNodeRow(table, row, includeContent) };
      }
    } catch (err) {
      // An index written before the Route runtime columns exist has no such
      // property; project the columns that index does have instead.
      if (table === 'Route' && isMissingRouteRuntimePropertyError(err)) {
        for await (const row of rowsOf(LEGACY_ROUTE_NODE_QUERY)) {
          yield { type: 'node', data: mapGraphNodeRow(table, row, includeContent) };
        }
        continue;
      }
      if (!isIgnorableGraphQueryError(err)) {
        throw err;
      }
    }
  }
  for await (const row of rowsOf(GRAPH_RELATIONSHIP_QUERY)) {
    yield { type: 'relationship', data: mapGraphRelationshipRow(row) };
  }
}

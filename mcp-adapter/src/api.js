// The adapter's entire business surface: one table mapping MCP tool names to
// public HTTP operations. No engine, no database, no local filesystem, no
// snapshot mounts — if the HTTP API cannot answer it, this adapter cannot
// either. That is the M01 boundary: capabilities and credentials live on the
// services; the adapter only translates protocols.
//
// Two permission classes mirror the HTTP contract:
//   read   — a normal knowledge-base-scoped token suffices
//   engine — needs "engine": true on the token and published snapshots

export class AdapterApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const DEFAULT_KB_PARAM = {
  kb: {
    type: 'string',
    description: 'Knowledge base ID. Defaults to CIMIGRAPH_KB.',
  },
};

function graphParam(required) {
  return {
    graphId: {
      type: 'string',
      description: required
        ? 'Stable graph ID within the knowledge base'
        : 'Optional graph scope for graph-specific operations',
    },
  };
}

function strip(value, drop) {
  const out = { ...value };
  for (const key of drop) delete out[key];
  return out;
}

function graphPath(kb, args, op) {
  const graph = args.graphId ?? args.graph;
  if (!graph) throw new AdapterApiError(400, 'graphId is required');
  return `/api/v1/knowledge-bases/${kb}/graphs/${graph}/${op}`;
}

function impactBuild(op) {
  return (kb, a) => ({
    method: 'POST',
    path: graphPath(kb, a, op),
    body: strip(a, ['kb', 'graphId']),
  });
}

/** Projection query operations: same field names as the HTTP request bodies. */
const projectionTools = [
  [
    'list_graphs',
    'List the published graphs of a knowledge base with revisions and stats',
    (kb) => ({ method: 'GET', path: `/api/v1/knowledge-bases/${kb}/graphs` }),
    {},
    [],
  ],
  [
    'symbols_search',
    'Search symbols by name across a knowledge base or one graph (candidates, files, lines)',
    (kb, a) => ({
      method: 'POST',
      path: `/api/v1/knowledge-bases/${kb}/symbols/search`,
      body: strip(a, ['kb']),
    }),
    { query: { type: 'string', description: 'Symbol name (substring, or exact with exact=true)' } },
    ['query'],
  ],
  [
    'impact',
    'Who is affected if this method changes: direct and indirect callers, files, lines',
    impactBuild('impact'),
    {
      target: { type: 'string' },
      targetUid: { type: 'string' },
      direction: { type: 'string', enum: ['upstream', 'downstream'] },
      maxDepth: { type: 'integer', minimum: 1, maximum: 8 },
    },
    [],
  ],
  ['context', 'Incoming and outgoing edges of a symbol', impactBuild('context'), {}, []],
  ['callers', 'Direct callers of a symbol', impactBuild('callers'), {}, []],
  ['callees', 'Direct callees of a symbol', impactBuild('callees'), {}, []],
  ['trace', 'Shortest call path between two symbols', impactBuild('trace'), {}, []],
  [
    'impact_report_create',
    'Submit an asynchronous impact report for large graphs; returns a jobId',
    (kb, a) => ({
      method: 'POST',
      path: `/api/v1/knowledge-bases/${kb}/impact-jobs`,
      body: strip(a, ['kb']),
    }),
    {},
    [],
  ],
  [
    'impact_report_read',
    'Read progress or one results page of an asynchronous impact report',
    (kb, a) => ({
      method: 'GET',
      path: `/api/v1/knowledge-bases/${kb}/impact-jobs/${a.jobId}?cursor=${a.cursor ?? 0}&limit=${a.limit ?? 50}`,
    }),
    { jobId: { type: 'string', format: 'uuid' } },
    ['jobId'],
  ],
  [
    'impact_report_cancel',
    'Cancel a queued or running asynchronous impact report',
    (kb, a) => ({
      method: 'DELETE',
      path: `/api/v1/knowledge-bases/${kb}/impact-jobs/${a.jobId}`,
    }),
    { jobId: { type: 'string', format: 'uuid' } },
    ['jobId'],
  ],
];

/**
 * Engine operations: the read-only allow-list served by
 * POST .../graphs/{graphId}/tools/{operation}. Arguments pass through
 * unchanged — the service re-validates them against the engine contracts.
 */
const NATIVE_OPERATIONS = [
  ['query', 'Code search over the published snapshot (full-text or vector)'],
  ['impact', 'Native impact analysis with risk and evidence'],
  ['context', 'Native symbol context'],
  ['trace', 'Native call-path analysis'],
  ['explain', 'Taint/explain findings for a symbol (requires --pdg snapshots)'],
  ['pdg_query', 'Program-dependence query (requires --pdg snapshots)'],
  ['api_impact', 'Route-level impact analysis'],
  ['tool_map', 'Tool surface map of the snapshot'],
  ['route_map', 'HTTP route map of the snapshot'],
  ['shape_check', 'Response-shape consistency of routes'],
  ['detect_changes', 'Diff the snapshot against a base commit'],
  ['check', 'Import-cycle check'],
  ['read_file', 'Read one file from the published snapshot'],
  ['grep', 'Grep the published snapshot'],
  ['rename_preview', 'Preview a semantic rename (never applied)'],
];

export const TOOLS = [
  ...projectionTools.map(([name, description, build, extraProperties, required]) => ({
    name,
    description,
    permission: 'read',
    inputSchema: {
      type: 'object',
      properties: { ...DEFAULT_KB_PARAM, ...graphParam(false), ...extraProperties },
      required,
    },
    build,
  })),
  ...NATIVE_OPERATIONS.map(([operation, description]) => ({
    name: `native_${operation}`,
    description: `${description} [engine permission; runs on the published snapshot]`,
    permission: 'engine',
    inputSchema: {
      type: 'object',
      properties: { ...DEFAULT_KB_PARAM, ...graphParam(true) },
      required: ['graphId'],
      additionalProperties: true,
    },
    build: (kb, a) => ({
      method: 'POST',
      path: `/api/v1/knowledge-bases/${kb}/graphs/${a.graphId}/tools/${operation}`,
      body: strip(a, ['kb', 'graphId']),
    }),
  })),
];

export function createApiClient({ baseUrl, token, kb, doFetch = fetch, timeoutMs = 30000 }) {
  if (!baseUrl || !token) throw new Error('baseUrl and token are required');
  const root = baseUrl.replace(/\/$/, '');
  return {
    kb,
    async request(path, { method = 'GET', body } = {}) {
      const response = await doFetch(root + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + token,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const data = await response.json();
          if (data?.error) message = data.error;
        } catch {
          /* non-JSON error body */
        }
        throw new AdapterApiError(response.status, message);
      }
      return response.status === 204 ? null : response.json();
    },
  };
}

export async function dispatchTool(client, name, args = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new AdapterApiError(404, `Unknown tool "${name}"`);
  const kb = args.kb ?? client.kb;
  if (!kb) throw new AdapterApiError(400, 'No knowledge base: pass kb or set CIMIGRAPH_KB');
  const { method, path, body } = tool.build(kb, args);
  const result = await client.request(path, { method, body });
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
}

export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'cimigraph://kb/{kbId}/graphs',
    name: 'Knowledge base graphs',
    description: 'Published graphs with revisions and stats',
  },
  {
    uriTemplate: 'cimigraph://kb/{kbId}/graphs/{graphId}',
    name: 'Graph metadata',
    description: 'Revision, commit, stats and page count of one graph',
  },
];

export async function readResource(client, uri) {
  const match = /^cimigraph:\/\/kb\/([^/]+)\/graphs(?:\/([^/]+))?$/.exec(uri);
  if (!match) throw new AdapterApiError(404, 'Unknown resource URI');
  const [, kb, graphId] = match;
  const path = graphId
    ? `/api/v1/knowledge-bases/${kb}/graphs/${graphId}`
    : `/api/v1/knowledge-bases/${kb}/graphs`;
  const data = await client.request(path);
  return {
    contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
  };
}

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

/** One symbol reference, in the spellings the HTTP contract accepts. */
const TARGET_PROPERTIES = {
  target: { type: 'string', description: 'Symbol name to start from' },
  targetUid: { type: 'string', description: 'Exact raw node ID when names collide' },
  target_uid: { type: 'string', description: 'Snake-case alias of targetUid' },
};

const atLeastOneOf = (...names) => ({ anyOf: names.map((n) => ({ required: [n] })) });
const requiresTarget = {
  ...atLeastOneOf('target', 'targetUid', 'target_uid'),
  // A name may accompany a UID, but the server rejects both UID aliases.
  not: { required: ['targetUid', 'target_uid'] },
};
const requiresBothEnds = {
  allOf: [atLeastOneOf('from', 'fromUid'), atLeastOneOf('to', 'toUid')],
};
const relationTypes = {
  type: 'array',
  minItems: 1,
  maxItems: 32,
  items: { type: 'string', pattern: '^[A-Z_]{1,64}$' },
};

function strip(value, drop) {
  const out = { ...value };
  for (const key of drop) delete out[key];
  return out;
}

// These tools are graph-scoped on the HTTP side; the schema must say so or
// clients omit graphId and only learn from a 400 at call time.
function graphScoped(schema) {
  return {
    ...schema,
    properties: {
      graphId: {
        type: 'string',
        description: 'Stable graph ID within the knowledge base',
      },
      ...schema.properties,
    },
    required: ['graphId', ...(schema.required ?? [])],
  };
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
    {
      query: { type: 'string', description: 'Symbol name (substring, or exact with exact=true)' },
      includeTests: { type: 'boolean' },
      exact: { type: 'boolean' },
    },
    ['query'],
  ],
  [
    'impact',
    'Who is affected if this method changes: direct and indirect callers, files, lines',
    impactBuild('impact'),
    {
      ...TARGET_PROPERTIES,
      direction: { type: 'string', enum: ['upstream', 'downstream'] },
      relationTypes,
      maxDepth: { type: 'integer', minimum: 1, maximum: 8 },
    },
    requiresTarget,
  ],
  [
    'context',
    'Incoming and outgoing edges of a symbol',
    impactBuild('context'),
    { ...TARGET_PROPERTIES, relationTypes },
    requiresTarget,
  ],
  [
    'callers',
    'Direct callers of a symbol',
    impactBuild('callers'),
    TARGET_PROPERTIES,
    requiresTarget,
  ],
  [
    'callees',
    'Direct callees of a symbol',
    impactBuild('callees'),
    TARGET_PROPERTIES,
    requiresTarget,
  ],
  [
    'trace',
    'Shortest call path between two symbols',
    impactBuild('trace'),
    {
      from: { type: 'string', description: 'Starting symbol name' },
      fromUid: { type: 'string', description: 'Exact raw ID of the starting node' },
      fromFile: { type: 'string', description: 'Path hint when the name is ambiguous' },
      to: { type: 'string', description: 'Destination symbol name' },
      toUid: { type: 'string', description: 'Exact raw ID of the destination node' },
      toFile: { type: 'string', description: 'Path hint when the name is ambiguous' },
      toGraphId: { type: 'string', description: 'Cross-graph destination (needs crossRepository)' },
      crossRepository: { type: 'boolean' },
    },
    requiresBothEnds,
  ],
  [
    'impact_report_create',
    'Submit an asynchronous impact report for large graphs; returns a jobId',
    (kb, a) => ({
      method: 'POST',
      path: `/api/v1/knowledge-bases/${kb}/impact-jobs`,
      body: strip(a, ['kb']),
    }),
    {
      ...TARGET_PROPERTIES,
      direction: { type: 'string', enum: ['upstream', 'downstream'] },
      relationTypes,
      maxDepth: { type: 'integer', minimum: 1, maximum: 8 },
    },
    requiresTarget,
    'create',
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
    'cancel',
  ],
];

/**
 * Engine operations: the read-only allow-list served by
 * POST .../graphs/{graphId}/tools/{operation}. Arguments pass through
 * unchanged — the service re-validates them against the engine contracts.
 */
const NATIVE_OPERATIONS = [
  [
    'query',
    'Code search over the published snapshot (full-text or vector)',
    ['search_query'],
    { search_query: { type: 'string', description: 'Search expression' } },
  ],
  [
    'impact',
    'Native impact analysis with risk and evidence',
    ['direction'],
    {
      direction: { type: 'string', enum: ['upstream', 'downstream'] },
      target: { type: 'string' },
      name: { type: 'string', description: 'Alias for target' },
      symbol: { type: 'string', description: 'Alias for target' },
      target_uid: { type: 'string', description: 'Exact symbol ID' },
    },
    atLeastOneOf('target', 'name', 'symbol', 'target_uid'),
  ],
  [
    'context',
    'Native symbol context',
    [],
    { name: { type: 'string' }, uid: { type: 'string', description: 'Exact symbol ID' } },
    atLeastOneOf('name', 'uid'),
  ],
  [
    'trace',
    'Native call-path analysis within one published snapshot',
    [],
    {
      from: { type: 'string' },
      from_uid: { type: 'string' },
      to: { type: 'string' },
      to_uid: { type: 'string' },
    },
    { allOf: [atLeastOneOf('from', 'from_uid'), atLeastOneOf('to', 'to_uid')] },
  ],
  ['explain', 'Taint/explain findings for a symbol (requires --pdg snapshots)', [], {}],
  [
    'pdg_query',
    'Program-dependence query (requires --pdg snapshots)',
    ['target', 'mode'],
    {
      target: { type: 'string', description: 'File path or symbol to inspect' },
      mode: { type: 'string', enum: ['controls', 'flows'] },
    },
  ],
  [
    'api_impact',
    'Route-level impact analysis',
    [],
    { route: { type: 'string' }, file: { type: 'string' } },
    atLeastOneOf('route', 'file'),
  ],
  ['tool_map', 'Tool surface map of the snapshot', [], {}],
  ['route_map', 'HTTP route map of the snapshot', [], {}],
  ['shape_check', 'Response-shape consistency of routes', [], {}],
  [
    'detect_changes',
    'Diff the snapshot against a base commit',
    ['base_ref'],
    {
      base_ref: {
        type: 'string',
        pattern: '^[0-9a-fA-F]{7,40}$',
        description: 'Commit to compare against',
      },
    },
  ],
  ['check', 'Import-cycle check', [], {}],
  [
    'read_file',
    'Read one file from the published snapshot',
    ['path'],
    { path: { type: 'string', description: 'File path inside the snapshot' } },
  ],
  [
    'grep',
    'Grep the published snapshot',
    ['pattern'],
    { pattern: { type: 'string', description: 'Regular expression' } },
  ],
  [
    'rename_preview',
    'Preview a semantic rename (never applied)',
    ['new_name'],
    {
      new_name: { type: 'string', description: 'Proposed new symbol name' },
      symbol_name: { type: 'string', description: 'Current symbol name' },
      symbol_uid: { type: 'string', description: 'Exact symbol ID' },
    },
    atLeastOneOf('symbol_name', 'symbol_uid'),
  ],
];

const OPTIONAL_GRAPH = {
  graphId: { type: 'string', description: 'Optional graph scope for graph-specific operations' },
};
const GRAPH_SCOPED = new Set(['impact', 'context', 'callers', 'callees', 'trace']);

export const TOOLS = [
  ...projectionTools.map(([name, description, build, extraProperties, rawInput, mutating]) => {
    // `input` is a plain required-name array, or an allOf/anyOf fragment that
    // relates several fields. An empty array is NOT an anyOf group — emitting
    // `anyOf: []` would advertise a schema that matches nothing.
    const input = Array.isArray(rawInput) ? { required: rawInput } : (rawInput ?? {});
    const schema = {
      type: 'object',
      properties: { ...DEFAULT_KB_PARAM, ...OPTIONAL_GRAPH, ...extraProperties },
      ...input,
    };
    return {
      name,
      description,
      permission: 'read',
      inputSchema: GRAPH_SCOPED.has(name) ? graphScoped(schema) : schema,
      build,
      mutating,
    };
  }),
  ...NATIVE_OPERATIONS.map(([operation, description, required, properties, constraints]) => ({
    name: `native_${operation}`,
    description: `${description} [engine permission; runs on the published snapshot]`,
    permission: 'engine',
    inputSchema: {
      type: 'object',
      properties: {
        ...DEFAULT_KB_PARAM,
        graphId: { type: 'string', description: 'Stable graph ID within the knowledge base' },
        ...properties,
      },
      required: ['graphId', ...required],
      ...constraints,
      // Optional engine parameters pass through; the service re-validates the
      // full contract (and forbids repo/worktree/dry_run selectors).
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

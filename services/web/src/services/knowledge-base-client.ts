import type { GraphNode, GraphRelationship } from 'cimigraph-shared';

const ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

export function isKnowledgeBaseId(value: string): boolean {
  return ID.test(value);
}

function segment(value: string): string {
  if (!ID.test(value)) throw new KnowledgeBaseError(400, 'Invalid identifier');
  return encodeURIComponent(value);
}

export class KnowledgeBaseError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeBaseError';
  }
}

export interface PublishedGraph {
  knowledgeBaseId: string;
  graphId: string;
  revision: string;
  name: string;
  lastCommit: string;
  indexedAt: string;
  stats: { nodes: number; edges: number; [metric: string]: number };
  pages: number;
}

export type PublishedGraphRecord =
  | { type: 'node'; data: { id: string; label: string; properties?: Record<string, unknown> } }
  | {
      type: 'relationship';
      data: { type: string; sourceId: string; targetId: string } & Record<string, unknown>;
    };

export interface SymbolItem {
  graphId: string;
  id: string;
  name: string;
  filePath: string;
  kind: string;
  startLine?: number;
  className?: string;
  revision: string;
  contract?: string;
  relationType?: string;
  via?: { graphId: string; id: string };
}

type Page = { snapshot: string; hasMore: boolean };
export type SymbolPage = Page & { items: SymbolItem[] };
interface ImpactSummary {
  snapshot: string;
  target: SymbolItem;
  impactedCount: number;
  directCount: number;
  indirectCount: number;
  fileCount: number;
  partial: boolean;
  staleLinks: boolean;
}
export type ImpactResult = ImpactSummary &
  Page & {
    truncated?: boolean;
    byDepth: Record<string, SymbolItem[]>;
  };
interface UnresolvedSymbol {
  status: 'ambiguous' | 'not-found';
  snapshot: string;
}
type ReportStatus = ImpactSummary & { jobId: string; reason?: string } & (
    | { status: 'queued' | 'running' | 'failed' | 'cancelled' }
    | { status: 'succeeded'; items: (SymbolItem & { depth: number })[]; nextCursor: number | null }
  );

interface Scope {
  graphId?: string;
  revision?: string;
  snapshot?: string;
  includeTests?: boolean;
}
interface ProjectionPage {
  limit?: number;
  offset?: number;
}
type ImpactRequest = Scope & {
  targetUid: string;
  direction?: 'upstream' | 'downstream';
  maxDepth?: number;
  crossRepository?: boolean;
};
type SymbolRequest = Scope &
  ProjectionPage & {
    targetUid: string;
    filePath?: string;
    kind?: string;
    className?: string;
  };
/** Fields every traversal (impact, callers, callees, trace) shares. */
export interface WalkFields {
  truncated: boolean;
  stale: boolean;
  hasMore: boolean;
  impactedCount: number;
  directCount: number;
  indirectCount: number;
  byDepth: Record<string, SymbolItem[]>;
  byDepthCounts: Record<string, number>;
}
export type CallersResult = { snapshot: string; target: SymbolItem } & WalkFields;
export type ContextResult = {
  snapshot: string;
  target: SymbolItem;
  upstream: WalkFields;
  downstream: WalkFields;
};
export type TraceResult = {
  snapshot: string;
  from: SymbolItem;
  to: SymbolItem;
  found?: boolean;
  path?: unknown[];
} & WalkFields &
  Record<string, unknown>;
export type KnowledgeBaseClient = ReturnType<typeof createKnowledgeBaseClient>;
export interface IndexJob {
  jobId: string;
  knowledgeBaseId: string;
  graphId: string;
  requestId: string;
  full: boolean;
  status:
    | 'queued'
    | 'running'
    | 'succeeded'
    | 'skipped'
    | 'failed'
    | 'cancelled'
    | 'superseded';
  graphStatus: IndexJob['status'];
  /** Why an overall `running` task is still waiting (search stage). */
  waitReason?: string;
  search?: IndexJobSearch;
  stage: string;
  progress: number;
  attempts: number;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  commit?: string;
  revision?: string;
  strategy?: string;
  error?: string;
}
/** Request-scoped view of the search stage attached to one index task. */
export interface IndexJobSearch {
  status:
    | 'disabled'
    | 'pending'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'superseded';
  /** True only when the verified serving head matches this revision. */
  ready: boolean;
  profileId?: string;
  stage?: string;
  progress?: number;
  coverage?: number;
  waitReason?: string;
  error?: string;
}
export interface IndexSource {
  knowledgeBaseId: string;
  graphId: string;
  gitUrl: string;
  branch: string;
  sourceId: string;
}
export const TERMINAL_JOB_STATUS: readonly IndexJob['status'][] = [
  'succeeded',
  'skipped',
  'failed',
  'superseded',
  'cancelled',
];
/** Derived request ids stay public identifiers (charset + length limits). */
export function refreshRequestId(graphId: string): string {
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `web-${graphId.slice(0, 128 - 5 - suffix.length)}-${suffix}`;
}
export interface GraphSummary {
  snapshot: string;
  graphs: { graphId: string; revision: string; nodes: number; edges: number }[];
  labels: Record<string, number>;
  relations: Record<string, number>;
}
export interface NeighborEdge {
  type: string;
  direction: 'in' | 'out';
  confidence?: number | null;
  node: SymbolItem;
}
export interface NeighborHood {
  snapshot: string;
  anchor: SymbolItem;
  edges: NeighborEdge[];
  truncated: boolean;
  nextOffset: number | null;
}
/** Engine-computed community for the large-graph first screen (W03). */
export interface CommunityItem {
  graphId: string;
  revision: string;
  id: string;
  name: string;
  symbolCount?: number;
  cohesion?: number;
}

/** Same-origin, scoped client. Deliberately accepts neither arbitrary routes nor a base URL. */
export function createKnowledgeBaseClient(knowledgeBaseId: string, token = '') {
  const base = '/api/v1/knowledge-bases/' + segment(knowledgeBaseId.trim());
  const authorization = token.trim() ? 'Bearer ' + token.trim() : undefined;

  async function request<T>(
    path: string,
    method: 'GET' | 'POST' | 'DELETE',
    signal?: AbortSignal,
    body?: object,
    ifMatch?: string,
  ): Promise<T> {
    signal?.throwIfAborted();
    const headers = new Headers({ Accept: 'application/json' });
    if (authorization) headers.set('Authorization', authorization);
    if (body) headers.set('Content-Type', 'application/json');
    if (ifMatch !== undefined) headers.set('If-Match', `"${segment(ifMatch)}"`);
    const response = await fetch(base + path, {
      method,
      headers,
      redirect: 'error',
      signal,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
      // A reverse proxy sometimes serves the SPA HTML with a 200. Do not treat it as a graph.
      throw new KnowledgeBaseError(
        response.ok ? 502 : response.status,
        'Knowledge base request failed',
      );
    }
    const value = (await response.json()) as T;
    signal?.throwIfAborted();
    return value;
  }

  const graphPath = (graphId: string) => '/graphs/' + segment(graphId);
  const reportPath = (id?: string) => '/impact-jobs' + (id === undefined ? '' : '/' + segment(id));

  return {
    listGraphs(cursor?: string, signal?: AbortSignal) {
      const params = new URLSearchParams({ limit: '50' });
      if (cursor !== undefined) params.set('cursor', segment(cursor));
      return request<{ items: PublishedGraph[]; nextCursor: string | null }>(
        '/graphs?' + params,
        'GET',
        signal,
      );
    },
    getGraph(id: string, signal?: AbortSignal) {
      return request<PublishedGraph>(graphPath(id), 'GET', signal);
    },
    // Every page is pinned to the same published revision. A concurrent refresh
    // ends iteration with 409 rather than mixing old nodes with new edges.
    async *graphPages(
      graph: Pick<PublishedGraph, 'graphId' | 'revision' | 'pages'>,
      signal?: AbortSignal,
      { parallel = false }: { parallel?: boolean } = {},
    ) {
      const path = graphPath(graph.graphId);
      const params = new URLSearchParams({ revision: segment(graph.revision) });
      const { pages } = graph;
      if (!Number.isSafeInteger(pages) || pages < 1 || pages > 2147483647) {
        throw new KnowledgeBaseError(502, 'Invalid graph page count');
      }
      const batchSize = parallel ? 6 : 1;
      for (let start = 0; start < pages; start += batchSize) {
        const count = Math.min(batchSize, pages - start);
        const batch = await Promise.all(
          Array.from({ length: count }, (_, index) =>
            request<PublishedGraphRecord[]>(
              `${path}/pages/${start + index}?${params}`,
              'GET',
              parallel
                ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)])
                : signal,
            ),
          ),
        );
        yield* batch;
      }
    },
    tree(
      graph: PublishedGraph,
      options: { path: string; search: string; offset: number },
      signal?: AbortSignal,
    ) {
      const query = new URLSearchParams({
        revision: graph.revision,
        path: options.path,
        search: options.search,
        offset: String(options.offset),
      });
      return request<{
        revision: string;
        complete: boolean;
        items: { path: string; type: 'directory' | 'file' }[];
        nextOffset: number | null;
      }>(graphPath(graph.graphId) + '/tree?' + query, 'GET', signal);
    },
    searchSymbols(body: Scope & ProjectionPage & { query: string }, signal?: AbortSignal) {
      return request<SymbolPage>('/symbols/search', 'POST', signal, body);
    },
    summary(signal?: AbortSignal, scope?: Pick<PublishedGraph, 'graphId' | 'revision'>) {
      return request<GraphSummary>('/summary', 'POST', signal, scope ?? {});
    },
    communities(body: Scope & ProjectionPage, signal?: AbortSignal) {
      return request<{ snapshot: string; items: CommunityItem[]; hasMore: boolean }>(
        '/communities',
        'POST',
        signal,
        body,
      );
    },
    neighbors(
      body: Scope &
        ProjectionPage & {
          uid: string;
          relationTypes?: string[];
        },
      signal?: AbortSignal,
    ) {
      return request<NeighborHood>('/neighbors', 'POST', signal, body);
    },
    impact(body: ImpactRequest & ProjectionPage, signal?: AbortSignal) {
      return request<ImpactResult | UnresolvedSymbol>('/impact', 'POST', signal, body);
    },
    callers(body: SymbolRequest, signal?: AbortSignal) {
      return request<CallersResult | UnresolvedSymbol>('/callers', 'POST', signal, body);
    },
    callees(body: SymbolRequest, signal?: AbortSignal) {
      return request<CallersResult | UnresolvedSymbol>('/callees', 'POST', signal, body);
    },
    context(body: SymbolRequest, signal?: AbortSignal) {
      return request<ContextResult | UnresolvedSymbol>('/context', 'POST', signal, body);
    },
    trace(
      body: Scope &
        ProjectionPage & {
          fromUid: string;
          to?: string;
          toUid?: string;
          toFile?: string;
          crossRepository?: boolean;
        },
      signal?: AbortSignal,
    ) {
      return request<TraceResult | UnresolvedSymbol>('/trace', 'POST', signal, body);
    },
    startImpactReport(body: ImpactRequest, signal?: AbortSignal) {
      return request<ReportStatus | UnresolvedSymbol>(reportPath(), 'POST', signal, body);
    },
    readImpactReport(
      id: string,
      { cursor, limit }: { cursor: number; limit: number },
      signal?: AbortSignal,
    ) {
      const params = new URLSearchParams({ cursor: String(cursor), limit: String(limit) });
      return request<ReportStatus>(reportPath(id) + '?' + params, 'GET', signal);
    },
    cancelImpactReport(id: string) {
      return request<ReportStatus>(reportPath(id), 'DELETE', AbortSignal.timeout(5000));
    },
    // Index tasks belong to the parser role; every call needs an index-scoped
    // token provisioned by the platform (never an administrator credential).
    listIndexJobs(
      { graphId, limit = 50 }: { graphId?: string; limit?: number },
      signal?: AbortSignal,
    ) {
      const params = new URLSearchParams({ limit: String(limit) });
      const path = (graphId ? graphPath(graphId) : '') + '/index-jobs';
      return request<{ items: IndexJob[]; maxRunning: number; maxQueued: number }>(
        path + '?' + params,
        'GET',
        signal,
      );
    },
    getIndexJob(id: string, signal?: AbortSignal) {
      return request<IndexJob>('/index-jobs/' + segment(id), 'GET', signal);
    },
    submitIndexJob(
      body: { graphId: string; requestId: string; gitUrl: string; branch: string; full?: boolean },
      signal?: AbortSignal,
      expectedSourceId?: string,
    ) {
      const { graphId, ...payload } = body;
      return request<IndexJob>(
        graphPath(graphId) + '/index-jobs',
        'POST',
        signal,
        payload,
        expectedSourceId,
      );
    },
    getIndexSource(graphId: string, signal?: AbortSignal) {
      return request<IndexSource>(graphPath(graphId) + '/index-source', 'GET', signal);
    },
    cancelIndexJob(id: string, signal?: AbortSignal) {
      const timeout = AbortSignal.timeout(5000);
      return request<IndexJob>(
        '/index-jobs/' + segment(id) + '/cancel',
        'POST',
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      );
    },
    retryIndexJob(id: string, signal?: AbortSignal) {
      const timeout = AbortSignal.timeout(5000);
      return request<IndexJob>(
        '/index-jobs/' + segment(id) + '/retry',
        'POST',
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      );
    },
  };
}

/**
 * Server-sent progress for one index task. Any replica can serve the stream;
 * `lastEventId` resumes after a dropped connection, and a stream that drops
 * before the task finishes is resubscribed from the last seen event id with
 * capped backoff (the console's poll covers longer outages). Returns the
 * request's AbortController so a view switch tears the stream down
 * immediately.
 */
export async function streamIndexJobEvents(
  knowledgeBaseId: string,
  jobId: string,
  token: string,
  onEvent: (job: IndexJob) => void,
  {
    lastEventId,
    signal,
    scope = 'graph',
  }: { lastEventId?: string; signal?: AbortSignal; scope?: 'graph' | 'overall' } = {},
): Promise<AbortController> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  signal?.addEventListener('abort', () => controller.abort(), { once: true });
  let lastId = lastEventId;
  const openStream = async () => {
    // The default scope stays out of the URL: caches and call sites alike
    // keep matching the bare /events path.
    const scopeParam = scope === 'graph' ? '' : `?scope=${scope}`;
    const response = await fetch(
      `/api/v1/knowledge-bases/${segment(knowledgeBaseId)}/index-jobs/${segment(jobId)}/events${scopeParam}`,
      {
        headers: {
          Accept: 'text/event-stream',
          ...(token.trim() ? { Authorization: 'Bearer ' + token.trim() } : {}),
          ...(lastId !== undefined ? { 'Last-Event-ID': lastId } : {}),
        },
        redirect: 'error',
        signal: controller.signal,
      },
    );
    if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
      controller.abort(); // release the subscriber-signal listener on setup failure
      throw new KnowledgeBaseError(response.ok ? 502 : response.status, 'Progress stream failed');
    }
    if (!response.body) {
      controller.abort();
      throw new KnowledgeBaseError(502, 'Progress stream failed');
    }
    return response.body.getReader();
  };
  let reader = await openStream(); // setup failures surface to the subscriber
  (async () => {
    let buffer = '';
    let terminal = false;
    let attempts = 0;
    const drain = async () => {
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const id = frame.split('\n').find((line) => line.startsWith('id:'));
          if (id) lastId = id.slice(3).trim();
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .join('\n');
          if (data) {
            let job: IndexJob;
            try {
              job = JSON.parse(data) as IndexJob;
            } catch {
              return; // treat a malformed frame like a dropped connection
            }
            if ((TERMINAL_JOB_STATUS as readonly string[]).includes(job.status)) terminal = true;
            attempts = 0; // progress resets the reconnect budget
            onEvent(job);
          }
        }
      }
    };
    try {
      while (!terminal && !controller.signal.aborted) {
        await drain();
        if (terminal || controller.signal.aborted) return;
        if (++attempts > 5) return;
        await new Promise((resolve) => setTimeout(resolve, Math.min(8000, 500 * 2 ** attempts)));
        if (controller.signal.aborted) return;
        buffer = '';
        reader = await openStream(); // a failed resubscribe ends quietly
      }
    } catch {
      /* the controller aborts on teardown; a dropped stream is not an error */
    }
  })();
  return controller;
}

export interface PublishedGraphData {
  nodes: GraphNode[];
  relationships: GraphRelationship[];
}

const DEFAULT_MAX_RECORDS = 600_000;

/**
 * Assemble a published graph into the same node/relationship shapes the local
 * graph store uses, so full-graph views work unchanged against either source.
 * Iteration stops at the first conflict (409) — a refreshed graph is never
 * assembled from mixed revisions.
 */
export async function loadPublishedGraph(
  client: KnowledgeBaseClient,
  graph: PublishedGraph,
  {
    signal,
    onProgress,
    maxRecords = DEFAULT_MAX_RECORDS,
    maxNodes = maxRecords,
    maxEdges = maxRecords,
  }: {
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number | null) => void;
    maxRecords?: number;
    maxNodes?: number;
    maxEdges?: number;
  } = {},
): Promise<PublishedGraphData> {
  const nodes: GraphNode[] = [];
  const relationships: GraphRelationship[] = [];
  const stats = graph.stats ?? { nodes: 0, edges: 0 };
  const total =
    Number.isSafeInteger(stats.nodes) && Number.isSafeInteger(stats.edges)
      ? stats.nodes + stats.edges
      : null;
  let loaded = 0;
  for await (const page of client.graphPages(graph, signal)) {
    for (const record of page) {
      if (++loaded > maxRecords) throw new KnowledgeBaseError(413, 'Graph too large');
      if (record.type === 'node') {
        if (nodes.length >= maxNodes)
          throw new KnowledgeBaseError(413, 'Graph node budget exceeded');
        nodes.push({
          id: record.data.id,
          // Published labels come from the engine's node tables; the wire type
          // is string, the store's is the narrowed label union.
          label: record.data.label as GraphNode['label'],
          properties: (record.data.properties ?? {}) as GraphNode['properties'],
        });
      } else {
        if (relationships.length >= maxEdges)
          throw new KnowledgeBaseError(413, 'Graph edge budget exceeded');
        const data = record.data;
        // Published relationships carry no stable row id; derive one so the
        // graph store's dedup key survives parallel edges between the same pair.
        const id =
          typeof data.id === 'string' && data.id
            ? data.id
            : `${data.type}:${data.sourceId}:${data.targetId}:${relationships.length}`;
        relationships.push({
          ...data,
          id,
          type: data.type as GraphRelationship['type'],
          confidence: typeof data.confidence === 'number' ? data.confidence : 1,
          reason: typeof data.reason === 'string' ? data.reason : '',
        } as unknown as GraphRelationship);
      }
    }
    onProgress?.(loaded, total);
  }
  return { nodes, relationships };
}

/** Export a published graph as the same NDJSON record stream the local API emits. */
export async function exportPublishedGraphNdjson(
  client: KnowledgeBaseClient,
  graph: PublishedGraph,
  { signal, maxRecords = DEFAULT_MAX_RECORDS }: { signal?: AbortSignal; maxRecords?: number } = {},
): Promise<string> {
  const lines: string[] = [];
  for await (const page of client.graphPages(graph, signal)) {
    for (const record of page) {
      if (lines.length >= maxRecords) throw new KnowledgeBaseError(413, 'Graph too large');
      lines.push(JSON.stringify(record));
    }
  }
  return lines.join('\n');
}

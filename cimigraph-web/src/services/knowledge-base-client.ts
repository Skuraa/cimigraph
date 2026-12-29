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
  | { type: 'relationship'; data: { type: string; sourceId: string; targetId: string } };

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

/** Same-origin, scoped client. Deliberately accepts neither arbitrary routes nor a base URL. */
export function createKnowledgeBaseClient(knowledgeBaseId: string, token = '') {
  const base = '/api/v1/knowledge-bases/' + segment(knowledgeBaseId.trim());
  const authorization = token.trim() ? 'Bearer ' + token.trim() : undefined;

  async function request<T>(
    path: string,
    method: 'GET' | 'POST' | 'DELETE',
    signal?: AbortSignal,
    body?: object,
  ): Promise<T> {
    signal?.throwIfAborted();
    const headers = new Headers({ Accept: 'application/json' });
    if (authorization) headers.set('Authorization', authorization);
    if (body) headers.set('Content-Type', 'application/json');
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
    ) {
      const path = graphPath(graph.graphId);
      const params = new URLSearchParams({ revision: segment(graph.revision) });
      const { pages } = graph;
      if (!Number.isSafeInteger(pages) || pages < 1 || pages > 2147483647) {
        throw new KnowledgeBaseError(502, 'Invalid graph page count');
      }
      for (let page = 0; page < pages; page++) {
        yield await request<PublishedGraphRecord[]>(
          `${path}/pages/${page}?${params}`,
          'GET',
          signal,
        );
      }
    },
    searchSymbols(body: Scope & ProjectionPage & { query: string }, signal?: AbortSignal) {
      return request<SymbolPage>('/symbols/search', 'POST', signal, body);
    },
    impact(body: ImpactRequest & ProjectionPage, signal?: AbortSignal) {
      return request<ImpactResult | UnresolvedSymbol>('/impact', 'POST', signal, body);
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
  };
}

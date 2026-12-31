import { createHash } from 'node:crypto';
import { getHttpDimensions, isHttpMode, safeUrl } from './http-client.js';

export interface EmbeddingIdentity {
  model: string;
  dimensions: number;
  provider: string;
}

/**
 * Identify the vector space strongly enough to resume without mixing models.
 * The enterprise pipeline is HTTP-only (design §3): the provider fingerprint
 * excludes URL credentials and query parameters before hashing, so metadata
 * contains neither an endpoint nor a secret-derived hash. Python and Node
 * derive the same identity from the same CIMIGRAPH_EMBEDDING_* variables.
 */
export function resolveEmbeddingIdentity(): EmbeddingIdentity {
  if (!isHttpMode()) {
    throw new Error(
      'Embedding identity requires CIMIGRAPH_EMBEDDING_URL and CIMIGRAPH_EMBEDDING_MODEL',
    );
  }
  return {
    model: process.env.CIMIGRAPH_EMBEDDING_MODEL as string,
    dimensions: getHttpDimensions() ?? 384,
    provider: `http:${createHash('sha256')
      .update(safeUrl(process.env.CIMIGRAPH_EMBEDDING_URL ?? ''))
      .digest('hex')}`,
  };
}

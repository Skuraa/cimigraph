/**
 * Retrieval module — portable search core shared by the desktop analyzer and
 * the enterprise indexing pipeline (design §3). Every dependency is either a
 * Node builtin or a sibling module; nothing imports desktop-only subsystems
 * (lbug store, storage jobs, local ONNX embedders).
 */
export * from './ast-utils.js';
export * from './bm25-index.js';
export * from './character-chunk.js';
export * from './chunker.js';
export * from './cjk-segmentation.js';
export * from './embedding-identity.js';
export * from './embedding-inputs.js';
export * from './http-client.js';
export * from './hybrid-search.js';
export * from './query-result-integrity.js';
export * from './source-reader.js';
export * from './structural-extractor.js';
export * from './text-generator.js';
export * from './types.js';

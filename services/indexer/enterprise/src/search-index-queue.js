// Thin seam over the search job queue so the builder depends on this module
// rather than reaching into search-index-versions.js directly (design §8.1 WP3).
export {
  searchIndexQueue,
  lockSearchIndexJob,
  ensureSearchIndexJob,
  publishSearchManifest,
  reconcileSearch,
  collectSearch,
  searchSettings,
  setSearchEnabled,
  SEARCH_GRACE_MS,
  SEARCH_MAX_ATTEMPTS,
  SEARCH_RETRY_DELAYS_MS,
} from './search-index-versions.js';

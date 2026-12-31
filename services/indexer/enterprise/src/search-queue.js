// Thin seam over the search job queue so the worker depends on this module
// rather than reaching into index-versions.js directly (design §8.1 WP3).
export {
  searchQueue,
  lockSearchJob,
  ensureSearchJob,
  publishSearchManifest,
  reconcileSearch,
  collectSearch,
  searchSettings,
  setSearchEnabled,
  SEARCH_GRACE_MS,
  SEARCH_MAX_ATTEMPTS,
  SEARCH_RETRY_DELAYS_MS,
} from './index-versions.js';

/** Shared on-disk names for cimigraph repository indexes. */
export const CIMIGRAPH_DIR = '.cimigraph';
export const INDEX_METADATA_FILE = 'cimigraph.json';
// Dual-written mirror kept for consumers that still use the pre-rename name.
export const LEGACY_METADATA_FILE = 'meta.json';
export const LBUG_DIRECTORY = 'lbug';

/** Persistent branch admission locks live outside branches/, under the local
 * slot or the shared member's external gate. */
export const BRANCH_ADMISSION_DIR = '.branch-admission';

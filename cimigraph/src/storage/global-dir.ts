import os from 'node:os';
import path from 'node:path';

/** Get the path to the global cimigraph directory. */
export const getGlobalDir = (): string => {
  return process.env.CIMIGRAPH_HOME || path.join(os.homedir(), '.cimigraph');
};

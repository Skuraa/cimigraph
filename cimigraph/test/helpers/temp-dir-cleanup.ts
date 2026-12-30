import { rmSync } from 'node:fs';

export function cleanupTempDirSync(dir: string) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

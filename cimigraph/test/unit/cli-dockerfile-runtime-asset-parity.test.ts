import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const dockerfile = readFileSync(new URL('../../../Dockerfile.cli', import.meta.url), 'utf8');
const runtimeBoundary = dockerfile.search(/^FROM .* AS runtime$/m);
const runtime = dockerfile.slice(runtimeBoundary);

describe('enterprise analysis image', () => {
  it('starts the enterprise service with the analysis runtime assets', () => {
    expect(runtimeBoundary).toBeGreaterThan(-1);
    expect(runtime).toMatch(/COPY --from=builder .*vendor\/leiden/);
    expect(runtime).toContain('openssh-client');
    expect(runtime).toContain('CMD ["node", "src/server.js"]');
  });

  it('excludes local service entry points and LadybugDB from the copied artifacts', () => {
    const builder = dockerfile.slice(0, runtimeBoundary);
    for (const artifact of ['node_modules/@ladybugdb', 'dist/cli', 'dist/server', 'dist/mcp']) {
      expect(builder).toContain('/app/cimigraph/' + artifact);
    }
    expect(runtime).not.toMatch(/COPY .*?(?:lbug-|install-duckdb-extension|cimigraph\/hooks)/);
    expect(runtime).not.toContain('cimigraph serve');
  });
});

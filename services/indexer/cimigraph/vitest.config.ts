import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    pool: 'forks',
    setupFiles: ['./test/helpers/java-fixture-ownership.ts'],
    env: {
      CIMIGRAPH_MEMORY: 'off',
      CIMIGRAPH_RC: '',
      CIMIGRAPH_LANG: 'en',
    },
    testTimeout: 120000,
    hookTimeout: 120000,
    include: ['test/unit/**/*.test.ts', 'test/integration/**/*.test.ts'],
  },
});

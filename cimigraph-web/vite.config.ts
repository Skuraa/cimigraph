import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';

export default defineConfig({
  plugins: [react({ jsxRuntime: 'automatic' }), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
      'cimigraph-shared': path.resolve(import.meta.dirname, '../cimigraph-shared/src/index.ts'),
    },
  },
  server: {
    proxy: process.env.CIMIGRAPH_KB_UPSTREAM_URL
      ? { '/api/v1/knowledge-bases/': process.env.CIMIGRAPH_KB_UPSTREAM_URL }
      : undefined,
    // Allow serving files from node_modules
    fs: {
      allow: ['..'],
    },
  },
});

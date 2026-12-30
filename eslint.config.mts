import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import type { ESLint, Linter } from 'eslint';
import unusedImports from 'eslint-plugin-unused-imports';
import reactHooks from 'eslint-plugin-react-hooks';
import prettierConfig from 'eslint-config-prettier';
import requireSafeParse from './eslint-rules/require-safe-parse.ts';
import noInlineConfidence from './eslint-rules/no-inline-confidence.ts';

// Local plugin hosting custom rules that enforce cimigraph-specific invariants.
const cimigraphLocalPlugin = {
  rules: {
    'require-safe-parse': requireSafeParse,
    'no-inline-confidence': noInlineConfidence,
  },
} satisfies ESLint.Plugin;

// The TypeScript and React Hooks plugins also publish legacy presets with
// different config types. Check the plugins we register by their actual exports.
type FlatConfig = Omit<Linter.Config, 'plugins'> & {
  plugins?: {
    '@typescript-eslint'?: typeof tsPlugin;
    'unused-imports'?: typeof unusedImports;
    'react-hooks'?: typeof reactHooks;
    cimigraph?: typeof cimigraphLocalPlugin;
  };
};

const mcpStdoutWriteSelectors = [
  {
    selector:
      "MemberExpression[object.type='MemberExpression'][object.object.name='process'][object.property.name='stdout'][property.name='write']",
    message:
      'Direct process.stdout.write is forbidden in MCP-reachable code. Route diagnostics through console.error or process.stderr.write — the MCP stdio transport owns stdout for JSON-RPC frames.',
  },
  {
    selector:
      "CallExpression[callee.type='MemberExpression'][callee.object.type='MemberExpression'][callee.object.object.name='process'][callee.object.property.name='stdout'][callee.property.name='write']",
    message:
      'Direct process.stdout.write is forbidden in MCP-reachable code. Route diagnostics through console.error or process.stderr.write — the MCP stdio transport owns stdout for JSON-RPC frames.',
  },
  {
    // Catches the canonical destructuring shape:
    //   const { write } = process.stdout;
    // (and any other ObjectPattern destructure rooted at process.stdout)
    // which would otherwise capture a reference to the original write
    // and bypass the sentinel.
    selector:
      "VariableDeclarator[init.type='MemberExpression'][init.object.name='process'][init.property.name='stdout'] > ObjectPattern",
    message:
      'Destructuring process.stdout is forbidden in MCP-reachable code — bypasses the sentinel. Use process.stderr.write for diagnostics.',
  },
] satisfies { selector: string; message: string }[];

export default [
  // Global ignores
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/.stryker-tmp/**',
      'cimigraph/reports/mutation/**',
      'cimigraph/vendor/**',
      'cimigraph-web/src/vendor/**',
      'cimigraph/test/fixtures/**',
      'cimigraph-web/test/fixtures/**',
      'cimigraph-web/playwright-report/**',
      'cimigraph-web/test-results/**',
      '**/*.d.ts',
      '.claude/**',
      '.history/**',
    ],
  },

  // Base TypeScript config for all packages
  {
    files: ['**/*.{ts,tsx}', 'eslint.config.mts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      'unused-imports': unusedImports,
    },
    rules: {
      // Unused imports — auto-fixable
      'unused-imports/no-unused-imports': 'error',
      'unused-imports/no-unused-vars': [
        'warn',
        { vars: 'all', varsIgnorePattern: '^_', args: 'after-used', argsIgnorePattern: '^_' },
      ],

      // TypeScript quality
      '@typescript-eslint/no-unused-vars': 'off', // handled by unused-imports plugin
      'no-unused-vars': 'off', // handled by unused-imports plugin
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-non-null-assertion': 'warn',

      // General quality
      'no-debugger': 'error',
      'prefer-const': 'error',
      'no-var': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
    },
  },

  // Forcing function for the pino migration. Severity is `error` — the
  // codebase-wide migration is complete; new `console.*` in core source
  // must fail lint. CLI/server are exempt above (legitimate stdout output).
  // Tests, bin scripts, and the logger module itself remain exempt.
  {
    files: ['cimigraph/src/**/*.ts'],
    ignores: ['cimigraph/src/core/logger.ts'],
    rules: {
      'no-console': 'error',
    },
  },

  {
    files: [
      'cimigraph/src/core/tree-sitter/**/*.ts',
    ],
    rules: {
      'no-console': ['error', { allow: ['error'] }],
      'no-restricted-syntax': ['error', ...mcpStdoutWriteSelectors],
    },
  },

  // Windows SIGSEGV protection: every tree-sitter parse in `core/` must route
  // through parseSourceSafe. Direct `<parser>.parse(content, ...)` crashes on
  // Windows for inputs > 32 767 chars (V8 string-conversion bug, uncatchable
  // from JS). The rule auto-fixes the call site; the developer adds the
  // missing import after the fix runs. Out of scope: tests (skipped by the
  // rule), the helper itself (`safe-parse.ts`), and the `grpc-patterns/proto.ts`
  // grammar-load smoke test (filtered by string-literal-arg skip in the rule).
  {
    files: ['cimigraph/src/core/**/*.ts'],
    plugins: {
      cimigraph: cimigraphLocalPlugin,
    },
    rules: {
      'cimigraph/require-safe-parse': 'error',
    },
  },

  // Fixed confidence scores in resolution, the language providers and the
  // ingestion edge producers listed here come from the shared EdgeConfidence map.
  {
    files: [
      'cimigraph/src/core/ingestion/scope-resolution/**',
      'cimigraph/src/core/ingestion/languages/**',
      'cimigraph/src/core/ingestion/markdown-processor.ts',
      'cimigraph/src/core/ingestion/mro-processor.ts',
      'cimigraph/src/core/ingestion/workers/parse-worker.ts',
      'cimigraph/src/core/ingestion/call-processor.ts',
      'cimigraph/src/core/ingestion/structure-processor.ts',
      'cimigraph/src/core/ingestion/emit-references.ts',
      'cimigraph/src/core/ingestion/pipeline-phases/di.ts',
    ],
    plugins: {
      cimigraph: cimigraphLocalPlugin,
    },
    rules: {
      'cimigraph/no-inline-confidence': 'error',
    },
  },

  // React-specific rules for cimigraph-web
  {
    files: ['cimigraph-web/src/**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },


  // Disable formatting rules (prettier handles those)
  prettierConfig,
] satisfies FlatConfig[];

#!/usr/bin/env node
// MCP adapter entry: exposes the public cimigraph HTTP API over the Model
// Context Protocol (stdio). This process holds no engine, no database
// credentials and no filesystem access beyond its own code — killing or
// removing it cannot affect the services.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath } from 'node:url';
import {
  AdapterApiError,
  RESOURCE_TEMPLATES,
  TOOLS,
  createApiClient,
  dispatchTool,
  readResource,
} from './api.js';

export function buildServer(client) {
  const server = new Server(
    { name: 'cimigraph-mcp-adapter', version: '1.0.0' },
    {
      capabilities: { tools: {}, resources: {} },
      instructions:
        'Read-mostly access to published cimigraph knowledge-base graphs. Tools named ' +
        'native_* require an engine-permission token and run on published snapshots. ' +
        'impact_report_create and impact_report_cancel change asynchronous report state; ' +
        'everything else is read-only. The adapter adds no capabilities beyond the ' +
        'public HTTP API.',
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations:
        tool.mutating === 'create'
          ? { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
          : tool.mutating === 'cancel'
            ? { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
            : { readOnlyHint: true },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      return await dispatchTool(client, name, args ?? {});
    } catch (error) {
      const status = error instanceof AdapterApiError ? error.status : 503;
      return {
        content: [{ type: 'text', text: `HTTP ${status}: ${error.message}` }],
        isError: true,
      };
    }
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: RESOURCE_TEMPLATES,
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    try {
      return await readResource(client, request.params.uri);
    } catch (error) {
      const status = error instanceof AdapterApiError ? error.status : 503;
      throw new Error(`HTTP ${status}: ${error.message}`);
    }
  });
  return server;
}

async function main() {
  const { CIMIGRAPH_API_URL, CIMIGRAPH_API_TOKEN, CIMIGRAPH_KB } = process.env;
  if (!CIMIGRAPH_API_URL || !CIMIGRAPH_API_TOKEN)
    throw new Error('Set CIMIGRAPH_API_URL and CIMIGRAPH_API_TOKEN (CIMIGRAPH_KB is optional)');
  const client = createApiClient({
    baseUrl: CIMIGRAPH_API_URL,
    token: CIMIGRAPH_API_TOKEN,
    kb: CIMIGRAPH_KB,
  });
  const server = buildServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`cimigraph MCP adapter ready (API ${CIMIGRAPH_API_URL})`);
}

// Run only as an entry point; tests import buildServer directly.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

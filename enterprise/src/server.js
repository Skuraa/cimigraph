import { parseTokens, createGateway, internalToken } from './http.js';

const role = process.argv[2] || 'all';
if (!['api', 'query', 'parser', 'all'].includes(role))
  throw new Error('Unknown service');
const tokens = parseTokens(process.env.CIMIGRAPH_TOKENS);

let app;
if (role === 'api') {
  const internal = internalToken(process.env.CIMIGRAPH_INTERNAL_TOKEN, tokens);
  app = {
    server: createGateway(tokens, {
      parser: process.env.CIMIGRAPH_PARSER_URL || 'http://cimigraph-parser:8080',
      query: process.env.CIMIGRAPH_QUERY_URL || 'http://cimigraph-query:8080',
      internal,
    }),
  };
} else {
  const { createService } = await import('./service.js');
  const internal =
    role === 'all' ? undefined : internalToken(process.env.CIMIGRAPH_INTERNAL_TOKEN, tokens);
  app = await createService(role, tokens, internal);
}

const server = app.server;
server.listen(Number(process.env.PORT || 8080), process.env.HOST || '127.0.0.1', () => {
  console.log('cimigraph', role, 'listening on port', server.address().port);
});
let exiting = false;
function shutdown() {
  if (exiting) return;
  exiting = true;
  app.stop?.();
  const timeout = setTimeout(() => process.exit(1), 25000).unref();
  server.close(async () => {
    try {
      await app.close?.();
    } finally {
      clearTimeout(timeout);
    }
  });
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

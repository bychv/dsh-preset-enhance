#!/usr/bin/env node
import path from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [moduleRoot, serverName, marker] = process.argv.slice(2);
if (!moduleRoot || !serverName || !marker) {
  console.error('usage: mcp-stdio-server.mjs <scope-directory> <server-name> <marker>');
  process.exit(2);
}

const fromScope = relative => pathToFileURL(path.join(moduleRoot, ...relative.split('/'))).href;
const modern = existsSync(path.join(moduleRoot, 'server', 'dist', 'index.mjs'));
const [serverEntry, transportEntry, typesEntry] = modern
  ? ['server/dist/index.mjs', 'server/dist/stdio.mjs', 'core/dist/index.mjs']
  : ['sdk/dist/esm/server/index.js', 'sdk/dist/esm/server/stdio.js', 'sdk/dist/esm/types.js'];
const [{ Server }, { StdioServerTransport }, types] = await Promise.all([
  import(fromScope(serverEntry)),
  import(fromScope(transportEntry)),
  import(fromScope(typesEntry)),
]);

const server = new Server(
  { name: serverName, version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(modern ? 'tools/list' : types.ListToolsRequestSchema, async () => ({
  tools: [{
    name: 'echo',
    description: `Echo from ${serverName}`,
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
  }],
}));

server.setRequestHandler(modern ? 'tools/call' : types.CallToolRequestSchema, async request => ({
  content: [{ type: 'text', text: `${marker}:${request.params.arguments?.text ?? ''}` }],
}));

await server.connect(new StdioServerTransport());

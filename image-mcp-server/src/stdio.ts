import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ImageStudioWebSocketBridge } from './bridge.js';
import { ImageRenderPipeline } from './renderPipeline.js';
import { ImageSessionStore } from './sessionState.js';
import { IMAGE_MCP_INSTRUCTIONS, registerImageStudioTools } from './tools.js';

export async function startImageStdioServer() {
  const sessionStore = new ImageSessionStore();
  const bridge = new ImageStudioWebSocketBridge(sessionStore);
  const pipeline = new ImageRenderPipeline(sessionStore, bridge);
  const server = new McpServer(
    { name: 'vectormotion-image', version: '1.0.0' },
    { instructions: IMAGE_MCP_INSTRUCTIONS }
  );
  registerImageStudioTools(server, sessionStore, bridge, pipeline);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[vectormotion-image] MCP stdio server connected.');
  return { server, sessionStore };
}

const isDirectEntry = Boolean(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);
if (isDirectEntry) {
  startImageStdioServer().catch((err) => {
    console.error('[vectormotion-image] Fatal stdio error:', err);
    process.exit(1);
  });
}

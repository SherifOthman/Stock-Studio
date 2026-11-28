import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StudioWebSocketBridge } from './bridge.js';
import { loadMcpServerEnv } from './envLoader.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from './tools.js';

loadMcpServerEnv();

export async function startStdioServer(): Promise<void> {
  const bridge = new StudioWebSocketBridge();
  bridge.start();

  const server = new McpServer(
    {
      name: 'VectorMotion Studio',
      version: '1.0.0',
    },
    {
      instructions: STUDIO_MCP_INSTRUCTIONS,
    }
  );

  registerStudioTools(server, bridge);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = () => {
    bridge.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isMain = process.argv[1]?.replace(/\\/g, '/').endsWith('/stdio.ts') ||
  process.argv[1]?.replace(/\\/g, '/').endsWith('/stdio.js');

if (isMain) {
  startStdioServer().catch((err) => {
    console.error('[vectormotion-mcp] Fatal stdio startup error:', err);
    process.exit(1);
  });
}

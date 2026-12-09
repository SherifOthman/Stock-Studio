import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StudioWebSocketBridge } from './bridge.js';
import { warnIfDistStale } from './distFreshness.js';
import { loadMcpServerEnv } from './envLoader.js';
import { startNgrokTunnelMonitor } from './healthMonitor.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from './tools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

loadMcpServerEnv();

export async function startStdioServer(): Promise<void> {
  warnIfDistStale(__dirname);
  const bridgePort = Number(process.env.STUDIO_BRIDGE_PORT || 4110);
  const bridge = new StudioWebSocketBridge(bridgePort);
  bridge.start();
  const stopTunnelMonitor = startNgrokTunnelMonitor({
    port: bridgePort,
    intervalMs: 10_000,
    timeoutMs: 2_000,
    onUpdate: (result) => bridge.updateHealth(result),
  });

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
    stopTunnelMonitor();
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

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { VideoStudioWebSocketBridge } from './bridge.js';
import { warnIfDistStale } from './distFreshness.js';
import { loadVideoMcpEnv } from './envLoader.js';
import { startVideoTunnelMonitor } from './healthMonitor.js';
import {
  createVideoMcpHttpApp,
  DEFAULT_VIDEO_MCP_PORT,
  VIDEO_MCP_SERVER_NAME,
} from './httpServer.js';
import { VideoSessionStore } from './sessionState.js';
import { registerVideoStudioTools, VIDEO_MCP_INSTRUCTIONS } from './tools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

loadVideoMcpEnv();

export async function startVideoStdioServer(): Promise<void> {
  warnIfDistStale(__dirname);
  const bridgePort = Number(
    process.env.VIDEO_STUDIO_BRIDGE_PORT ||
      process.env.VIDEO_MCP_HTTP_PORT ||
      DEFAULT_VIDEO_MCP_PORT
  );
  const sessionStore = new VideoSessionStore();
  const bridge = new VideoStudioWebSocketBridge(sessionStore, bridgePort);
  const { httpServer, renderPipeline, stopCleanup } = createVideoMcpHttpApp({
    sessionStore,
    bridge,
  });
  bridge.start(httpServer);

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(
        `[vectormotion-video] Port ${bridgePort} already in use (stdio continues without local HTTP/WS takeover): ${err.message}`
      );
      return;
    }
    console.error('[vectormotion-video] Non-fatal HTTP server error on stdio bridge:', err.message);
  });

  await new Promise<void>((resolve) => {
    const onListen = () => {
      httpServer.off('error', onErrOnce);
      console.error(
        `[vectormotion-video] Dual-mode HTTP + WebSocket bridge listening on http://127.0.0.1:${bridgePort}`
      );
      resolve();
    };
    const onErrOnce = () => {
      httpServer.off('listening', onListen);
      resolve();
    };
    httpServer.once('listening', onListen);
    httpServer.once('error', onErrOnce);
    httpServer.listen(bridgePort);
  });

  const stopTunnelMonitor = startVideoTunnelMonitor({
    port: bridgePort,
    intervalMs: 10_000,
    timeoutMs: 2_000,
    onUpdate: (result) => bridge.updateHealth(result),
  });

  const server = new McpServer(
    {
      name: VIDEO_MCP_SERVER_NAME,
      version: '1.0.0',
    },
    {
      instructions: VIDEO_MCP_INSTRUCTIONS,
    }
  );

  registerVideoStudioTools(server, sessionStore, bridge, renderPipeline);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = () => {
    void renderPipeline.cancelActiveRender().catch(() => {});
    stopCleanup();
    stopTunnelMonitor();
    bridge.close();
    httpServer.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isMain =
  process.argv[1]?.replace(/\\/g, '/').endsWith('/stdio.ts') ||
  process.argv[1]?.replace(/\\/g, '/').endsWith('/stdio.js');

if (isMain) {
  startVideoStdioServer().catch((err) => {
    console.error('[vectormotion-video] Fatal stdio startup error:', err);
    process.exit(1);
  });
}

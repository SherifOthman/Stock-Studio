import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StudioWebSocketBridge } from './bridge.js';
import { warnIfDistStale } from './distFreshness.js';
import { loadMcpServerEnv } from './envLoader.js';
import { startNgrokTunnelMonitor } from './healthMonitor.js';
import { createMcpHttpApp } from './httpServer.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from './tools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

loadMcpServerEnv();

export async function startStdioServer(): Promise<void> {
  warnIfDistStale(__dirname);
  const bridgePort = Number(process.env.STUDIO_BRIDGE_PORT || process.env.MCP_HTTP_PORT || 4110);
  const enableHttpBridgeRaw = String(process.env.MCP_STDIO_ENABLE_HTTP_BRIDGE || '').trim().toLowerCase();
  const enableHttpBridge = enableHttpBridgeRaw === '1' || enableHttpBridgeRaw === 'true';
  const bridge = new StudioWebSocketBridge(bridgePort);

  let httpServer: ReturnType<typeof createMcpHttpApp>['httpServer'] | null = null;
  let stopCleanup: (() => void) | null = null;
  let stopTunnelMonitor: (() => void) | null = null;

  if (enableHttpBridge) {
    const httpApp = createMcpHttpApp({ bridge });
    httpServer = httpApp.httpServer;
    stopCleanup = httpApp.stopCleanup;
    bridge.start(httpServer);

    httpServer.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.error(
          `[vectormotion-mcp] Port ${bridgePort} already in use (stdio continues without local HTTP/WS takeover): ${err.message}`
        );
        return;
      }
      console.error('[vectormotion-mcp] Non-fatal HTTP server error on stdio bridge:', err.message);
    });

    await new Promise<void>((resolve) => {
      const serverRef = httpServer!;
      const onListen = () => {
        serverRef.off('error', onErrOnce);
        console.error(
          `[vectormotion-mcp] Dual-mode HTTP + WebSocket bridge listening on http://127.0.0.1:${bridgePort}`
        );
        resolve();
      };
      const onErrOnce = () => {
        serverRef.off('listening', onListen);
        resolve();
      };
      serverRef.once('listening', onListen);
      serverRef.once('error', onErrOnce);
      serverRef.listen(bridgePort);
    });

    stopTunnelMonitor = startNgrokTunnelMonitor({
      port: bridgePort,
      intervalMs: 10_000,
      timeoutMs: 2_000,
      onUpdate: (result) => bridge.updateHealth(result),
    });
  } else {
    console.error(
      `[vectormotion-mcp] Stdio-only mode active (port ${bridgePort} left free; set MCP_STDIO_ENABLE_HTTP_BRIDGE=1 to enable dual-mode HTTP/WS bridge).`
    );
  }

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
    stopCleanup?.();
    stopTunnelMonitor?.();
    bridge.close();
    httpServer?.close();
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

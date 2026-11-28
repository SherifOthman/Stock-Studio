import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

export interface BridgeCommandResult<T = unknown> {
  ok: boolean;
  commandType: string;
  data?: T;
  error?: string;
  durationMs?: number;
}

interface PendingRequest {
  resolve: (result: BridgeCommandResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Lightweight WebSocket bridge matching src/adapters/bridgeAdapter.ts.
 * Forwards StudioCommandBus commands to the active VectorMotion Studio browser tab.
 */
export class StudioWebSocketBridge {
  private wss: WebSocketServer | null = null;
  private activeClient: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private port: number;

  constructor(port = Number(process.env.STUDIO_BRIDGE_PORT || 4110)) {
    this.port = port;
  }

  start(httpServer?: http.Server): void {
    if (this.wss) return;
    this.wss = httpServer
      ? new WebSocketServer({ server: httpServer })
      : new WebSocketServer({ port: this.port });

    this.wss.on('connection', (ws) => {
      this.activeClient = ws;
      console.error(`[studio-bridge] Browser tab connected on ws://localhost:${this.port}`);

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            kind?: string;
            requestId?: string;
            result?: BridgeCommandResult;
          };
          if (msg.kind === 'command_result' && msg.requestId) {
            const req = this.pending.get(msg.requestId);
            if (req) {
              clearTimeout(req.timer);
              this.pending.delete(msg.requestId);
              req.resolve(
                msg.result ?? {
                  ok: false,
                  commandType: 'unknown',
                  error: 'Empty response from Studio browser tab',
                }
              );
            }
          }
        } catch {
          // Ignore malformed packets
        }
      });

      ws.on('close', () => {
        if (this.activeClient === ws) {
          this.activeClient = null;
        }
      });

      ws.on('error', () => {
        if (this.activeClient === ws) {
          this.activeClient = null;
        }
      });
    });

    this.wss.on('error', (err) => {
      console.error(`[studio-bridge] WebSocket server error: ${err.message}`);
    });
  }

  isConnected(): boolean {
    return this.activeClient !== null && this.activeClient.readyState === WebSocket.OPEN;
  }

  executeCommand<T = unknown>(command: Record<string, unknown>, timeoutMs = 20_000): Promise<BridgeCommandResult<T>> {
    if (!this.activeClient || this.activeClient.readyState !== WebSocket.OPEN) {
      return Promise.resolve({
        ok: false,
        commandType: String(command.type ?? 'unknown'),
        error:
          `No VectorMotion Studio browser tab is connected on ws://localhost:${this.port}. ` +
          `Open the Studio web app in your browser (it auto-connects on localhost).`,
      });
    }

    const requestId = `mcp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({
          ok: false,
          commandType: String(command.type ?? 'unknown'),
          error: `Command "${String(command.type)}" timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve: resolve as (r: BridgeCommandResult) => void,
        reject,
        timer,
      });

      this.activeClient!.send(
        JSON.stringify({
          requestId,
          kind: 'execute_command',
          payload: command,
        })
      );
    });
  }

  close(): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(new Error('Bridge shutting down'));
      this.pending.delete(id);
    }
    this.wss?.close();
    this.wss = null;
    this.activeClient = null;
  }
}

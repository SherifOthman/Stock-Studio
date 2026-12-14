import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { ImageBridgeHealthPayload } from './healthMonitor.js';
import { openImageOutputFolderInOS, type ImageOutputBucket } from './outputPaths.js';
import type {
  ImageSessionStore,
  ImageSettings,
  ImageTabWorkflowStatus,
} from './sessionState.js';

export const MAX_IMAGE_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;

export interface ImageMcpActivityEvent {
  id: string;
  tool: string;
  status: 'running' | 'ok' | 'error';
  summary: string;
  durationMs?: number;
  timestamp: number;
}

/**
 * Isolated WebSocket bridge for VectorMotion Image Studio (`ws://localhost:4130`).
 * Completely separate from SVG Studio (4110) and Video Studio (4120).
 */
export class ImageStudioWebSocketBridge {
  private wss: WebSocketServer | null = null;
  private clients = new Set<WebSocket>();
  private aliveClients = new WeakMap<WebSocket, boolean>();
  private port: number;
  private sessionStore: ImageSessionStore;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private healthState: ImageBridgeHealthPayload = {
    wsConnected: false,
    tunnelActive: false,
    tunnelUrl: null,
    lastMcpRequestAt: null,
  };

  constructor(
    sessionStore: ImageSessionStore,
    port = Number(process.env.IMAGE_MCP_HTTP_PORT || 4130)
  ) {
    this.sessionStore = sessionStore;
    this.port = port;
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendTo(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore transient send errors
    }
  }

  getHealth(): ImageBridgeHealthPayload {
    return {
      wsConnected: this.isConnected(),
      tunnelActive: this.healthState.tunnelActive,
      tunnelUrl: this.healthState.tunnelUrl,
      lastMcpRequestAt: this.healthState.lastMcpRequestAt,
    };
  }

  updateHealth(patch: Partial<Omit<ImageBridgeHealthPayload, 'wsConnected'>>): void {
    const prev = this.healthState;
    const next: ImageBridgeHealthPayload = {
      wsConnected: this.isConnected(),
      tunnelActive: patch.tunnelActive !== undefined ? patch.tunnelActive : prev.tunnelActive,
      tunnelUrl: patch.tunnelUrl !== undefined ? patch.tunnelUrl : prev.tunnelUrl,
      lastMcpRequestAt:
        patch.lastMcpRequestAt !== undefined ? patch.lastMcpRequestAt : prev.lastMcpRequestAt,
    };
    const changed =
      next.wsConnected !== prev.wsConnected ||
      next.tunnelActive !== prev.tunnelActive ||
      next.tunnelUrl !== prev.tunnelUrl ||
      next.lastMcpRequestAt !== prev.lastMcpRequestAt;
    this.healthState = next;
    if (changed) this.broadcastHealth();
  }

  broadcastHealth(): void {
    this.broadcast({
      kind: 'image_bridge_status',
      wsConnected: this.isConnected(),
      tunnelActive: this.healthState.tunnelActive,
      tunnelUrl: this.healthState.tunnelUrl,
      lastMcpRequestAt: this.healthState.lastMcpRequestAt,
    });
  }

  broadcastMcpActivity(event: ImageMcpActivityEvent): void {
    this.broadcast({ kind: 'image_mcp_activity', event });
  }

  broadcastFollowAiHint(tabId: string, sceneTitle?: string): void {
    this.broadcast({
      kind: 'image_follow_ai',
      tabId,
      sceneTitle: sceneTitle || null,
      timestamp: Date.now(),
    });
  }

  broadcastShotsCaptured(tabId: string, count: number, artifactsDir: string): void {
    this.broadcast({
      kind: 'image_shots_ready',
      tabId,
      count,
      artifactsDir,
      timestamp: Date.now(),
    });
  }

  broadcastShotsAlertReady(count: number, unitLabel: 'shot' | 'file' = 'shot'): void {
    this.broadcast({
      kind: 'image_shots_alert_ready',
      count,
      unitLabel,
      timestamp: Date.now(),
    });
  }

  attach(server: http.Server): void {
    if (this.wss) return;
    this.wss = new WebSocketServer({
      server,
      maxPayload: MAX_IMAGE_WS_PAYLOAD_BYTES,
    });

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        if (this.aliveClients.get(client) === false) {
          this.clients.delete(client);
          try { client.terminate(); } catch { /* ignore */ }
          continue;
        }
        this.aliveClients.set(client, false);
        try { client.ping(); } catch { /* ignore */ }
      }
      this.broadcastHealth();
    }, 10_000);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();

    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      this.aliveClients.set(ws, true);
      ws.on('pong', () => { this.aliveClients.set(ws, true); });

      this.sendTo(ws, { kind: 'image_state_sync', snapshot: this.sessionStore.getSnapshot() });
      this.sendTo(ws, {
        kind: 'image_bridge_status',
        wsConnected: this.isConnected(),
        tunnelActive: this.healthState.tunnelActive,
        tunnelUrl: this.healthState.tunnelUrl,
        lastMcpRequestAt: this.healthState.lastMcpRequestAt,
      });
      this.broadcastHealth();

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            type?: string;
            tabId?: string;
            title?: string;
            status?: ImageTabWorkflowStatus;
            settings?: Partial<ImageSettings>;
            bucket?: ImageOutputBucket;
          };
          if (msg.type === 'ping') {
            this.aliveClients.set(ws, true);
            this.sendTo(ws, { kind: 'pong', ts: Date.now() });
            return;
          }
          if (msg.type === 'request_state_sync') {
            this.sendTo(ws, { kind: 'image_state_sync', snapshot: this.sessionStore.getSnapshot(msg.tabId) });
            return;
          }
          if (msg.type === 'update_settings' && msg.settings) {
            this.sessionStore.updateSettings(msg.settings, msg.tabId);
            return;
          }
          if (msg.type === 'create_tab') {
            this.sessionStore.createTab({ title: msg.title, settings: msg.settings, activate: true });
            return;
          }
          if (msg.type === 'switch_tab' && msg.tabId) {
            this.sessionStore.switchTab(msg.tabId);
            return;
          }
          if (msg.type === 'close_tab' && msg.tabId) {
            this.sessionStore.closeTab(msg.tabId);
            return;
          }
          if (msg.type === 'set_tab_status' && msg.tabId && msg.status) {
            this.sessionStore.setTabStatus(msg.status, msg.tabId);
            return;
          }
          if (msg.type === 'open_output_folder') {
            void openImageOutputFolderInOS(msg.bucket ?? 'root').then((res) => {
              this.sendTo(ws, { kind: 'image_open_folder_result', ...res });
            });
          }
        } catch {
          // ignore malformed messages
        }
      });

      const handleDisconnect = () => {
        this.clients.delete(ws);
        this.broadcastHealth();
      };
      ws.once('close', handleDisconnect);
      ws.once('error', handleDisconnect);
    });

    this.sessionStore.subscribe((snapshot) => {
      this.broadcast({ kind: 'image_state_sync', snapshot });
    });
  }

  isConnected(): boolean {
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  getClientCount(): number {
    let count = 0;
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) count++;
    }
    return count;
  }

  broadcast(payload: Record<string, unknown>): void {
    if (this.clients.size === 0) return;
    const raw = JSON.stringify(payload);
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(raw); } catch { /* ignore */ }
      }
    }
  }

  broadcastStateSync(): void {
    this.broadcast({ kind: 'image_state_sync', snapshot: this.sessionStore.getSnapshot() });
  }

  async close(): Promise<void> {
    this.clearHeartbeat();
    for (const ws of this.clients) {
      try { ws.close(1000, 'Image bridge closed'); } catch { /* ignore */ }
    }
    this.clients.clear();
    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
      this.wss = null;
    }
  }
}

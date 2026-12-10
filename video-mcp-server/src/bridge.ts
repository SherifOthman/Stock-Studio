import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { VideoBridgeHealthPayload } from './healthMonitor.js';
import { openVideoOutputFolderInOS, type VideoOutputBucket } from './outputPaths.js';
import type { VideoSessionStore, VideoSettings } from './sessionState.js';

export const MAX_VIDEO_WS_PAYLOAD_BYTES = 64 * 1024 * 1024; // 64 MB (ready for Milestone 3 4K binary frames)

/**
 * Isolated WebSocket bridge for VectorMotion Video Studio (`ws://localhost:4120`).
 * Completely separate from SVG Studio's port 4110 bridge.
 */
export class VideoStudioWebSocketBridge {
  private wss: WebSocketServer | null = null;
  private activeClient: WebSocket | null = null;
  private port: number;
  private sessionStore: VideoSessionStore;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private healthState: VideoBridgeHealthPayload = {
    wsConnected: false,
    tunnelActive: false,
    tunnelUrl: null,
    lastMcpRequestAt: null,
  };

  constructor(
    sessionStore: VideoSessionStore,
    port = Number(process.env.VIDEO_MCP_HTTP_PORT || 4120)
  ) {
    this.sessionStore = sessionStore;
    this.port = port;
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimeoutTimer) {
      clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
  }

  getHealth(): VideoBridgeHealthPayload {
    return {
      wsConnected: this.isConnected(),
      tunnelActive: this.healthState.tunnelActive,
      tunnelUrl: this.healthState.tunnelUrl,
      lastMcpRequestAt: this.healthState.lastMcpRequestAt,
    };
  }

  updateHealth(patch: Partial<Omit<VideoBridgeHealthPayload, 'wsConnected'>>): void {
    const prev = this.healthState;
    const next: VideoBridgeHealthPayload = {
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
    if (changed) {
      this.broadcastHealth();
    }
  }

  broadcastHealth(): void {
    this.broadcast({
      kind: 'video_bridge_status',
      wsConnected: this.isConnected(),
      tunnelActive: this.healthState.tunnelActive,
      tunnelUrl: this.healthState.tunnelUrl,
      lastMcpRequestAt: this.healthState.lastMcpRequestAt,
    });
  }

  broadcastStateSync(): void {
    this.broadcast({
      kind: 'video_state_sync',
      snapshot: this.sessionStore.getSnapshot(),
    });
  }

  private startHeartbeat(ws: WebSocket): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.activeClient !== ws || ws.readyState !== WebSocket.OPEN) {
        this.clearHeartbeat();
        return;
      }
      const hbId = `vhb_${Date.now().toString(36)}`;
      try {
        ws.send(JSON.stringify({ requestId: hbId, kind: 'ping' }));
      } catch {
        this.clearHeartbeat();
        return;
      }
      if (this.pongTimeoutTimer) clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = setTimeout(() => {
        if (this.activeClient === ws) {
          console.error('[vectormotion-video] Heartbeat pong timeout; closing stale socket.');
          this.activeClient = null;
          this.healthState.wsConnected = false;
          this.clearHeartbeat();
          try {
            ws.terminate();
          } catch {
            // no-op
          }
        }
      }, 15_000);
    }, 10_000);
  }

  start(httpServer?: http.Server): void {
    if (this.wss) return;
    this.wss = httpServer
      ? new WebSocketServer({ server: httpServer, maxPayload: MAX_VIDEO_WS_PAYLOAD_BYTES })
      : new WebSocketServer({ port: this.port, maxPayload: MAX_VIDEO_WS_PAYLOAD_BYTES });

    this.wss.on('connection', (ws) => {
      this.activeClient = ws;
      this.healthState.wsConnected = true;
      this.startHeartbeat(ws);
      this.broadcastHealth();
      this.broadcastStateSync();
      console.error(`[vectormotion-video] Browser connected on ws://localhost:${this.port}`);

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            kind?: string;
            bucket?: VideoOutputBucket;
            settings?: Partial<VideoSettings>;
            scene?: {
              sceneId?: string;
              title?: string;
              engine?: '3d-webgl' | '2d-canvas';
              code?: string;
              description?: string;
            };
          };

          if (msg.kind === 'pong') {
            if (this.pongTimeoutTimer) {
              clearTimeout(this.pongTimeoutTimer);
              this.pongTimeoutTimer = null;
            }
            return;
          }

          if (msg.kind === 'video_request_sync') {
            this.broadcastStateSync();
            return;
          }

          if (msg.kind === 'video_update_settings' && msg.settings) {
            this.sessionStore.updateSettings(msg.settings);
            this.broadcastStateSync();
            return;
          }

          if (
            msg.kind === 'video_set_scene' &&
            msg.scene &&
            typeof msg.scene.title === 'string' &&
            (msg.scene.engine === '3d-webgl' || msg.scene.engine === '2d-canvas') &&
            typeof msg.scene.code === 'string'
          ) {
            this.sessionStore.setScene({
              sceneId: msg.scene.sceneId,
              title: msg.scene.title,
              engine: msg.scene.engine,
              code: msg.scene.code,
              description: msg.scene.description,
            });
            this.broadcastStateSync();
            return;
          }

          if (msg.kind === 'open_video_output_folder') {
            const bucket: VideoOutputBucket =
              msg.bucket === 'drafts' || msg.bucket === 'exports' ? msg.bucket : 'root';
            void openVideoOutputFolderInOS(bucket).catch(() => {});
            return;
          }
        } catch {
          // Ignore malformed packets cleanly
        }
      });

      ws.on('close', () => {
        if (this.activeClient === ws) {
          this.activeClient = null;
          this.healthState.wsConnected = false;
          this.clearHeartbeat();
        }
      });

      ws.on('error', () => {
        if (this.activeClient === ws) {
          this.activeClient = null;
          this.healthState.wsConnected = false;
          this.clearHeartbeat();
        }
      });
    });

    this.wss.on('error', (err) => {
      console.error(`[vectormotion-video] WebSocket server error: ${err.message}`);
    });
  }

  isConnected(): boolean {
    return this.activeClient !== null && this.activeClient.readyState === WebSocket.OPEN;
  }

  broadcast(payload: Record<string, unknown>): void {
    if (!this.activeClient || this.activeClient.readyState !== WebSocket.OPEN) return;
    try {
      this.activeClient.send(JSON.stringify(payload));
    } catch {
      // Ignore transient send errors
    }
  }

  close(): void {
    this.clearHeartbeat();
    this.wss?.close();
    this.wss = null;
    this.activeClient = null;
  }
}

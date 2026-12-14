import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { VideoBridgeHealthPayload } from './healthMonitor.js';
import { openVideoOutputFolderInOS, type VideoOutputBucket } from './outputPaths.js';
import type {
  VideoSessionStore,
  VideoSettings,
  VideoTabWorkflowStatus,
} from './sessionState.js';

export const MAX_VIDEO_WS_PAYLOAD_BYTES = 64 * 1024 * 1024; // 64 MB (ready for Milestone 3 4K binary frames)

export interface VideoMcpActivityEvent {
  id: string;
  tool: string;
  status: 'running' | 'ok' | 'error';
  summary: string;
  durationMs?: number;
  timestamp: number;
}

/**
 * Isolated WebSocket bridge for VectorMotion Video Studio (`ws://localhost:4120`).
 * Completely separate from SVG Studio's port 4110 bridge.
 */
export class VideoStudioWebSocketBridge {
  private wss: WebSocketServer | null = null;
  private clients = new Set<WebSocket>();
  private aliveClients = new WeakMap<WebSocket, boolean>();
  private port: number;
  private sessionStore: VideoSessionStore;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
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
  }

  private sendTo(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore transient send errors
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

  broadcastMcpActivity(entry: VideoMcpActivityEvent): void {
    this.broadcast({
      kind: 'video_mcp_activity',
      entry,
    });
  }

  broadcastInspectionReady(payload: {
    count: number;
    folderPath: string;
    files: string[];
  }): void {
    this.broadcast({
      kind: 'video_inspection_ready',
      ...payload,
    });
  }

  broadcastInspectionAlertReady(count: number, unitLabel: 'shot' | 'file' = 'file'): void {
    this.broadcast({
      kind: 'video_inspection_alert_ready',
      count,
      unitLabel,
      timestamp: Date.now(),
    });
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.clients.size === 0) {
        this.clearHeartbeat();
        this.healthState.wsConnected = false;
        return;
      }
      const hbId = `vhb_${Date.now().toString(36)}`;
      for (const client of Array.from(this.clients)) {
        if (client.readyState !== WebSocket.OPEN) {
          this.clients.delete(client);
          continue;
        }
        if (this.aliveClients.get(client) === false) {
          console.error('[vectormotion-video] Heartbeat pong timeout; closing stale socket.');
          this.clients.delete(client);
          try {
            client.terminate();
          } catch {
            // no-op
          }
          continue;
        }
        this.aliveClients.set(client, false);
        try {
          client.send(JSON.stringify({ requestId: hbId, kind: 'ping' }));
        } catch {
          this.clients.delete(client);
        }
      }
      if (this.clients.size === 0) {
        this.healthState.wsConnected = false;
        this.clearHeartbeat();
      }
    }, 15_000);
  }

  start(httpServer?: http.Server): void {
    if (this.wss) return;
    this.wss = httpServer
      ? new WebSocketServer({ server: httpServer, maxPayload: MAX_VIDEO_WS_PAYLOAD_BYTES })
      : new WebSocketServer({ port: this.port, maxPayload: MAX_VIDEO_WS_PAYLOAD_BYTES });

    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      this.aliveClients.set(ws, true);
      this.healthState.wsConnected = true;
      this.ensureHeartbeat();
      this.sendTo(ws, {
        kind: 'video_bridge_status',
        wsConnected: true,
        tunnelActive: this.healthState.tunnelActive,
        tunnelUrl: this.healthState.tunnelUrl,
        lastMcpRequestAt: this.healthState.lastMcpRequestAt,
      });
      this.sendTo(ws, {
        kind: 'video_state_sync',
        snapshot: this.sessionStore.getSnapshot(),
      });
      console.error(
        `[vectormotion-video] Browser connected on ws://localhost:${this.port} (${this.clients.size} active)`
      );

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            kind?: string;
            bucket?: VideoOutputBucket;
            tabId?: string;
            title?: string;
            status?: VideoTabWorkflowStatus;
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
            this.aliveClients.set(ws, true);
            return;
          }

          if (msg.kind === 'video_request_sync') {
            this.sendTo(ws, {
              kind: 'video_state_sync',
              snapshot: this.sessionStore.getSnapshot(),
            });
            return;
          }

          if (msg.kind === 'video_create_tab') {
            this.sessionStore.createTab({
              tabId: msg.tabId,
              title: msg.title,
              settings: msg.settings,
              switchTo: true,
            });
            this.broadcastStateSync();
            return;
          }

          if (msg.kind === 'video_switch_tab' && typeof msg.tabId === 'string') {
            this.sessionStore.switchTab(msg.tabId);
            this.broadcastStateSync();
            return;
          }

          if (msg.kind === 'video_close_tab' && typeof msg.tabId === 'string') {
            this.sessionStore.closeTab(msg.tabId);
            this.broadcastStateSync();
            return;
          }

          if (
            msg.kind === 'video_set_tab_status' &&
            (msg.status === 'in_progress' ||
              msg.status === 'ready' ||
              msg.status === 'queued' ||
              msg.status === 'rendering')
          ) {
            this.sessionStore.setTabStatus(msg.status, msg.tabId);
            this.broadcastStateSync();
            return;
          }

          if (msg.kind === 'video_update_settings' && msg.settings) {
            this.sessionStore.updateSettings(msg.settings, msg.tabId);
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
            this.sessionStore.setScene(
              {
                sceneId: msg.scene.sceneId,
                title: msg.scene.title,
                engine: msg.scene.engine,
                code: msg.scene.code,
                description: msg.scene.description,
              },
              msg.tabId
            );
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
        this.clients.delete(ws);
        if (!this.isConnected()) {
          this.healthState.wsConnected = false;
          this.clearHeartbeat();
        }
      });

      ws.on('error', () => {
        this.clients.delete(ws);
        if (!this.isConnected()) {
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
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  broadcast(payload: Record<string, unknown>): void {
    if (this.clients.size === 0) return;
    const serialized = JSON.stringify(payload);
    for (const client of Array.from(this.clients)) {
      if (client.readyState !== WebSocket.OPEN) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.send(serialized);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  close(): void {
    this.clearHeartbeat();
    for (const client of Array.from(this.clients)) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this.wss?.close();
    this.wss = null;
  }
}

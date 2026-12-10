import type {
  VideoBridgeConnectionStatus,
  VideoBridgeHealthStatus,
  VideoEngineMode,
  VideoSessionSnapshot,
  VideoSettings,
} from './types';

type StatusListener = (status: VideoBridgeConnectionStatus, detail?: string) => void;
type HealthListener = (health: VideoBridgeHealthStatus) => void;
type StateSyncListener = (snapshot: VideoSessionSnapshot) => void;

const DEFAULT_VIDEO_BRIDGE_HEALTH: VideoBridgeHealthStatus = {
  wsConnected: false,
  tunnelActive: false,
  tunnelUrl: null,
  lastMcpRequestAt: null,
};

interface VideoBridgeIncomingMessage {
  kind: 'ping' | 'video_bridge_status' | 'video_state_sync';
  requestId?: string;
  wsConnected?: boolean;
  tunnelActive?: boolean;
  tunnelUrl?: string | null;
  lastMcpRequestAt?: number | null;
  snapshot?: VideoSessionSnapshot;
}

/**
 * Isolated WebSocket + loopback HTTP bridge client for `vectormotion-video` (port 4120).
 * Never touches SVG Studio's port 4110 bridge.
 */
export class VideoBridgeAdapter {
  private url: string;
  private ws: WebSocket | null = null;
  private status: VideoBridgeConnectionStatus = 'disconnected';
  private health: VideoBridgeHealthStatus = { ...DEFAULT_VIDEO_BRIDGE_HEALTH };
  private statusListeners = new Set<StatusListener>();
  private healthListeners = new Set<HealthListener>();
  private stateSyncListeners = new Set<StateSyncListener>();
  private autoRetryEnabled = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;

  constructor(url = 'ws://localhost:4120') {
    this.url = url;
  }

  static isLocalHost(): boolean {
    if (typeof window === 'undefined') return false;
    const host = window.location.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  }

  getUrl(): string {
    return this.url;
  }

  getHttpBaseUrl(): string {
    try {
      const parsed = new URL(this.url);
      return `http://${parsed.host}`;
    } catch {
      return 'http://127.0.0.1:4120';
    }
  }

  getStatus(): VideoBridgeConnectionStatus {
    return this.status;
  }

  getHealth(): VideoBridgeHealthStatus {
    return { ...this.health };
  }

  isConnected(): boolean {
    return this.status === 'connected' && this.ws?.readyState === WebSocket.OPEN;
  }

  subscribeStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  subscribeHealth(listener: HealthListener): () => void {
    this.healthListeners.add(listener);
    return () => this.healthListeners.delete(listener);
  }

  subscribeStateSync(listener: StateSyncListener): () => void {
    this.stateSyncListeners.add(listener);
    return () => this.stateSyncListeners.delete(listener);
  }

  private updateStatus(next: VideoBridgeConnectionStatus, detail?: string): void {
    this.status = next;
    for (const listener of this.statusListeners) {
      listener(next, detail);
    }
  }

  private updateHealth(next: VideoBridgeHealthStatus): void {
    this.health = { ...next };
    for (const listener of this.healthListeners) {
      listener(this.health);
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleQuietReconnect(): void {
    if (!this.autoRetryEnabled || this.retryTimer !== null) return;
    const step = Math.min(this.retryAttempt, 5);
    const delayMs = Math.min(25_000, 3500 * Math.pow(1.6, step));
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.autoRetryEnabled && !this.isConnected()) {
        this.connect(undefined, { silent: true });
      }
    }, delayMs);
  }

  startAutoConnect(): void {
    if (!VideoBridgeAdapter.isLocalHost()) return;
    this.autoRetryEnabled = true;
    this.retryAttempt = 0;
    this.connect(undefined, { silent: true });
  }

  connect(customUrl?: string, options?: { silent?: boolean }): void {
    if (customUrl) this.url = customUrl;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.clearRetryTimer();
    const silent = options?.silent ?? false;
    if (!silent) {
      this.autoRetryEnabled = VideoBridgeAdapter.isLocalHost();
      this.retryAttempt = 0;
    }

    this.updateStatus('connecting', `Connecting to ${this.url}`);

    try {
      const socket = new WebSocket(this.url);
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket) return;
        this.retryAttempt = 0;
        this.clearRetryTimer();
        this.updateStatus('connected', 'Video MCP Companion Active');
        this.updateHealth({ ...this.health, wsConnected: true });
        socket.send(JSON.stringify({ kind: 'video_request_sync' }));
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as VideoBridgeIncomingMessage;
          if (msg.kind === 'ping') {
            socket.send(JSON.stringify({ requestId: msg.requestId, kind: 'pong' }));
            return;
          }
          if (msg.kind === 'video_bridge_status') {
            this.updateHealth({
              wsConnected: Boolean(msg.wsConnected ?? true),
              tunnelActive: Boolean(msg.tunnelActive),
              tunnelUrl: typeof msg.tunnelUrl === 'string' ? msg.tunnelUrl : null,
              lastMcpRequestAt:
                typeof msg.lastMcpRequestAt === 'number' ? msg.lastMcpRequestAt : null,
            });
            return;
          }
          if (msg.kind === 'video_state_sync' && msg.snapshot) {
            for (const listener of this.stateSyncListeners) {
              listener(msg.snapshot);
            }
          }
        } catch {
          // Ignore malformed bridge packets cleanly
        }
      };

      socket.onerror = () => {
        if (this.ws !== socket) return;
        this.updateHealth({ ...this.health, wsConnected: false, tunnelActive: false });
        this.updateStatus(
          silent ? 'disconnected' : 'error',
          silent ? 'Video MCP offline (port 4120)' : `Video MCP not running on ${this.url}`
        );
      };

      socket.onclose = () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.updateHealth({ ...this.health, wsConnected: false, tunnelActive: false });
        if (this.status !== 'error') {
          this.updateStatus('disconnected');
        }
        this.scheduleQuietReconnect();
      };
    } catch {
      this.updateHealth({ ...DEFAULT_VIDEO_BRIDGE_HEALTH });
      this.updateStatus('disconnected', 'Video MCP offline (port 4120)');
    }
  }

  disconnect(): void {
    this.autoRetryEnabled = false;
    this.clearRetryTimer();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.updateHealth({ ...DEFAULT_VIDEO_BRIDGE_HEALTH });
    this.updateStatus('disconnected');
  }

  syncSettings(settings: Partial<VideoSettings>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ kind: 'video_update_settings', settings }));
      } catch {
        // ignore transient errors
      }
    }
  }

  syncScene(scene: {
    sceneId: string;
    title: string;
    engine: VideoEngineMode;
    code: string;
    description?: string;
  }): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ kind: 'video_set_scene', scene }));
      } catch {
        // ignore transient errors
      }
    }
  }

  private async postLocalAction<T = Record<string, unknown>>(
    endpoint: string,
    body: Record<string, unknown> = {}
  ): Promise<{ ok: boolean; data?: T; error?: string }> {
    try {
      const res = await fetch(`${this.getHttpBaseUrl()}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string };
      if (!res.ok || json.ok === false) {
        return { ok: false, error: json.error || `Request failed (${res.status})` };
      }
      return { ok: true, data: json };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? `Video MCP offline (port 4120): ${err.message}`
            : 'Video MCP offline (port 4120)',
      };
    }
  }

  async triggerRender(tier: 'draft' | 'final'): Promise<{ ok: boolean; error?: string }> {
    return this.postLocalAction('/render/start', { tier });
  }

  async cancelRender(): Promise<{ ok: boolean; error?: string }> {
    return this.postLocalAction('/render/cancel', {});
  }

  async triggerAudit(): Promise<{ ok: boolean; error?: string }> {
    return this.postLocalAction('/audit/run', {});
  }

  async getCatalog(): Promise<{
    ok: boolean;
    entries: Array<import('./types').VideoCatalogEntry>;
    catalogPath?: string;
    error?: string;
  }> {
    try {
      const res = await fetch(`${this.getHttpBaseUrl()}/catalog`);
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        entries?: Array<import('./types').VideoCatalogEntry>;
        catalogPath?: string;
        error?: string;
      };
      if (!res.ok || json.ok === false) {
        return { ok: false, entries: [], error: json.error || `Request failed (${res.status})` };
      }
      return {
        ok: true,
        entries: Array.isArray(json.entries) ? json.entries : [],
        catalogPath: json.catalogPath,
      };
    } catch (err) {
      return {
        ok: false,
        entries: [],
        error:
          err instanceof Error
            ? `Video MCP offline (port 4120): ${err.message}`
            : 'Video MCP offline (port 4120)',
      };
    }
  }

  async deleteCatalogEntry(id: string): Promise<{ ok: boolean; count?: number; error?: string }> {
    try {
      const res = await fetch(`${this.getHttpBaseUrl()}/catalog/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        count?: number;
        error?: string;
      };
      if (!res.ok || json.ok === false) {
        return { ok: false, error: json.error || `Delete failed (${res.status})` };
      }
      return { ok: true, count: json.count };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? `Video MCP offline (port 4120): ${err.message}`
            : 'Video MCP offline (port 4120)',
      };
    }
  }

  async openOutputFolder(
    bucket: 'root' | 'drafts' | 'exports' = 'root'
  ): Promise<{ ok: boolean; error?: string }> {
    const res = await this.postLocalAction('/open-output-folder', { bucket });
    if (res.ok) return { ok: true };

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ kind: 'open_video_output_folder', bucket }));
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    return { ok: false, error: 'Video MCP Bridge is offline (port 4120)' };
  }
}

export const defaultVideoBridgeAdapter = new VideoBridgeAdapter();

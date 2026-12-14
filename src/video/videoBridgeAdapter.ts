import type {
  VideoBridgeConnectionStatus,
  VideoBridgeHealthStatus,
  VideoEngineMode,
  VideoInspectionBanner,
  VideoMcpActivityEntry,
  VideoSessionSnapshot,
  VideoSettings,
  VideoTabWorkflowStatus,
} from './types';

type StatusListener = (status: VideoBridgeConnectionStatus, detail?: string) => void;
type HealthListener = (health: VideoBridgeHealthStatus) => void;
type StateSyncListener = (snapshot: VideoSessionSnapshot) => void;
type McpActivityListener = (entry: VideoMcpActivityEntry) => void;
type InspectionReadyListener = (banner: VideoInspectionBanner) => void;
type InspectionAlertReadyListener = (payload: { count: number; unitLabel: 'shot' | 'file' }) => void;

const DEFAULT_VIDEO_BRIDGE_HEALTH: VideoBridgeHealthStatus = {
  wsConnected: false,
  tunnelActive: false,
  tunnelUrl: null,
  lastMcpRequestAt: null,
};

interface VideoBridgeIncomingMessage {
  kind:
    | 'ping'
    | 'video_bridge_status'
    | 'video_state_sync'
    | 'video_mcp_activity'
    | 'video_inspection_ready'
    | 'video_inspection_alert_ready';
  requestId?: string;
  wsConnected?: boolean;
  tunnelActive?: boolean;
  tunnelUrl?: string | null;
  lastMcpRequestAt?: number | null;
  snapshot?: VideoSessionSnapshot;
  entry?: VideoMcpActivityEntry;
  count?: number;
  unitLabel?: 'shot' | 'file';
  folderPath?: string;
  files?: string[];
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
  private mcpActivityListeners = new Set<McpActivityListener>();
  private inspectionReadyListeners = new Set<InspectionReadyListener>();
  private inspectionAlertReadyListeners = new Set<InspectionAlertReadyListener>();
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

  subscribeMcpActivity(listener: McpActivityListener): () => void {
    this.mcpActivityListeners.add(listener);
    return () => this.mcpActivityListeners.delete(listener);
  }

  subscribeInspectionReady(listener: InspectionReadyListener): () => void {
    this.inspectionReadyListeners.add(listener);
    return () => this.inspectionReadyListeners.delete(listener);
  }

  subscribeInspectionAlertReady(listener: InspectionAlertReadyListener): () => void {
    this.inspectionAlertReadyListeners.add(listener);
    return () => this.inspectionAlertReadyListeners.delete(listener);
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
            return;
          }
          if (msg.kind === 'video_mcp_activity' && msg.entry) {
            for (const listener of this.mcpActivityListeners) {
              listener(msg.entry);
            }
            return;
          }
          if (msg.kind === 'video_inspection_ready' && typeof msg.count === 'number') {
            const banner: VideoInspectionBanner = {
              count: msg.count,
              folderPath: typeof msg.folderPath === 'string' ? msg.folderPath : '',
              files: Array.isArray(msg.files) ? msg.files : [],
            };
            for (const listener of this.inspectionReadyListeners) {
              listener(banner);
            }
            return;
          }
          if (msg.kind === 'video_inspection_alert_ready' && typeof msg.count === 'number' && msg.count > 0) {
            const payload = {
              count: msg.count,
              unitLabel: (msg.unitLabel === 'shot' ? 'shot' : 'file') as 'shot' | 'file',
            };
            for (const listener of this.inspectionAlertReadyListeners) {
              listener(payload);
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

  syncSettings(settings: Partial<VideoSettings>, tabId?: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ kind: 'video_update_settings', settings, tabId }));
      } catch {
        // ignore transient errors
      }
    }
  }

  syncScene(
    scene: {
      sceneId: string;
      title: string;
      engine: VideoEngineMode;
      code: string;
      description?: string;
    },
    tabId?: string
  ): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ kind: 'video_set_scene', scene, tabId }));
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

  async triggerRender(
    tier: 'draft' | 'final',
    tabId?: string
  ): Promise<{ ok: boolean; jobId?: string; snapshot?: VideoSessionSnapshot; error?: string }> {
    const res = await this.postLocalAction<{ jobId?: string; snapshot?: VideoSessionSnapshot }>(
      '/render/start',
      { tier, tabId }
    );
    return res.ok
      ? { ok: true, jobId: res.data?.jobId, snapshot: res.data?.snapshot }
      : { ok: false, error: res.error };
  }

  async enqueueExports(opts: {
    tabIds?: string[];
    tabId?: string;
    queueReady?: boolean;
    onlyReady?: boolean;
  }): Promise<{ ok: boolean; queuedCount?: number; snapshot?: VideoSessionSnapshot; error?: string }> {
    const res = await this.postLocalAction<{
      queuedCount?: number;
      snapshot?: VideoSessionSnapshot;
    }>('/render/queue', opts);
    return res.ok
      ? { ok: true, queuedCount: res.data?.queuedCount, snapshot: res.data?.snapshot }
      : { ok: false, error: res.error };
  }

  async cancelRender(opts?: {
    jobId?: string;
    tier?: 'draft' | 'final';
    tabId?: string;
  }): Promise<{ ok: boolean; snapshot?: VideoSessionSnapshot; error?: string }> {
    const res = await this.postLocalAction<{ snapshot?: VideoSessionSnapshot }>(
      '/render/cancel',
      opts ?? {}
    );
    return res.ok
      ? { ok: true, snapshot: res.data?.snapshot }
      : { ok: false, error: res.error };
  }

  async pauseRender(): Promise<{
    ok: boolean;
    paused?: boolean;
    message?: string;
    snapshot?: VideoSessionSnapshot;
    error?: string;
  }> {
    const res = await this.postLocalAction<{
      paused?: boolean;
      message?: string;
      snapshot?: VideoSessionSnapshot;
    }>('/render/pause', {});
    return res.ok
      ? {
          ok: true,
          paused: res.data?.paused,
          message: res.data?.message,
          snapshot: res.data?.snapshot,
        }
      : { ok: false, error: res.error };
  }

  async resumeRender(): Promise<{
    ok: boolean;
    paused?: boolean;
    message?: string;
    snapshot?: VideoSessionSnapshot;
    error?: string;
  }> {
    const res = await this.postLocalAction<{
      paused?: boolean;
      message?: string;
      snapshot?: VideoSessionSnapshot;
    }>('/render/resume', {});
    return res.ok
      ? {
          ok: true,
          paused: res.data?.paused,
          message: res.data?.message,
          snapshot: res.data?.snapshot,
        }
      : { ok: false, error: res.error };
  }

  async uploadCatalogThumbnail(
    id: string,
    dataUrl: string
  ): Promise<{ ok: boolean; thumbnailUrl?: string | null }> {
    const res = await this.postLocalAction<{ thumbnailUrl?: string | null }>(
      '/catalog/thumbnail',
      { id, dataUrl }
    );
    return { ok: res.ok, thumbnailUrl: res.data?.thumbnailUrl ?? null };
  }

  async exportCatalogBackup(): Promise<{
    ok: boolean;
    bundle?: { version: number; exportedAt: string; entries: unknown[] };
    error?: string;
  }> {
    try {
      const res = await fetch(`${this.getHttpBaseUrl()}/catalog/export`);
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const bundle = (await res.json()) as {
        version: number;
        exportedAt: string;
        entries: unknown[];
      };
      return { ok: true, bundle };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async importCatalogBackup(bundle: {
    entries: unknown[];
  }): Promise<{ ok: boolean; importedCount?: number; totalCount?: number; error?: string }> {
    const res = await this.postLocalAction<{ importedCount?: number; totalCount?: number }>(
      '/catalog/import',
      bundle
    );
    return res.ok
      ? {
          ok: true,
          importedCount: res.data?.importedCount,
          totalCount: res.data?.totalCount,
        }
      : { ok: false, error: res.error };
  }

  async setWakeLockEnabled(enabled: boolean): Promise<{
    ok: boolean;
    keepAwakeEnabled?: boolean;
    wakeLockActive?: boolean;
    error?: string;
  }> {
    const res = await this.postLocalAction<{
      keepAwakeEnabled?: boolean;
      wakeLockActive?: boolean;
    }>('/render/wake-lock', { enabled });
    return res.ok
      ? {
          ok: true,
          keepAwakeEnabled: res.data?.keepAwakeEnabled,
          wakeLockActive: res.data?.wakeLockActive,
        }
      : { ok: false, error: res.error };
  }

  async chooseExportsFolder(): Promise<{
    ok: boolean;
    selected?: boolean;
    exportsDir?: string;
    error?: string;
  }> {
    const res = await this.postLocalAction<{
      selected?: boolean;
      exportsDir?: string;
    }>('/choose-exports-folder', {});
    return res.ok
      ? { ok: true, selected: res.data?.selected, exportsDir: res.data?.exportsDir }
      : { ok: false, error: res.error };
  }

  async createTab(title?: string): Promise<{ ok: boolean; snapshot?: VideoSessionSnapshot; error?: string }> {
    const res = await this.postLocalAction<{ snapshot?: VideoSessionSnapshot }>('/tabs/create', { title });
    if (res.ok) return { ok: true, snapshot: res.data?.snapshot };
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ kind: 'video_create_tab', title }));
      return { ok: true };
    }
    return { ok: false, error: res.error };
  }

  async switchTab(tabId: string): Promise<{ ok: boolean; snapshot?: VideoSessionSnapshot; error?: string }> {
    const res = await this.postLocalAction<{ snapshot?: VideoSessionSnapshot }>('/tabs/switch', { tabId });
    if (res.ok) return { ok: true, snapshot: res.data?.snapshot };
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ kind: 'video_switch_tab', tabId }));
      return { ok: true };
    }
    return { ok: false, error: res.error };
  }

  async closeTab(tabId: string): Promise<{ ok: boolean; snapshot?: VideoSessionSnapshot; error?: string }> {
    const res = await this.postLocalAction<{ snapshot?: VideoSessionSnapshot }>('/tabs/close', { tabId });
    if (res.ok) return { ok: true, snapshot: res.data?.snapshot };
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ kind: 'video_close_tab', tabId }));
      return { ok: true };
    }
    return { ok: false, error: res.error };
  }

  async setTabStatus(
    status: VideoTabWorkflowStatus,
    tabId?: string
  ): Promise<{ ok: boolean; snapshot?: VideoSessionSnapshot; error?: string }> {
    const res = await this.postLocalAction<{ snapshot?: VideoSessionSnapshot }>('/tabs/status', {
      status,
      tabId,
    });
    if (res.ok) return { ok: true, snapshot: res.data?.snapshot };
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ kind: 'video_set_tab_status', status, tabId }));
      return { ok: true };
    }
    return { ok: false, error: res.error };
  }

  async loadCatalogEntry(opts: {
    id: string;
    tabId?: string;
    newTab?: boolean;
  }): Promise<{
    ok: boolean;
    tabId?: string;
    snapshot?: VideoSessionSnapshot;
    localEntry?: import('./types').VideoCatalogEntry;
    localCode?: string;
    error?: string;
  }> {
    const res = await this.postLocalAction<{ tabId?: string; snapshot?: VideoSessionSnapshot }>(
      '/catalog/load',
      opts
    );
    if (res.ok) {
      return { ok: true, tabId: res.data?.tabId, snapshot: res.data?.snapshot };
    }
    try {
      const localRes = await fetch(`/api/local-catalog/load?studio=video&id=${encodeURIComponent(opts.id)}`);
      const localJson = (await localRes.json().catch(() => ({}))) as {
        ok?: boolean;
        entry?: import('./types').VideoCatalogEntry;
        code?: string;
        error?: string;
      };
      if (localRes.ok && localJson.ok && localJson.entry && localJson.code) {
        return { ok: true, localEntry: localJson.entry, localCode: localJson.code };
      }
      return { ok: false, error: localJson.error || res.error };
    } catch {
      return { ok: false, error: res.error };
    }
  }

  async triggerAudit(tabId?: string): Promise<{ ok: boolean; error?: string }> {
    return this.postLocalAction('/audit/run', { tabId });
  }

  async getCatalog(): Promise<{
    ok: boolean;
    entries: Array<import('./types').VideoCatalogEntry>;
    catalogPath?: string;
    error?: string;
  }> {
    let liveEntries: Array<import('./types').VideoCatalogEntry> | null = null;
    let livePath: string | undefined;
    try {
      const res = await fetch(`${this.getHttpBaseUrl()}/catalog`);
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        entries?: Array<import('./types').VideoCatalogEntry>;
        catalogPath?: string;
        error?: string;
      };
      if (res.ok && json.ok !== false && Array.isArray(json.entries) && json.entries.length > 0) {
        return { ok: true, entries: json.entries, catalogPath: json.catalogPath };
      }
      if (res.ok && json.ok !== false) {
        liveEntries = Array.isArray(json.entries) ? json.entries : [];
        livePath = json.catalogPath;
      }
    } catch {
      // Fallback seamlessly to local Vite catalog API when MCP server is offline
    }

    try {
      const localRes = await fetch('/api/local-catalog/video');
      if (localRes.ok) {
        const localJson = (await localRes.json().catch(() => ({}))) as {
          ok?: boolean;
          entries?: Array<import('./types').VideoCatalogEntry>;
          catalogPath?: string;
        };
        if (localJson.ok && Array.isArray(localJson.entries)) {
          return {
            ok: true,
            entries: localJson.entries,
            catalogPath: localJson.catalogPath ?? livePath,
          };
        }
      }
    } catch {
      // ignore if dev server unavailable
    }

    if (liveEntries !== null) {
      return { ok: true, entries: liveEntries, catalogPath: livePath };
    }
    return {
      ok: false,
      entries: [],
      error: 'Unable to load local Video Catalog.',
    };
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
      if (res.ok && json.ok !== false) {
        return { ok: true, count: json.count };
      }
    } catch {
      // Fall through to local Vite catalog delete
    }
    try {
      const localRes = await fetch(`/api/local-catalog/video?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const localJson = (await localRes.json().catch(() => ({}))) as {
        ok?: boolean;
        count?: number;
        error?: string;
      };
      if (localRes.ok && localJson.ok) {
        return { ok: true, count: localJson.count };
      }
      return { ok: false, error: localJson.error || `Delete failed (${localRes.status})` };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to delete catalog entry',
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

    if (bucket === 'exports' || bucket === 'root') {
      try {
        const localRes = await fetch('/api/local-catalog/open-exports?studio=video', { method: 'POST' });
        if (localRes.ok) return { ok: true };
      } catch { /* ignore */ }
    }

    return { ok: false, error: 'Video MCP Bridge is offline (port 4120)' };
  }
}

export const defaultVideoBridgeAdapter = new VideoBridgeAdapter();

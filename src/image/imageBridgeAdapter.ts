import type {
  ImageBridgeConnectionStatus,
  ImageBridgeHealthStatus,
  ImageCatalogEntry,
  ImageInspectionBanner,
  ImageMcpActivityEntry,
  ImageSessionSnapshot,
  ImageSettings,
  ImageTabWorkflowStatus,
} from './types';

type StatusListener = (status: ImageBridgeConnectionStatus, detail?: string) => void;
type HealthListener = (health: ImageBridgeHealthStatus) => void;
type StateSyncListener = (snapshot: ImageSessionSnapshot) => void;
type McpActivityListener = (entry: ImageMcpActivityEntry) => void;
type ShotsReadyListener = (banner: ImageInspectionBanner) => void;
type ShotsAlertReadyListener = (payload: { count: number; unitLabel: 'shot' | 'file' }) => void;

const DEFAULT_HEALTH: ImageBridgeHealthStatus = {
  wsConnected: false,
  tunnelActive: false,
  tunnelUrl: null,
  lastMcpRequestAt: null,
};

interface IncomingBridgeMessage {
  kind:
    | 'pong'
    | 'image_bridge_status'
    | 'image_state_sync'
    | 'image_mcp_activity'
    | 'image_shots_ready'
    | 'image_shots_alert_ready';
  wsConnected?: boolean;
  tunnelActive?: boolean;
  tunnelUrl?: string | null;
  lastMcpRequestAt?: number | null;
  snapshot?: ImageSessionSnapshot;
  event?: ImageMcpActivityEntry;
  count?: number;
  unitLabel?: 'shot' | 'file';
  artifactsDir?: string;
}

/**
 * Isolated WebSocket + HTTP loopback client for `vectormotion-image` (Port 4130).
 * Completely separate from SVG (4110) and Video (4120).
 */
export class ImageBridgeAdapter {
  private url: string;
  private ws: WebSocket | null = null;
  private status: ImageBridgeConnectionStatus = 'disconnected';
  private health: ImageBridgeHealthStatus = { ...DEFAULT_HEALTH };
  private statusListeners = new Set<StatusListener>();
  private healthListeners = new Set<HealthListener>();
  private stateSyncListeners = new Set<StateSyncListener>();
  private mcpActivityListeners = new Set<McpActivityListener>();
  private shotsReadyListeners = new Set<ShotsReadyListener>();
  private shotsAlertReadyListeners = new Set<ShotsAlertReadyListener>();
  private autoRetryEnabled = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;

  constructor(url = 'ws://localhost:4130') {
    this.url = url;
  }

  getUrl(): string {
    return this.url;
  }

  getHttpBaseUrl(): string {
    try {
      const parsed = new URL(this.url);
      return `http://${parsed.host}`;
    } catch {
      return 'http://127.0.0.1:4130';
    }
  }

  getStatus(): ImageBridgeConnectionStatus {
    return this.status;
  }

  getHealth(): ImageBridgeHealthStatus {
    return { ...this.health };
  }

  isConnected(): boolean {
    return this.status === 'connected' && this.ws?.readyState === WebSocket.OPEN;
  }

  subscribeStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  subscribeHealth(fn: HealthListener): () => void {
    this.healthListeners.add(fn);
    return () => this.healthListeners.delete(fn);
  }

  subscribeStateSync(fn: StateSyncListener): () => void {
    this.stateSyncListeners.add(fn);
    return () => this.stateSyncListeners.delete(fn);
  }

  subscribeMcpActivity(fn: McpActivityListener): () => void {
    this.mcpActivityListeners.add(fn);
    return () => this.mcpActivityListeners.delete(fn);
  }

  subscribeShotsReady(fn: ShotsReadyListener): () => void {
    this.shotsReadyListeners.add(fn);
    return () => this.shotsReadyListeners.delete(fn);
  }

  subscribeShotsAlertReady(fn: ShotsAlertReadyListener): () => void {
    this.shotsAlertReadyListeners.add(fn);
    return () => this.shotsAlertReadyListeners.delete(fn);
  }

  private setStatus(status: ImageBridgeConnectionStatus, detail?: string): void {
    this.status = status;
    for (const fn of this.statusListeners) fn(status, detail);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetry(): void {
    if (!this.autoRetryEnabled || this.retryTimer) return;
    const delay = Math.min(8000, 1200 + this.retryAttempt * 1200);
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.autoRetryEnabled) void this.connect({ retry: true }).catch(() => {});
    }, delay);
  }

  async connect(options?: { retry?: boolean }): Promise<void> {
    this.autoRetryEnabled = options?.retry ?? true;
    this.clearRetryTimer();
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.setStatus('connecting');
    await new Promise<void>((resolve, reject) => {
      try {
        const ws = new WebSocket(this.url);
        this.ws = ws;
        let settled = false;
        ws.onopen = () => {
          settled = true;
          this.retryAttempt = 0;
          this.setStatus('connected');
          this.send({ type: 'request_state_sync' });
          resolve();
        };
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as IncomingBridgeMessage;
            if (msg.kind === 'image_bridge_status') {
              this.health = {
                wsConnected: Boolean(msg.wsConnected),
                tunnelActive: Boolean(msg.tunnelActive),
                tunnelUrl: msg.tunnelUrl ?? null,
                lastMcpRequestAt: msg.lastMcpRequestAt ?? null,
              };
              for (const fn of this.healthListeners) fn({ ...this.health });
            } else if (msg.kind === 'image_state_sync' && msg.snapshot) {
              for (const fn of this.stateSyncListeners) fn(msg.snapshot);
            } else if (msg.kind === 'image_mcp_activity' && msg.event) {
              for (const fn of this.mcpActivityListeners) fn(msg.event);
            } else if (msg.kind === 'image_shots_ready') {
              for (const fn of this.shotsReadyListeners) {
                fn({ count: msg.count ?? 1, folderPath: msg.artifactsDir || '' });
              }
            } else if (msg.kind === 'image_shots_alert_ready' && typeof msg.count === 'number' && msg.count > 0) {
              const payload = {
                count: msg.count,
                unitLabel: (msg.unitLabel === 'file' ? 'file' : 'shot') as 'shot' | 'file',
              };
              for (const fn of this.shotsAlertReadyListeners) fn(payload);
            }
          } catch { /* ignore */ }
        };
        ws.onerror = () => {
          if (!settled) {
            settled = true;
            this.setStatus('error', 'Image MCP Server offline');
            this.scheduleRetry();
            reject(new Error('Image bridge error'));
          }
        };
        ws.onclose = () => {
          if (this.ws === ws) this.ws = null;
          this.health = { ...DEFAULT_HEALTH };
          for (const fn of this.healthListeners) fn({ ...this.health });
          this.setStatus('disconnected');
          this.scheduleRetry();
        };
      } catch (err) {
        this.setStatus('error', String(err));
        reject(err);
      }
    });
  }

  disconnect(): void {
    this.autoRetryEnabled = false;
    this.clearRetryTimer();
    if (this.ws) {
      try { this.ws.close(1000, 'Disconnected'); } catch { /* ignore */ }
      this.ws = null;
    }
    this.setStatus('disconnected');
  }

  send(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private async postJson<T = Record<string, unknown>>(route: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.getHttpBaseUrl()}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : '{}',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  private async getJson<T = Record<string, unknown>>(route: string): Promise<T> {
    const res = await fetch(`${this.getHttpBaseUrl()}${route}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  fetchState(tabId?: string) {
    return this.getJson<{ ok: boolean; snapshot: ImageSessionSnapshot }>(tabId ? `/state?tabId=${encodeURIComponent(tabId)}` : '/state');
  }
  updateSettings(patch: Partial<ImageSettings>, tabId?: string) {
    return this.postJson('/settings', { tabId, ...patch });
  }
  createTab(title?: string, settings?: Partial<ImageSettings>) {
    return this.postJson<{ ok: boolean; snapshot: ImageSessionSnapshot }>('/tabs/create', { title, settings, activate: true });
  }
  switchTab(tabId: string) {
    return this.postJson<{ ok: boolean; snapshot: ImageSessionSnapshot }>('/tabs/switch', { tabId });
  }
  closeTab(tabId: string) {
    return this.postJson<{ ok: boolean; snapshot: ImageSessionSnapshot }>('/tabs/close', { tabId });
  }
  setTabStatus(tabId: string, status: ImageTabWorkflowStatus) {
    return this.postJson<{ ok: boolean; snapshot: ImageSessionSnapshot }>('/tabs/status', { tabId, status });
  }
  startRender(params: { tier: 'draft' | 'final'; tabId?: string; settings?: Partial<ImageSettings>; outputDir?: string }) {
    return this.postJson('/render/start', params);
  }
  exportAllReady(outputDir?: string, onlyReady = true) {
    return this.postJson<{ ok: boolean; queuedCount: number }>('/render/export-all', { outputDir, onlyReady });
  }
  cancelRender(jobId?: string) {
    return this.postJson('/render/cancel', { jobId });
  }
  setWakeLockEnabled(enabled: boolean) {
    return this.postJson('/wakelock', { enabled });
  }
  runAudit(tabId?: string) {
    return this.postJson('/audit', { tabId });
  }
  async openOutputFolder(bucket: 'root' | 'drafts' | 'exports') {
    try {
      return await this.postJson('/open-output-folder', { bucket });
    } catch {
      if (bucket === 'exports' || bucket === 'root') {
        const res = await fetch('/api/local-catalog/open-exports?studio=image', { method: 'POST' });
        if (res.ok) return { ok: true };
      }
      return { ok: false };
    }
  }
  async fetchCatalog(params?: { q?: string; engine?: string; status?: string }) {
    const sp = new URLSearchParams();
    if (params?.q) sp.set('q', params.q);
    if (params?.engine && params.engine !== 'all') sp.set('engine', params.engine);
    if (params?.status && params.status !== 'all') sp.set('status', params.status);
    const qs = sp.toString();
    try {
      const live = await this.getJson<{ ok: boolean; entries: ImageCatalogEntry[] }>(`/catalog${qs ? `?${qs}` : ''}`);
      if (live.ok && Array.isArray(live.entries) && live.entries.length > 0) {
        return live;
      }
    } catch {
      // Fallback cleanly to Vite local catalog API when Image MCP (4130) is offline
    }
    const localRes = await fetch('/api/local-catalog/image');
    if (!localRes.ok) throw new Error(`HTTP ${localRes.status}`);
    return (await localRes.json()) as { ok: boolean; entries: ImageCatalogEntry[] };
  }
  async loadCatalogEntry(id: string, options?: { newTab?: boolean; tabId?: string }): Promise<{
    ok: boolean;
    snapshot?: ImageSessionSnapshot;
    localEntry?: ImageCatalogEntry;
    localCode?: string;
  }> {
    try {
      return await this.postJson<{ ok: boolean; snapshot: ImageSessionSnapshot }>('/catalog/load', { id, ...options });
    } catch {
      const localRes = await fetch(`/api/local-catalog/load?studio=image&id=${encodeURIComponent(id)}`);
      if (!localRes.ok) throw new Error(`HTTP ${localRes.status}`);
      const json = (await localRes.json()) as { ok: boolean; entry?: ImageCatalogEntry; code?: string };
      return { ok: Boolean(json.ok), localEntry: json.entry, localCode: json.code };
    }
  }
  async deleteCatalogEntry(id: string) {
    try {
      return await this.postJson('/catalog/delete', { id });
    } catch {
      const localRes = await fetch(`/api/local-catalog/image?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!localRes.ok) throw new Error(`HTTP ${localRes.status}`);
      return (await localRes.json()) as Record<string, unknown>;
    }
  }
  saveCatalogThumbnail(id: string, dataUrl: string) {
    return this.postJson('/catalog/thumbnail', { id, dataUrl });
  }
  exportCatalogBackupBundle() {
    return this.getJson<{ ok: boolean; bundle: unknown }>('/catalog/export-bundle');
  }
  importCatalogBackupBundle(bundle: unknown) {
    return this.postJson<{ ok: boolean; importedCount: number; totalCount: number }>('/catalog/import-bundle', { bundle });
  }
}

export const defaultImageBridgeAdapter = new ImageBridgeAdapter();

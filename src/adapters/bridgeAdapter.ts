import {
  AiTabActivityEvent,
  BridgeConnectionStatus,
  BridgeHealthStatus,
  CommandExecutionResult,
} from '../core/types';

export interface BridgeIncomingMessage {
  requestId?: string;
  kind:
    | 'execute_command'
    | 'ping'
    | 'kit_updated'
    | 'bridge_status'
    | 'inspection_shots_ready'
    | 'inspection_shots_alert_ready'
    | 'ai:tab_activity';
  payload?: unknown;
  wsConnected?: boolean;
  tunnelActive?: boolean;
  tunnelUrl?: string | null;
  lastMcpRequestAt?: number | null;
  count?: number;
  unitLabel?: 'shot' | 'file';
  folderPath?: string;
  files?: string[];
  tabId?: string;
  tabName?: string;
  action?: string;
  timestamp?: number;
}

type StatusListener = (status: BridgeConnectionStatus, detail?: string) => void;
type HealthListener = (health: BridgeHealthStatus) => void;
type AiTabActivityListener = (event: AiTabActivityEvent) => void;
type CommandHandler = (rawCommand: unknown) => Promise<CommandExecutionResult>;

const DEFAULT_BRIDGE_HEALTH: BridgeHealthStatus = {
  wsConnected: false,
  tunnelActive: false,
  tunnelUrl: null,
  lastMcpRequestAt: null,
};

/**
 * Local Companion Bridge (MCP Server on ws://localhost:4110).
 * Auto-connects silently on localhost/127.0.0.1 with exponential backoff,
 * receives live server-side `bridge_status` health heartbeats (ngrok tunnel + last MCP request),
 * and stays disabled by default on remote hosts unless manually toggled on.
 */
export class StudioBridgeAdapter {
  private url: string;
  private ws: WebSocket | null = null;
  private status: BridgeConnectionStatus = 'disconnected';
  private health: BridgeHealthStatus = { ...DEFAULT_BRIDGE_HEALTH };
  private listeners = new Set<StatusListener>();
  private healthListeners = new Set<HealthListener>();
  private aiTabActivityListeners = new Set<AiTabActivityListener>();
  private commandHandler: CommandHandler | null = null;
  private autoRetryEnabled = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private readonly maxBackoffStep = 6;

  constructor(url = 'ws://localhost:4110') {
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

  getStatus(): BridgeConnectionStatus {
    return this.status;
  }

  getHealth(): BridgeHealthStatus {
    return { ...this.health };
  }

  isConnected(): boolean {
    return this.status === 'connected' && this.ws?.readyState === WebSocket.OPEN;
  }

  setCommandHandler(handler: CommandHandler): void {
    this.commandHandler = handler;
  }

  subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeHealth(listener: HealthListener): () => void {
    this.healthListeners.add(listener);
    return () => {
      this.healthListeners.delete(listener);
    };
  }

  subscribeAiTabActivity(listener: AiTabActivityListener): () => void {
    this.aiTabActivityListeners.add(listener);
    return () => {
      this.aiTabActivityListeners.delete(listener);
    };
  }

  private emitAiTabActivity(event: AiTabActivityEvent): void {
    for (const listener of this.aiTabActivityListeners) {
      listener(event);
    }
  }

  private updateHealth(next: BridgeHealthStatus): void {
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
    const step = Math.min(this.retryAttempt, this.maxBackoffStep);
    const delayMs = Math.min(5_000, 1200 * Math.pow(1.4, step));
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.autoRetryEnabled && !this.isConnected()) {
        this.connect(undefined, { silent: true });
      }
    }, delayMs);
  }

  startAutoConnect(): void {
    if (!StudioBridgeAdapter.isLocalHost()) return;
    this.autoRetryEnabled = true;
    this.retryAttempt = 0;
    this.connect(undefined, { silent: true });
  }

  /** Cancel any backoff timer and immediately establish the bridge socket if disconnected. */
  ensureConnectedNow(): void {
    if (!StudioBridgeAdapter.isLocalHost()) return;
    this.autoRetryEnabled = true;
    if (this.isConnected()) return;
    this.retryAttempt = 0;
    this.clearRetryTimer();
    this.connect(undefined, { silent: true });
  }

  private updateStatus(next: BridgeConnectionStatus, detail?: string): void {
    this.status = next;
    for (const listener of this.listeners) {
      listener(next, detail);
    }
  }

  connect(customUrl?: string, options?: { silent?: boolean }): void {
    if (customUrl) this.url = customUrl;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.clearRetryTimer();
    const silent = options?.silent ?? false;
    if (!silent) {
      this.autoRetryEnabled = StudioBridgeAdapter.isLocalHost();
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
        this.updateStatus('connected', 'Local MCP Companion Active');
        this.updateHealth({
          ...this.health,
          wsConnected: true,
        });
        socket.send(
          JSON.stringify({
            kind: 'hello',
            client: 'VectorMotion Studio Web',
            capabilities: ['command_bus', 'inspect_scene'],
          })
        );
      };

      socket.onmessage = async (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as BridgeIncomingMessage;

          if (msg.kind === 'ping') {
            socket.send(JSON.stringify({ requestId: msg.requestId, kind: 'pong' }));
            return;
          }

          if (msg.kind === 'bridge_status') {
            this.updateHealth({
              wsConnected: Boolean(msg.wsConnected ?? true),
              tunnelActive: Boolean(msg.tunnelActive),
              tunnelUrl: typeof msg.tunnelUrl === 'string' ? msg.tunnelUrl : null,
              lastMcpRequestAt:
                typeof msg.lastMcpRequestAt === 'number' ? msg.lastMcpRequestAt : null,
            });
            return;
          }

          if (msg.kind === 'kit_updated') {
            window.dispatchEvent(new CustomEvent('vm:kit-updated'));
            return;
          }

          if (msg.kind === 'inspection_shots_ready') {
            window.dispatchEvent(
              new CustomEvent('vm:inspection-shots-ready', {
                detail: {
                  count: typeof msg.count === 'number' ? msg.count : 0,
                  folderPath: typeof msg.folderPath === 'string' ? msg.folderPath : 'inspection-shots/',
                  files: Array.isArray(msg.files) ? msg.files.map(String) : [],
                },
              })
            );
            return;
          }

          if (msg.kind === 'inspection_shots_alert_ready') {
            window.dispatchEvent(
              new CustomEvent('vm:inspection-shots-alert-ready', {
                detail: {
                  count: typeof msg.count === 'number' ? msg.count : 0,
                  unitLabel: msg.unitLabel === 'file' ? 'file' : 'shot',
                },
              })
            );
            return;
          }

          if (msg.kind === 'ai:tab_activity' && typeof msg.tabId === 'string' && msg.tabId.trim()) {
            this.emitAiTabActivity({
              tabId: msg.tabId.trim(),
              tabName: typeof msg.tabName === 'string' ? msg.tabName : undefined,
              action: typeof msg.action === 'string' ? msg.action : 'update',
              timestamp: typeof msg.timestamp === 'number' ? msg.timestamp : Date.now(),
            });
            return;
          }

          if (msg.kind === 'execute_command' && this.commandHandler) {
            const payloadObj =
              msg.payload && typeof msg.payload === 'object'
                ? (msg.payload as { type?: unknown })
                : null;
            const cmdType =
              typeof payloadObj?.type === 'string' ? payloadObj.type : 'unknown';
            let result: CommandExecutionResult;
            try {
              result = await this.commandHandler(msg.payload);
            } catch (handlerErr) {
              result = {
                ok: false,
                commandType: cmdType,
                error:
                  handlerErr instanceof Error
                    ? handlerErr.message
                    : String(handlerErr || 'Unexpected browser command handler error'),
                durationMs: 0,
              };
            }
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                JSON.stringify({
                  requestId: msg.requestId,
                  kind: 'command_result',
                  result,
                })
              );
            }
          }
        } catch {
          // Ignore malformed external bridge packets cleanly
        }
      };

      socket.onerror = () => {
        if (this.ws !== socket) return;
        this.updateHealth({
          ...this.health,
          wsConnected: false,
          tunnelActive: false,
        });
        if (silent) {
          this.updateStatus('disconnected', 'Local MCP companion offline');
        } else {
          this.updateStatus(
            'error',
            `Local Companion not running on ${this.url} (browser mode active)`
          );
        }
      };

      socket.onclose = () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.updateHealth({
          ...this.health,
          wsConnected: false,
          tunnelActive: false,
        });
        if (this.status !== 'error') {
          this.updateStatus('disconnected');
        }
        this.scheduleQuietReconnect();
      };
    } catch {
      this.updateHealth({ ...DEFAULT_BRIDGE_HEALTH });
      if (silent) {
        this.updateStatus('disconnected', 'Local MCP companion offline');
        this.scheduleQuietReconnect();
      } else {
        this.updateStatus('error', 'WebSocket unavailable');
      }
    }
  }

  disconnect(): void {
    this.autoRetryEnabled = false;
    this.clearRetryTimer();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // no-op
      }
      this.ws = null;
    }
    this.updateHealth({ ...DEFAULT_BRIDGE_HEALTH });
    this.updateStatus('disconnected');
  }

  async openInspectionFolder(): Promise<{ ok: boolean; error?: string }> {
    // Primary path: call local HTTP endpoint on mcp-server when running on localhost
    try {
      const parsed = new URL(this.url);
      const isLoopback =
        parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]';
      if (isLoopback) {
        const httpUrl = `http://${parsed.host}/open-inspection-folder`;
        const res = await fetch(httpUrl, { method: 'POST' });
        if (res.ok) {
          return { ok: true };
        }
      }
    } catch {
      // Fall through to active WebSocket fallback (also handles stdio mode)
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ kind: 'open_inspection_folder' }));
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    return { ok: false, error: 'Local MCP Bridge is offline' };
  }
}

export const defaultBridgeAdapter = new StudioBridgeAdapter();

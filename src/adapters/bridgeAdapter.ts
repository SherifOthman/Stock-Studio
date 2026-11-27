import {
  BridgeConnectionStatus,
  CommandExecutionResult,
  StudioDocument,
} from '../core/types';

export interface BridgeIncomingMessage {
  requestId: string;
  kind: 'execute_command' | 'ping' | 'native_render_result';
  payload?: unknown;
  result?: NativeRenderResponse;
}

export interface NativeRenderRequest {
  document: StudioDocument;
  fps: 30 | 60;
  duration: number;
  resolutionPreset: '1080p' | '4k';
  backgroundMode: string;
  codec: 'prores_4444' | 'h264';
}

export interface NativeRenderResponse {
  ok: boolean;
  downloadUrl?: string;
  error?: string;
}

type StatusListener = (status: BridgeConnectionStatus, detail?: string) => void;
type CommandHandler = (rawCommand: unknown) => Promise<CommandExecutionResult>;

/**
 * Optional Local Companion Bridge (MCP + Native FFmpeg Server on ws://localhost:4110).
 * DISABLED by default — never auto-connects on mount, guaranteeing zero console errors
 * in browser-only environments (Google AI Studio, Vercel, static deployments).
 */
export class StudioBridgeAdapter {
  private url: string;
  private ws: WebSocket | null = null;
  private status: BridgeConnectionStatus = 'disconnected';
  private listeners = new Set<StatusListener>();
  private commandHandler: CommandHandler | null = null;
  private pendingNativeRenders = new Map<
    string,
    (resp: NativeRenderResponse) => void
  >();

  constructor(url = 'ws://localhost:4110') {
    this.url = url;
  }

  getUrl(): string {
    return this.url;
  }

  getStatus(): BridgeConnectionStatus {
    return this.status;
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

  private updateStatus(next: BridgeConnectionStatus, detail?: string): void {
    this.status = next;
    for (const listener of this.listeners) {
      listener(next, detail);
    }
  }

  connect(customUrl?: string): void {
    if (customUrl) this.url = customUrl;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.updateStatus('connecting', `Connecting to ${this.url}`);

    try {
      const socket = new WebSocket(this.url);
      this.ws = socket;

      socket.onopen = () => {
        this.updateStatus('connected', 'Local MCP & FFmpeg Companion Active');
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
          const msg = JSON.parse(String(event.data)) as BridgeIncomingMessage & {
            kind: string;
            result?: NativeRenderResponse;
          };

          if (msg.kind === 'ping') {
            socket.send(JSON.stringify({ requestId: msg.requestId, kind: 'pong' }));
            return;
          }

          if (msg.kind === 'native_render_result' && msg.requestId) {
            const resolver = this.pendingNativeRenders.get(msg.requestId);
            if (resolver) {
              this.pendingNativeRenders.delete(msg.requestId);
              resolver(msg.result ?? { ok: false, error: 'Empty render result' });
            }
            return;
          }

          if (msg.kind === 'execute_command' && this.commandHandler) {
            const result = await this.commandHandler(msg.payload);
            socket.send(
              JSON.stringify({
                requestId: msg.requestId,
                kind: 'command_result',
                result,
              })
            );
          }
        } catch {
          // Ignore malformed external bridge packets cleanly
        }
      };

      socket.onerror = () => {
        this.updateStatus(
          'error',
          `Local Companion not running on ${this.url} (browser mode active)`
        );
      };

      socket.onclose = () => {
        this.ws = null;
        if (this.status !== 'error') {
          this.updateStatus('disconnected');
        }
      };
    } catch {
      this.updateStatus('error', 'WebSocket unavailable');
    }
  }

  disconnect(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // no-op
      }
      this.ws = null;
    }
    this.updateStatus('disconnected');
  }

  requestNativeRender(req: NativeRenderRequest): Promise<NativeRenderResponse> {
    if (!this.isConnected() || !this.ws) {
      return Promise.resolve({ ok: false, error: 'Bridge not connected' });
    }
    const requestId = `render_${Date.now().toString(36)}`;
    return new Promise((resolve) => {
      this.pendingNativeRenders.set(requestId, resolve);
      this.ws?.send(
        JSON.stringify({
          requestId,
          kind: 'native_render',
          payload: req,
        })
      );
      setTimeout(() => {
        if (this.pendingNativeRenders.has(requestId)) {
          this.pendingNativeRenders.delete(requestId);
          resolve({ ok: false, error: 'Local Companion render timeout' });
        }
      }, 15_000);
    });
  }
}

export const defaultBridgeAdapter = new StudioBridgeAdapter();

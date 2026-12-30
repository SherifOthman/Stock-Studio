import { AsyncLocalStorage } from 'node:async_hooks';
import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { BridgeHealthStatusPayload } from './healthMonitor.js';
import { openInspectionFolderInOS } from './inspectionManager.js';
import {
  classifyErrorKind,
  emitDiagnostic,
  getDiagnosticContext,
  isDiagnosticsEnabled,
  utf8ByteLength,
} from '../../shared/mcpDiagnostics.mjs';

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
  socket: WebSocket;
  commandType: string;
}

export const MAX_WS_PAYLOAD_BYTES = 50 * 1024 * 1024; // 50 MB

/**
 * Lightweight WebSocket bridge matching src/adapters/bridgeAdapter.ts.
 * Forwards StudioCommandBus commands through a strict FIFO serial queue
 * with 50MB payload limit, heavy command timeouts, 10s ping/pong heartbeat,
 * live bridge_status heartbeats, and real-time ai:tab_activity broadcasts.
 */
export class StudioWebSocketBridge {
  private wss: WebSocketServer | null = null;
  private activeClient: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private port: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private mcpActiveTabId: string | null = null;
  private tabNameCache = new Map<string, string>();
  private docQueues = new Map<string, Promise<void>>();
  private browserDispatchQueue: Promise<void> = Promise.resolve();
  private heldTabLocks = new AsyncLocalStorage<Set<string>>();
  private healthState: BridgeHealthStatusPayload = {
    wsConnected: false,
    tunnelActive: false,
    tunnelUrl: null,
    lastMcpRequestAt: null,
  };
  private hasConnectedOnce = false;
  private lastDisconnectedAt: number | null = null;

  constructor(port = Number(process.env.STUDIO_BRIDGE_PORT || 4110)) {
    this.port = port;
  }

  getMcpActiveTabId(): string | null {
    return this.mcpActiveTabId;
  }

  setMcpActiveTabId(tabId: string | null): void {
    this.mcpActiveTabId = tabId && tabId.trim().length > 0 ? tabId.trim() : null;
  }

  cacheTabName(tabId: string, tabName: string): void {
    const cleanId = tabId.trim();
    const cleanName = tabName.trim();
    if (cleanId && cleanName) {
      this.tabNameCache.set(cleanId, cleanName);
    }
  }

  getCachedTabName(tabId: string | null | undefined): string | undefined {
    if (!tabId) return undefined;
    return this.tabNameCache.get(tabId.trim());
  }

  deleteCachedTabName(tabId: string): void {
    this.tabNameCache.delete(tabId.trim());
  }

  emitAiTabActivity(payload: { tabId: string; tabName?: string; action: string }): void {
    const cleanId = payload.tabId.trim();
    if (!cleanId) return;
    const resolvedName = payload.tabName?.trim() || this.tabNameCache.get(cleanId);
    if (resolvedName) {
      this.tabNameCache.set(cleanId, resolvedName);
    }
    this.broadcast({
      kind: 'ai:tab_activity',
      tabId: cleanId,
      ...(resolvedName ? { tabName: resolvedName } : {}),
      action: payload.action,
      timestamp: Date.now(),
    });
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

  private broadcastHealth(): void {
    this.broadcast({
      kind: 'bridge_status',
      wsConnected: this.isConnected(),
      tunnelActive: this.healthState.tunnelActive,
      tunnelUrl: this.healthState.tunnelUrl,
      lastMcpRequestAt: this.healthState.lastMcpRequestAt,
    });
  }

  getHealth(): BridgeHealthStatusPayload {
    return {
      wsConnected: this.isConnected(),
      tunnelActive: this.healthState.tunnelActive,
      tunnelUrl: this.healthState.tunnelUrl,
      lastMcpRequestAt: this.healthState.lastMcpRequestAt,
    };
  }

  updateHealth(patch: Partial<Omit<BridgeHealthStatusPayload, 'wsConnected'>>): void {
    const prev = this.healthState;
    const next: BridgeHealthStatusPayload = {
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

  private startHeartbeat(ws: WebSocket): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.activeClient !== ws || ws.readyState !== WebSocket.OPEN) {
        this.clearHeartbeat();
        return;
      }
      // Pause/defer heartbeat disconnects while any browser command is actively pending
      // so heavy 4K renders never trip a false stale-socket disconnect.
      if (this.pending.size > 0) {
        if (this.pongTimeoutTimer) {
          clearTimeout(this.pongTimeoutTimer);
          this.pongTimeoutTimer = null;
        }
        return;
      }
      const hbId = `hb_${Date.now().toString(36)}`;
      try {
        ws.send(JSON.stringify({ requestId: hbId, kind: 'ping' }));
      } catch {
        this.clearHeartbeat();
        return;
      }
      if (this.pongTimeoutTimer) clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = setTimeout(() => {
        if (this.pending.size > 0) return;
        if (this.activeClient === ws) {
          console.error('[studio-bridge] Heartbeat pong timeout; terminating stale browser socket.');
          const pendingCount = this.pending.size;
          this.activeClient = null;
          this.healthState.wsConnected = false;
          this.lastDisconnectedAt = Date.now();
          this.clearHeartbeat();
          emitDiagnostic({
            service: 'svg-mcp',
            kind: 'bridge_event',
            event: 'heartbeat_timeout',
            status: 'timeout',
            errorKind: 'timeout',
            pendingCount,
            error: 'Heartbeat pong timeout; terminating stale browser socket.',
          });
          this.failPendingForSocket(ws, 'Studio browser heartbeat timed out.');
          try {
            ws.terminate();
          } catch {
            // no-op
          }
        }
      }, 15_000);
    }, 10_000);
  }

  private failPendingForSocket(ws: WebSocket, reason: string): void {
    for (const [id, req] of Array.from(this.pending.entries())) {
      if (req.socket !== ws) continue;
      clearTimeout(req.timer);
      this.pending.delete(id);
      req.resolve({
        ok: false,
        commandType: req.commandType,
        error: reason,
      });
    }
  }

  start(httpServer?: http.Server): void {
    if (this.wss) return;
    this.wss = httpServer
      ? new WebSocketServer({ server: httpServer, maxPayload: MAX_WS_PAYLOAD_BYTES })
      : new WebSocketServer({ port: this.port, maxPayload: MAX_WS_PAYLOAD_BYTES });

    this.wss.on('connection', (ws) => {
      const prevClient = this.activeClient;
      const supersededPrevious = Boolean(prevClient && prevClient !== ws);
      if (supersededPrevious && prevClient) {
        this.failPendingForSocket(
          prevClient,
          'Studio browser session was superseded by a new tab connection.'
        );
      }
      const isReconnect = this.hasConnectedOnce && !supersededPrevious;
      const disconnectGapMs =
        isReconnect && this.lastDisconnectedAt !== null
          ? Date.now() - this.lastDisconnectedAt
          : undefined;
      this.hasConnectedOnce = true;
      this.lastDisconnectedAt = null;
      this.activeClient = ws;
      this.healthState.wsConnected = true;
      this.startHeartbeat(ws);
      this.broadcastHealth();
      emitDiagnostic({
        service: 'svg-mcp',
        kind: 'bridge_event',
        event: isReconnect ? 'reconnected' : 'connected',
        status: 'ok',
        ...(supersededPrevious ? { supersededPrevious: true } : {}),
        ...(disconnectGapMs !== undefined ? { disconnectGapMs } : {}),
      });
      console.error(`[studio-bridge] Browser tab connected on ws://localhost:${this.port}`);

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            kind?: string;
            requestId?: string;
            result?: BridgeCommandResult;
          };
          if (msg.kind === 'pong') {
            if (this.pongTimeoutTimer) {
              clearTimeout(this.pongTimeoutTimer);
              this.pongTimeoutTimer = null;
            }
            return;
          }
          if (msg.kind === 'open_inspection_folder') {
            void openInspectionFolderInOS().catch(() => {});
            return;
          }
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

      ws.on('close', (code, reasonBuf) => {
        const pendingForSocket = Array.from(this.pending.values()).filter((p) => p.socket === ws).length;
        this.failPendingForSocket(ws, 'Studio browser tab disconnected while command was in flight.');
        if (this.activeClient === ws) {
          this.activeClient = null;
          this.healthState.wsConnected = false;
          this.lastDisconnectedAt = Date.now();
          this.clearHeartbeat();
        }
        const reasonStr = reasonBuf && reasonBuf.length > 0 ? reasonBuf.toString('utf8') : undefined;
        emitDiagnostic({
          service: 'svg-mcp',
          kind: 'bridge_event',
          event: 'disconnected',
          status: 'disconnected',
          errorKind: 'disconnect',
          closeCode: code,
          wasClean: code === 1000,
          pendingCount: pendingForSocket,
          ...(reasonStr ? { reason: reasonStr } : {}),
        });
      });

      ws.on('error', (err) => {
        const pendingForSocket = Array.from(this.pending.values()).filter((p) => p.socket === ws).length;
        this.failPendingForSocket(ws, 'Studio browser WebSocket encountered an error while command was in flight.');
        if (this.activeClient === ws) {
          this.activeClient = null;
          this.healthState.wsConnected = false;
          this.lastDisconnectedAt = Date.now();
          this.clearHeartbeat();
        }
        emitDiagnostic({
          service: 'svg-mcp',
          kind: 'bridge_event',
          event: 'error',
          status: 'error',
          errorKind: 'disconnect',
          pendingCount: pendingForSocket,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    this.wss.on('error', (err) => {
      emitDiagnostic({
        service: 'svg-mcp',
        kind: 'bridge_event',
        event: 'server_error',
        status: 'error',
        errorKind: 'transport_error',
        error: err.message,
      });
      console.error(`[studio-bridge] WebSocket server error: ${err.message}`);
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
      // Ignore transient socket send errors
    }
  }

  /**
   * Per-document re-entrant async serial mutex.
   * Serializes all mutations/compound read-modify-write tool calls targeting the same document tab
   * in strict FIFO order without deadlocking nested executeCommand calls inside the same tab lock.
   */
  runSerializedForTab<T>(tabId: string | undefined, task: () => Promise<T>): Promise<T> {
    const key =
      typeof tabId === 'string' && tabId.trim().length > 0
        ? tabId.trim()
        : this.mcpActiveTabId ?? '__default__';
    const held = this.heldTabLocks.getStore();
    if (held && held.has(key)) {
      return task();
    }

    const prevTail = this.docQueues.get(key) ?? Promise.resolve();
    const nextHeld = new Set(held ?? []);
    nextHeld.add(key);

    const runTask = () => this.heldTabLocks.run(nextHeld, task);
    const resultPromise = prevTail.then(runTask, runTask);
    const newTail = resultPromise.then(
      () => undefined,
      () => undefined
    );
    this.docQueues.set(key, newTail);
    void newTail.finally(() => {
      if (this.docQueues.get(key) === newTail) {
        this.docQueues.delete(key);
      }
    });
    return resultPromise;
  }

  private enqueueBrowserDispatch<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.browserDispatchQueue;
    const resultPromise = prev.then(task, task);
    this.browserDispatchQueue = resultPromise.then(
      () => undefined,
      () => undefined
    );
    return resultPromise;
  }

  private static readonly HEAVY_COMMANDS = new Set([
    'request_visual_inspection',
    'capture_inspection_shots',
    'capture_tabs_overview',
    'inspect_scene',
    'list_gallery_projects',
    'scan_gallery_issues',
    'inspect_gallery_project',
    'open_gallery_project',
    'get_document_svg',
    'set_document_svg',
    'batch_get_layers',
    'run_stock_audit',
    'audit_seams',
    'flatten_for_illustrator',
    'create_water_reflection',
    'batch_upsert_layers',
    'export_clean_svg',
  ]);

  executeCommand<T = unknown>(
    command: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<BridgeCommandResult<T>> {
    const cmdType = String(command.type ?? 'unknown');
    const effectiveTimeoutMs =
      timeoutMs ?? (StudioWebSocketBridge.HEAVY_COMMANDS.has(cmdType) ? 90_000 : 20_000);
    const explicitTabId =
      typeof command.tabId === 'string' && command.tabId.trim().length > 0
        ? command.tabId
        : undefined;
    return this.runSerializedForTab(explicitTabId, () =>
      this.enqueueBrowserDispatch(() =>
        this.executeCommandDirect<T>(command, effectiveTimeoutMs)
      )
    );
  }

  private executeCommandDirect<T = unknown>(
    command: Record<string, unknown>,
    timeoutMs: number
  ): Promise<BridgeCommandResult<T>> {
    const cmdType = String(command.type ?? 'unknown');
    const startedAt = Date.now();
    const diagEnabled = isDiagnosticsEnabled();
    const diagCtx = diagEnabled ? getDiagnosticContext() : undefined;
    const parentId = diagCtx?.requestId;
    const internalReason = diagCtx?.internalReason;

    if (!this.activeClient || this.activeClient.readyState !== WebSocket.OPEN) {
      console.error(`[MCP] -> ${cmdType} (0ms, ERROR: no browser tab connected)`);
      if (diagEnabled) {
        emitDiagnostic({
          service: 'svg-mcp',
          kind: 'bridge_command',
          origin: internalReason ? 'internal' : (diagCtx?.origin ?? 'external'),
          ...(internalReason ? { internalReason } : {}),
          parentId,
          commandType: cmdType,
          status: 'disconnected',
          durationMs: 0,
          reqBytes: 0,
          resBytes: 0,
          errorKind: 'bridge_offline',
          error: `No VectorMotion Studio browser tab is connected on ws://localhost:${this.port}.`,
        });
      }
      return Promise.resolve({
        ok: false,
        commandType: cmdType,
        error:
          `No VectorMotion Studio browser tab is connected on ws://localhost:${this.port}. ` +
          `Open the Studio web app in your browser (it auto-connects on localhost).`,
      });
    }

    const requestId = `mcp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const serializedCommand = JSON.stringify({
      requestId,
      kind: 'execute_command',
      payload: command,
    });
    const reqBytes = diagEnabled ? Buffer.byteLength(serializedCommand, 'utf8') : 0;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        const elapsed = Date.now() - startedAt;
        console.error(`[MCP] -> ${cmdType} (${elapsed}ms, TIMEOUT after ${timeoutMs}ms)`);
        if (diagEnabled) {
          emitDiagnostic({
            service: 'svg-mcp',
            kind: 'bridge_command',
            origin: internalReason ? 'internal' : (diagCtx?.origin ?? 'external'),
            ...(internalReason ? { internalReason } : {}),
            requestId,
            parentId,
            commandType: cmdType,
            status: 'timeout',
            durationMs: elapsed,
            reqBytes,
            resBytes: 0,
            errorKind: 'timeout',
            error: `Command "${cmdType}" timed out after ${timeoutMs}ms waiting for Studio browser tab.`,
          });
        }
        resolve({
          ok: false,
          commandType: cmdType,
          error: `Command "${cmdType}" timed out after ${timeoutMs}ms waiting for Studio browser tab.`,
        });
      }, timeoutMs);

      const targetSocket = this.activeClient!;
      this.pending.set(requestId, {
        resolve: (result) => {
          const elapsed = Date.now() - startedAt;
          let imageMeta: { mimeType: string; bytes: number } | undefined;
          if (!result.ok) {
            console.error(`[MCP] -> ${cmdType} (${elapsed}ms, ERR: ${result.error || 'failed'})`);
          } else if (cmdType === 'inspect_scene' && result.data && typeof result.data === 'object') {
            const snap = (result.data as { snapshotBase64?: string }).snapshotBase64;
            if (typeof snap === 'string' && snap.length > 0) {
              const mimeMatch = snap.match(/^data:(image\/(?:jpeg|png|webp));base64,/i);
              const detectedMime = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/jpeg';
              const clean = snap.replace(/^data:image\/[^;]+;base64,/i, '');
              const rawImgBytes = Buffer.byteLength(clean, 'base64');
              imageMeta = { mimeType: detectedMime, bytes: rawImgBytes };
              const kb = Math.max(1, Math.round(rawImgBytes / 1024));
              console.error(`[MCP] -> ${cmdType} (${elapsed}ms, ${detectedMime} ${kb}KB)`);
            } else {
              console.error(`[MCP] -> ${cmdType} (${elapsed}ms, no image)`);
            }
          } else {
            console.error(`[MCP] -> ${cmdType} (${elapsed}ms, OK)`);
          }
          if (diagEnabled) {
            const errorKind = !result.ok ? classifyErrorKind(result.error, 'tool_error') : undefined;
            emitDiagnostic({
              service: 'svg-mcp',
              kind: 'bridge_command',
              origin: internalReason ? 'internal' : (diagCtx?.origin ?? 'external'),
              ...(internalReason ? { internalReason } : {}),
              requestId,
              parentId,
              commandType: cmdType,
              status: !result.ok
                ? (errorKind === 'timeout' ? 'timeout' : errorKind === 'disconnect' ? 'disconnected' : 'error')
                : 'ok',
              durationMs: elapsed,
              reqBytes,
              resBytes: utf8ByteLength(result),
              ...(imageMeta ? { contentSummary: { itemCount: 1, textBytes: 0, imageCount: 1, images: [imageMeta] } } : {}),
              ...(errorKind ? { errorKind } : {}),
              ...(!result.ok && result.error ? { error: result.error } : {}),
            });
          }
          resolve(result as BridgeCommandResult<T>);
        },
        reject,
        timer,
        socket: targetSocket,
        commandType: cmdType,
      });

      try {
        targetSocket.send(serializedCommand);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        const msg = err instanceof Error ? err.message : String(err);
        const elapsed = Date.now() - startedAt;
        console.error(`[MCP] -> ${cmdType} (${elapsed}ms, SEND_ERR: ${msg})`);
        if (diagEnabled) {
          emitDiagnostic({
            service: 'svg-mcp',
            kind: 'bridge_command',
            origin: internalReason ? 'internal' : (diagCtx?.origin ?? 'external'),
            ...(internalReason ? { internalReason } : {}),
            requestId,
            parentId,
            commandType: cmdType,
            status: 'disconnected',
            durationMs: elapsed,
            reqBytes,
            resBytes: 0,
            errorKind: 'disconnect',
            error: `WebSocket send failed: ${msg}`,
          });
        }
        resolve({
          ok: false,
          commandType: cmdType,
          error: `WebSocket send failed: ${msg}`,
        });
      }
    });
  }

  close(): void {
    this.clearHeartbeat();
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

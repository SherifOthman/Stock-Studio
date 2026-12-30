export interface DiagnosticImageSummary {
  mimeType: string;
  bytes: number;
}

export interface DiagnosticContentSummary {
  itemCount: number;
  textBytes: number;
  imageCount: number;
  images: DiagnosticImageSummary[];
}

export interface DiagnosticContext {
  requestId?: string;
  parentId?: string;
  origin?: 'external' | 'hub_internal' | 'internal';
  internalReason?: string;
  rpcMethod?: string;
  toolName?: string;
  studio?: 'svg' | 'video' | 'image';
  batchSize?: number;
  isError?: boolean;
  contentSummary?: DiagnosticContentSummary;
  error?: string;
  errorKind?: string;
}

export interface DiagnosticRecord {
  ts?: string;
  service: 'hub' | 'svg-mcp' | 'video-mcp' | 'image-mcp' | 'launcher';
  kind:
    | 'mcp_request'
    | 'mcp_discovery'
    | 'mcp_proxy'
    | 'batch_item'
    | 'internal_call'
    | 'bridge_event'
    | 'bridge_command'
    | 'process_event';
  origin?: 'external' | 'hub_internal' | 'internal';
  internalReason?: string;
  event?: string;
  requestId?: string;
  parentId?: string;
  sessionHash?: string;
  rpcMethod?: string;
  toolName?: string;
  commandType?: string;
  studio?: 'svg' | 'video' | 'image';
  batchSize?: number;
  batchIndex?: number;
  completedCount?: number;
  skippedCount?: number;
  status?: 'ok' | 'error' | 'partial_error' | 'timeout' | 'cancelled' | 'disconnected';
  httpStatus?: number;
  durationMs?: number;
  reqBytes?: number;
  resBytes?: number;
  contentSummary?: DiagnosticContentSummary;
  isBatchJsonRpc?: boolean;
  jsonRpcBatchCount?: number;
  closeCode?: number;
  wasClean?: boolean;
  reason?: string;
  pendingCount?: number;
  supersededPrevious?: boolean;
  disconnectGapMs?: number;
  pid?: number;
  exitCode?: number;
  uptimeMs?: number;
  restartCount?: number;
  stderrTail?: string;
  errorKind?: string;
  error?: string;
  [key: string]: unknown;
}

export interface EmitDiagnosticOptions {
  sync?: boolean;
  force?: boolean;
  logPath?: string;
  maxBytes?: number;
  maxFiles?: number;
}

export function isDiagnosticsEnabled(env?: NodeJS.ProcessEnv): boolean;
export function getDiagnosticsDir(env?: NodeJS.ProcessEnv): string;
export function getDiagnosticsLogPath(env?: NodeJS.ProcessEnv): string;
export function getRotationLimits(env?: NodeJS.ProcessEnv): { maxBytes: number; maxFiles: number };
export function createDiagnosticId(prefix?: string): string;
export function hashSessionId(sessionId?: string): string | undefined;
export function registerDiagnosticSecret(secret?: string): void;
export function clearRegisteredDiagnosticSecretsForTest(): void;
export function redactDiagnosticText(input: unknown, maxChars?: number): string | undefined;
export function utf8ByteLength(value: unknown): number;
export function classifyErrorKind(errorText: unknown, fallback?: string): string;
export function summarizeMcpContent(content: unknown): DiagnosticContentSummary;
export function inspectJsonRpcRequest(parsedBody: unknown): {
  rpcMethod?: string;
  isBatchJsonRpc: boolean;
  jsonRpcBatchCount?: number;
  toolName?: string;
  studio?: 'svg' | 'video' | 'image';
  batchSize?: number;
};
export function getDiagnosticContext(): DiagnosticContext | undefined;
export function runWithDiagnosticContext<T>(ctx: DiagnosticContext, fn: () => T): T;
export function updateDiagnosticContext(patch: Partial<DiagnosticContext>): void;
export function attachWireByteCounter(res: import('node:http').ServerResponse): { getBytes: () => number };
export function emitDiagnostic(record: DiagnosticRecord, options?: EmitDiagnosticOptions): boolean;
export function flushDiagnostics(): Promise<void>;
export function getDiagnosticsStats(): {
  enabled: boolean;
  logPath: string;
  queued: number;
  droppedCount: number;
  writeErrorCount: number;
};
export function resetDiagnosticsStatsForTest(): void;
export function attachProcessExitDiagnostics(service: DiagnosticRecord['service']): void;

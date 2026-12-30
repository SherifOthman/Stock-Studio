import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB per file
const DEFAULT_MAX_FILES = 5; // mcp-diagnostics.jsonl + .1 .. .4
const DEFAULT_MAX_QUEUE = 500;
const MAX_ERROR_CHARS = 400;

const diagContextStorage = new AsyncLocalStorage();
const registeredSecrets = new Set();

let queue = [];
let flushScheduled = false;
let flushing = false;
let droppedCount = 0;
let writeErrorCount = 0;

function isTruthyFlag(val) {
  if (!val) return false;
  const v = String(val).trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

export function isDiagnosticsEnabled(env = process.env) {
  return isTruthyFlag(env.VM_MCP_DIAG);
}

export function getDiagnosticsDir(env = process.env) {
  const overrideFile = (env.VM_MCP_DIAG_LOG || '').trim();
  if (overrideFile) return path.dirname(path.resolve(overrideFile));
  const overrideDir = (env.VM_MCP_DIAG_DIR || '').trim();
  if (overrideDir) return path.resolve(overrideDir);
  return path.join(DEFAULT_REPO_ROOT, '.tmp', 'diagnostics');
}

export function getDiagnosticsLogPath(env = process.env) {
  const overrideFile = (env.VM_MCP_DIAG_LOG || '').trim();
  if (overrideFile) return path.resolve(overrideFile);
  return path.join(getDiagnosticsDir(env), 'mcp-diagnostics.jsonl');
}

export function getRotationLimits(env = process.env) {
  const rawMaxBytes = Number(env.VM_MCP_DIAG_MAX_BYTES);
  const rawMaxFiles = Number(env.VM_MCP_DIAG_MAX_FILES);
  const maxBytes = Number.isFinite(rawMaxBytes) && rawMaxBytes >= 1024 ? Math.floor(rawMaxBytes) : DEFAULT_MAX_BYTES;
  const maxFiles = Number.isFinite(rawMaxFiles) && rawMaxFiles >= 1 ? Math.min(20, Math.floor(rawMaxFiles)) : DEFAULT_MAX_FILES;
  return { maxBytes, maxFiles };
}

export function createDiagnosticId(prefix = 'req') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function hashSessionId(sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return undefined;
  const trimmed = sessionId.trim();
  if (!trimmed) return undefined;
  return `sid_${crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 8)}`;
}

export function registerDiagnosticSecret(secret) {
  if (typeof secret !== 'string') return;
  const trimmed = secret.trim();
  if (trimmed.length >= 4) {
    registeredSecrets.add(trimmed);
  }
}

export function clearRegisteredDiagnosticSecretsForTest() {
  registeredSecrets.clear();
}

export function redactDiagnosticText(input, maxChars = MAX_ERROR_CHARS) {
  if (input === null || input === undefined) return undefined;
  let text = input instanceof Error ? (input.message || input.name) : String(input);
  if (!text) return '';

  // Exact registered secret matches first
  for (const secret of registeredSecrets) {
    if (text.includes(secret)) {
      text = text.split(secret).join('[REDACTED]');
    }
  }

  // Strip data URIs and raw SVG payloads
  text = text.replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=\s_-]+/gi, '[IMAGE_DATA_REDACTED]');
  text = text.replace(/<svg\b[\s\S]*?(?:<\/svg>|$)/gi, '[SVG_REDACTED]');
  text = text.replace(/<(?:path|rect|circle|ellipse|polygon|polyline|line|g|defs)\b[^>]*\/?>/gi, '[SVG_NODE_REDACTED]');

  // Redact auth schemes and key/value credentials
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]');
  text = text.replace(
    /((?:x-vm-hub-key|authorization|cookie|set-cookie|client_secret|oauth_client_secret|hub_oauth_client_secret|hub_internal_key|vm_hub_internal_key|passcode|oauth_passcode|hub_oauth_passcode|access_token|refresh_token|id_token|api[_-]?key|password|secret)\s*["']?\s*[:=]\s*["']?)([^"',;\s}&]+)/gi,
    '$1[REDACTED]'
  );

  // Redact known token/ID secret prefixes if they look like generated credentials
  text = text.replace(/\b(vmh|vmv|vmi|vm)_[0-9a-f]{12,}\b/gi, '$1_[REDACTED]');

  // Collapse whitespace and bound length
  text = text.replace(/[\r\n\t]+/g, ' ').trim();
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + '...[TRUNCATED]';
  }
  return text;
}

export function utf8ByteLength(value) {
  if (value === null || value === undefined) return 0;
  if (Buffer.isBuffer(value)) return value.length;
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 0;
  }
}

export function classifyErrorKind(errorText, fallback = 'unknown') {
  const msg = String(errorText || '').toLowerCase();
  if (!msg) return fallback;
  if (msg.includes('timed out') || msg.includes('timeout') || msg.includes('aborted due to timeout') || msg.includes('aborterror')) {
    return 'timeout';
  }
  if (msg.includes('cancel')) return 'cancelled';
  if (msg.includes('exceeds maximum allowed size') || msg.includes('payload too large') || msg.includes('body too large') || msg.includes('413')) {
    return 'payload_too_large';
  }
  if (msg.includes('no vectormotion studio browser tab is connected') || msg.includes('bridge is offline')) {
    return 'bridge_offline';
  }
  if (msg.includes('disconnected') || msg.includes('superseded') || msg.includes('socket') || msg.includes('econnreset') || msg.includes('econnrefused') || msg.includes('broken pipe')) {
    return 'disconnect';
  }
  if (msg.includes('websocket send failed') || msg.includes('fetch failed')) {
    return 'transport_error';
  }
  return fallback;
}

export function summarizeMcpContent(content) {
  if (!Array.isArray(content)) {
    return { itemCount: 0, textBytes: 0, imageCount: 0, images: [] };
  }
  let textBytes = 0;
  let imageCount = 0;
  const images = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      textBytes += Buffer.byteLength(item.text, 'utf8');
    } else if (item.type === 'image' && typeof item.data === 'string') {
      imageCount += 1;
      const mimeType = typeof item.mimeType === 'string' ? item.mimeType.slice(0, 48) : 'image/unknown';
      const clean = item.data.replace(/^data:image\/[^;]+;base64,/i, '');
      const bytes = Buffer.byteLength(clean, 'base64');
      images.push({ mimeType, bytes });
    }
  }
  return {
    itemCount: content.length,
    textBytes,
    imageCount,
    images,
  };
}

export function inspectJsonRpcRequest(parsedBody) {
  if (!parsedBody || typeof parsedBody !== 'object') {
    return { rpcMethod: undefined, isBatchJsonRpc: false };
  }
  if (Array.isArray(parsedBody)) {
    const first = parsedBody[0];
    const base = first && typeof first === 'object' ? inspectJsonRpcRequest(first) : { rpcMethod: undefined };
    return { ...base, isBatchJsonRpc: true, jsonRpcBatchCount: parsedBody.length };
  }
  const rpcMethod = typeof parsedBody.method === 'string' ? parsedBody.method.slice(0, 80) : undefined;
  const params = parsedBody.params && typeof parsedBody.params === 'object' ? parsedBody.params : undefined;
  let toolName;
  let studio;
  let batchSize;
  if (rpcMethod === 'tools/call' && params) {
    if (typeof params.name === 'string') toolName = params.name.slice(0, 80);
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : undefined;
    if (args) {
      if (typeof args.studio === 'string' && (args.studio === 'svg' || args.studio === 'video' || args.studio === 'image')) {
        studio = args.studio;
      }
      if (Array.isArray(args.calls)) batchSize = args.calls.length;
      else if (Array.isArray(args.layers)) batchSize = args.layers.length;
    }
  }
  return {
    rpcMethod,
    isBatchJsonRpc: false,
    ...(toolName ? { toolName } : {}),
    ...(studio ? { studio } : {}),
    ...(typeof batchSize === 'number' ? { batchSize } : {}),
  };
}

export function getDiagnosticContext() {
  return diagContextStorage.getStore();
}

export function runWithDiagnosticContext(ctx, fn) {
  return diagContextStorage.run(ctx, fn);
}

export function updateDiagnosticContext(patch) {
  const store = diagContextStorage.getStore();
  if (!store || !patch || typeof patch !== 'object') return;
  Object.assign(store, patch);
}

export function attachWireByteCounter(res) {
  let resBytes = 0;
  const originalWrite = res.write;
  const originalEnd = res.end;

  const countChunk = (chunk, encoding) => {
    if (chunk === null || chunk === undefined) return;
    if (Buffer.isBuffer(chunk)) {
      resBytes += chunk.length;
    } else if (chunk instanceof Uint8Array) {
      resBytes += chunk.byteLength;
    } else if (typeof chunk === 'string') {
      const enc = typeof encoding === 'string' && encoding.length > 0 ? encoding : 'utf8';
      try {
        resBytes += Buffer.byteLength(chunk, enc);
      } catch {
        resBytes += Buffer.byteLength(chunk, 'utf8');
      }
    }
  };

  res.write = function wrappedWrite(...args) {
    countChunk(args[0], typeof args[1] === 'string' ? args[1] : undefined);
    return originalWrite.apply(this, args);
  };

  res.end = function wrappedEnd(...args) {
    countChunk(args[0], typeof args[1] === 'string' ? args[1] : undefined);
    return originalEnd.apply(this, args);
  };

  return {
    getBytes: () => resBytes,
  };
}

function rotateLogFileIfNeededSync(logPath, incomingBytes, maxBytes, maxFiles) {
  try {
    if (!fs.existsSync(logPath)) return;
    const stat = fs.statSync(logPath);
    if (stat.size + incomingBytes <= maxBytes) return;

    // Rotate .(maxFiles-1) -> remove, .(i-1) -> .i, base -> .1
    const dir = path.dirname(logPath);
    const ext = path.extname(logPath);
    const stem = path.basename(logPath, ext);

    if (maxFiles <= 1) {
      fs.truncateSync(logPath, 0);
      return;
    }

    const oldest = path.join(dir, `${stem}.${maxFiles - 1}${ext}`);
    if (fs.existsSync(oldest)) {
      try { fs.unlinkSync(oldest); } catch { /* ignore */ }
    }
    for (let i = maxFiles - 2; i >= 1; i--) {
      const src = path.join(dir, `${stem}.${i}${ext}`);
      const dst = path.join(dir, `${stem}.${i + 1}${ext}`);
      if (fs.existsSync(src)) {
        try { fs.renameSync(src, dst); } catch { /* ignore */ }
      }
    }
    const firstArchive = path.join(dir, `${stem}.1${ext}`);
    try { fs.renameSync(logPath, firstArchive); } catch { /* ignore */ }
  } catch {
    // Non-fatal
  }
}

function writeBatchSync(logPath, text, maxBytes, maxFiles) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    rotateLogFileIfNeededSync(logPath, Buffer.byteLength(text, 'utf8'), maxBytes, maxFiles);
    fs.appendFileSync(logPath, text, 'utf8');
  } catch {
    writeErrorCount += 1;
  }
}

async function flushQueueAsync() {
  if (flushing) return;
  flushing = true;
  try {
    while (queue.length > 0) {
      const batch = queue;
      queue = [];
      const byPath = new Map();
      for (const item of batch) {
        let entry = byPath.get(item.logPath);
        if (!entry) {
          entry = { lines: [], maxBytes: item.maxBytes, maxFiles: item.maxFiles };
          byPath.set(item.logPath, entry);
        }
        entry.lines.push(item.line);
      }
      for (const [logPath, entry] of byPath.entries()) {
        const chunk = entry.lines.join('');
        try {
          await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
          rotateLogFileIfNeededSync(logPath, Buffer.byteLength(chunk, 'utf8'), entry.maxBytes, entry.maxFiles);
          await fs.promises.appendFile(logPath, chunk, 'utf8');
        } catch {
          writeErrorCount += 1;
        }
      }
    }
  } finally {
    flushing = false;
    if (queue.length > 0 && !flushScheduled) {
      flushScheduled = true;
      setImmediate(() => {
        flushScheduled = false;
        void flushQueueAsync();
      });
    }
  }
}

function sanitizeRecord(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (k === 'error' || k === 'reason' || k === 'stderrTail') {
      out[k] = redactDiagnosticText(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function emitDiagnostic(record, options = {}) {
  try {
    const force = Boolean(options.force);
    if (!force && !isDiagnosticsEnabled()) return false;

    const logPath = options.logPath ? path.resolve(options.logPath) : getDiagnosticsLogPath();
    const limits = getRotationLimits();
    const maxBytes = typeof options.maxBytes === 'number' && options.maxBytes >= 1024 ? Math.floor(options.maxBytes) : limits.maxBytes;
    const maxFiles = typeof options.maxFiles === 'number' && options.maxFiles >= 1 ? Math.min(20, Math.floor(options.maxFiles)) : limits.maxFiles;

    const payload = sanitizeRecord({
      ts: new Date().toISOString(),
      ...record,
    });
    const line = JSON.stringify(payload) + '\n';

    if (options.sync) {
      writeBatchSync(logPath, line, maxBytes, maxFiles);
      return true;
    }

    if (queue.length >= DEFAULT_MAX_QUEUE) {
      droppedCount += 1;
      return false;
    }

    queue.push({ logPath, line, maxBytes, maxFiles });
    if (!flushScheduled) {
      flushScheduled = true;
      setImmediate(() => {
        flushScheduled = false;
        void flushQueueAsync();
      });
    }
    return true;
  } catch {
    return false;
  }
}

export async function flushDiagnostics() {
  while (queue.length > 0 || flushing) {
    if (!flushing) {
      await flushQueueAsync();
    } else {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

export function getDiagnosticsStats() {
  return {
    enabled: isDiagnosticsEnabled(),
    logPath: getDiagnosticsLogPath(),
    queued: queue.length,
    droppedCount,
    writeErrorCount,
  };
}

export function resetDiagnosticsStatsForTest() {
  droppedCount = 0;
  writeErrorCount = 0;
}

const installedExitHooks = new Set();

export function attachProcessExitDiagnostics(service) {
  if (installedExitHooks.has(service)) return;
  installedExitHooks.add(service);
  const startedAt = Date.now();
  let lastFatalKind;
  let lastFatalError;

  process.on('uncaughtExceptionMonitor', (err) => {
    lastFatalKind = 'uncaughtException';
    lastFatalError = redactDiagnosticText(err);
  });

  process.once('exit', (code) => {
    if (!isDiagnosticsEnabled() && code === 0) return;
    emitDiagnostic(
      {
        service,
        kind: 'process_event',
        event: 'exit',
        pid: process.pid,
        exitCode: code,
        uptimeMs: Date.now() - startedAt,
        status: code === 0 ? 'ok' : 'error',
        ...(lastFatalKind ? { errorKind: lastFatalKind } : code !== 0 ? { errorKind: 'process_exit' } : {}),
        ...(lastFatalError ? { error: lastFatalError } : {}),
      },
      { sync: true, force: code !== 0 }
    );
  });
}

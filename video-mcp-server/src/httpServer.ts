import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { VideoStudioWebSocketBridge } from './bridge.js';
import { warnIfDistStale } from './distFreshness.js';
import { loadVideoMcpEnv } from './envLoader.js';
import { startVideoTunnelMonitor } from './healthMonitor.js';
import {
  assertPathInsideDir,
  openVideoOutputFolderInOS,
  resolveVideoOutputDirs,
  type VideoOutputBucket,
} from './outputPaths.js';
import { VideoRenderPipeline } from './renderPipeline.js';
import { resolveRepoRoot } from './repoRoot.js';
import { VideoSessionStore, type VideoTabWorkflowStatus } from './sessionState.js';
import { registerVideoStudioTools, VIDEO_MCP_INSTRUCTIONS } from './tools.js';
import {
  deleteVideoCatalogEntry,
  exportCatalogBackupBundle,
  filterVideoCatalog,
  getVideoCatalogPath,
  importCatalogBackupBundle,
  loadCatalogSceneCode,
  loadVideoCatalog,
  resolveCatalogThumbnailPath,
  saveCatalogThumbnailBuffer,
} from './videoCatalog.js';

loadVideoMcpEnv();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = resolveRepoRoot(__dirname);
const ENV_VIDEO_MCP_PATH = path.join(REPO_ROOT, '.env.video-mcp');
const VIDEO_TOKENS_PATH = path.join(REPO_ROOT, '.video-mcp-tokens.json');

export const DEFAULT_VIDEO_MCP_PORT = 4120;
export const VIDEO_MCP_SERVER_NAME = 'vectormotion-video';

export interface VideoMcpEnvConfig {
  VIDEO_OAUTH_CLIENT_ID: string;
  VIDEO_OAUTH_CLIENT_SECRET: string;
  VIDEO_OAUTH_PASSCODE: string;
  VIDEO_MCP_HTTP_PORT: number;
}

interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scope: string;
  expiresAt: number;
}

interface TokenRecord {
  token: string;
  clientId: string;
  scope: string;
  expiresAt: number;
}

export function loadOrCreateVideoEnvMcp(envPath = ENV_VIDEO_MCP_PATH): VideoMcpEnvConfig {
  const existing: Record<string, string> = {};
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        existing[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
      }
    }
  }

  let dirty = !fs.existsSync(envPath);
  const clientId =
    existing.VIDEO_OAUTH_CLIENT_ID ||
    (() => {
      dirty = true;
      return `vmv_${crypto.randomBytes(8).toString('hex')}`;
    })();
  const clientSecret =
    existing.VIDEO_OAUTH_CLIENT_SECRET ||
    (() => {
      dirty = true;
      return crypto.randomBytes(24).toString('hex');
    })();
  const passcode =
    existing.VIDEO_OAUTH_PASSCODE ||
    (() => {
      dirty = true;
      return `vmv-${crypto.randomBytes(3).toString('hex')}`;
    })();
  const port = Number(
    process.env.VIDEO_MCP_HTTP_PORT || existing.VIDEO_MCP_HTTP_PORT || DEFAULT_VIDEO_MCP_PORT
  );

  if (dirty) {
    const content = [
      '# Auto-generated local OAuth 2.1 credentials for VectorMotion Video Studio MCP (Port 4120)',
      `VIDEO_OAUTH_CLIENT_ID=${clientId}`,
      `VIDEO_OAUTH_CLIENT_SECRET=${clientSecret}`,
      `VIDEO_OAUTH_PASSCODE=${passcode}`,
      `VIDEO_MCP_HTTP_PORT=${port}`,
      '',
    ].join('\n');
    fs.writeFileSync(envPath, content, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(envPath, 0o600);
    } catch {
      // Best effort on Windows
    }
  }

  return {
    VIDEO_OAUTH_CLIENT_ID: process.env.VIDEO_OAUTH_CLIENT_ID || clientId,
    VIDEO_OAUTH_CLIENT_SECRET: process.env.VIDEO_OAUTH_CLIENT_SECRET || clientSecret,
    VIDEO_OAUTH_PASSCODE: process.env.VIDEO_OAUTH_PASSCODE || passcode,
    VIDEO_MCP_HTTP_PORT: port,
  };
}

function loadTokens(tokensPath: string | null = VIDEO_TOKENS_PATH): Map<string, TokenRecord> {
  const map = new Map<string, TokenRecord>();
  if (!tokensPath || !fs.existsSync(tokensPath)) return map;
  try {
    const parsed = JSON.parse(fs.readFileSync(tokensPath, 'utf8')) as TokenRecord[];
    const now = Date.now();
    for (const rec of parsed) {
      if (rec && rec.token && rec.expiresAt > now) {
        map.set(rec.token, rec);
      }
    }
  } catch {
    // Ignore corrupt token store
  }
  return map;
}

function saveTokens(map: Map<string, TokenRecord>, tokensPath: string | null = VIDEO_TOKENS_PATH): void {
  if (!tokensPath) return;
  const now = Date.now();
  const valid = Array.from(map.values()).filter((t) => t.expiresAt > now);
  fs.writeFileSync(tokensPath, JSON.stringify(valid, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(tokensPath, 0o600);
  } catch {
    // Best effort on Windows
  }
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isTrustedLoopbackHubRequest(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress || '';
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
    return false;
  }
  const hdr = req.headers['x-vm-hub-key'];
  const provided = Array.isArray(hdr) ? hdr[0] : hdr || '';
  if (!provided) return false;
  if (process.env.VM_HUB_INTERNAL_KEY && timingSafeEqualString(provided, process.env.VM_HUB_INTERNAL_KEY)) {
    return true;
  }
  const hubEnvPath = path.join(REPO_ROOT, '.env.hub-mcp');
  if (fs.existsSync(hubEnvPath)) {
    try {
      for (const line of fs.readFileSync(hubEnvPath, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('HUB_INTERNAL_KEY=')) {
          const val = trimmed.slice('HUB_INTERNAL_KEY='.length).trim();
          if (val && timingSafeEqualString(provided, val)) return true;
        }
      }
    } catch { /* ignore */ }
  }
  return false;
}

function stripOptionalVideoPrefix(pathname: string): { normalizedPath: string; mountPrefix: string } {
  if (pathname === '/video' || pathname === '/video/') {
    return { normalizedPath: '/', mountPrefix: '/video' };
  }
  if (pathname.startsWith('/video/')) {
    return { normalizedPath: pathname.slice('/video'.length), mountPrefix: '/video' };
  }
  return { normalizedPath: pathname, mountPrefix: '' };
}

function normalizeMountPrefix(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '/') return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const hostOnly = hostHeader.split(',')[0].trim().replace(/^\[([^\]]+)\].*$/, '$1').split(':')[0].toLowerCase();
  return hostOnly === '127.0.0.1' || hostOnly === 'localhost' || hostOnly === '::1';
}

function getBaseUrl(req: IncomingMessage, port: number, mountPrefix: string): string {
  const xfProto = req.headers['x-forwarded-proto'];
  const xfHost = req.headers['x-forwarded-host'];
  const xfPrefixRaw = req.headers['x-forwarded-prefix'];
  const proto = Array.isArray(xfProto) ? xfProto[0] : xfProto;
  const host = Array.isArray(xfHost) ? xfHost[0] : xfHost || req.headers.host;
  const xfPrefix = Array.isArray(xfPrefixRaw) ? xfPrefixRaw[0] : xfPrefixRaw;
  let origin: string;
  if (proto && host) {
    origin = `${proto.split(',')[0].trim()}://${host.split(',')[0].trim()}`;
  } else if (host) {
    const inferredProto = host.includes('trycloudflare.com') ? 'https' : 'http';
    origin = `${inferredProto}://${host}`;
  } else {
    origin = process.env.VIDEO_PUBLIC_URL || `http://127.0.0.1:${port}`;
  }
  const effectivePrefix =
    normalizeMountPrefix(mountPrefix) ||
    normalizeMountPrefix(xfPrefix) ||
    (!isLoopbackHost(host) ? normalizeMountPrefix(process.env.VIDEO_PUBLIC_PREFIX) : '');
  return `${origin.replace(/\/+$/, '')}${effectivePrefix}`;
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, mcp-session-id, mcp-protocol-version'
  );
  res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

export const MAX_VIDEO_HTTP_BODY_BYTES = 50 * 1024 * 1024;
export const VIDEO_HTTP_KEEP_ALIVE_TIMEOUT_MS = 120_000;
export const VIDEO_HTTP_HEADERS_TIMEOUT_MS = 125_000;
export const VIDEO_HTTP_REQUEST_TIMEOUT_MS = 300_000;

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(maxBytes: number) {
    super(`Request payload exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))}MB).`);
    this.name = 'PayloadTooLargeError';
  }
}

export async function readRawBody(
  req: IncomingMessage,
  maxBytes = MAX_VIDEO_HTTP_BODY_BYTES
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        aborted = true;
        reject(new PayloadTooLargeError(maxBytes));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  const digest = crypto.createHash('sha256').update(verifier).digest('base64url');
  return digest === challenge;
}

export function isValidOAuthRedirectUri(rawUri: string): boolean {
  if (!rawUri || typeof rawUri !== 'string') return false;
  try {
    const parsed = new URL(rawUri);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isLocalhostRequest(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress || '';
  const isLoopback =
    remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const hasForwarded = Boolean(req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip']);
  const originHeader = req.headers.origin;
  let originAllowed = true;
  if (originHeader) {
    try {
      const parsedOrigin = new URL(originHeader);
      originAllowed =
        parsedOrigin.hostname === 'localhost' ||
        parsedOrigin.hostname === '127.0.0.1' ||
        parsedOrigin.hostname === '[::1]';
    } catch {
      originAllowed = false;
    }
  }
  return isLoopback && !hasForwarded && originAllowed;
}

function renderAuthorizeHtml(params: {
  actionPath: string;
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  error?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize VectorMotion Video Studio MCP</title>
  <style>
    body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b0d12; color:#e6ecf8; font-family:system-ui,-apple-system,sans-serif; }
    .card { width:100%; max-width:420px; background:#10141c; border:1px solid #1f2636; border-radius:14px; padding:28px; box-shadow:0 20px 50px rgba(0,0,0,.5); }
    h1 { margin:0 0 8px; font-size:19px; color:#f8fafc; }
    p { margin:0 0 20px; font-size:13px; color:#94a3b8; line-height:1.5; }
    .meta { background:#0b0d12; border:1px solid #1f2636; border-radius:8px; padding:12px; font-size:12px; color:#94a3b8; margin-bottom:18px; word-break:break-all; }
    label { display:block; font-size:13px; font-weight:600; margin-bottom:8px; color:#e2e8f0; }
    input[type=password] { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; border:1px solid #242b3d; background:#0b0d12; color:#f8fafc; font-size:14px; outline:none; }
    input[type=password]:focus { border-color:#3b82f6; }
    button { width:100%; margin-top:16px; padding:11px; border:0; border-radius:8px; background:#2563eb; color:#ffffff; font-weight:600; font-size:14px; cursor:pointer; }
    button:hover { background:#3b82f6; }
    .err { background:#3b161b; border:1px solid #7f1d1d; color:#fecaca; padding:10px 12px; border-radius:8px; font-size:13px; margin-bottom:14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>VectorMotion Video Studio MCP</h1>
    <p>Enter your local approval passcode from <code>.env.video-mcp</code> to authorize this Video MCP session (Port 4120).</p>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ''}
    <div class="meta">
      <div><strong>Server:</strong> ${VIDEO_MCP_SERVER_NAME}</div>
      <div><strong>Client:</strong> ${escapeHtml(params.clientId)}</div>
      <div><strong>Scope:</strong> ${escapeHtml(params.scope || 'mcp:tools')}</div>
    </div>
    <form method="POST" action="${escapeHtml(params.actionPath)}">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <label for="passcode">Approval Passcode</label>
      <input id="passcode" name="passcode" type="password" required autofocus placeholder="Enter VIDEO_OAUTH_PASSCODE" />
      <button type="submit">Approve &amp; Connect Video MCP</button>
    </form>
  </div>
</body>
</html>`;
}

export interface VideoMcpHttpAppOptions {
  config?: VideoMcpEnvConfig;
  sessionStore?: VideoSessionStore;
  bridge?: VideoStudioWebSocketBridge;
  renderPipeline?: VideoRenderPipeline;
  /** Enable disk workspace persistence (`video-workspace-state.json`). Default false for isolated tests. */
  persistWorkspace?: boolean;
  /** Pass null to keep tokens strictly in memory (ideal for isolated tests). */
  tokensPath?: string | null;
}

const FOLDER_PICKER_PS_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Select Default Exports Folder for VectorMotion Video Studio'
$dialog.UseDescriptionForTitle = $true
if ($env:VM_INITIAL_DIR -and (Test-Path $env:VM_INITIAL_DIR)) {
  $dialog.SelectedPath = $env:VM_INITIAL_DIR
}
$top = New-Object System.Windows.Forms.Form
$top.TopMost = $true
$result = $dialog.ShowDialog($top)
$top.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
  Write-Output $dialog.SelectedPath
}
`.trim();

const FOLDER_PICKER_PS_ENCODED = Buffer.from(FOLDER_PICKER_PS_SCRIPT, 'utf16le').toString('base64');

async function pickFolderOnWindows(initialDir: string): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  return new Promise<string | null>((resolve) => {
    let stdout = '';
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', FOLDER_PICKER_PS_ENCODED],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true,
        env: { ...process.env, VM_INITIAL_DIR: initialDir },
      }
    );
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.on('error', () => resolve(null));
    child.on('close', () => {
      const selected = stdout.trim().split(/\r?\n/).pop()?.trim() || '';
      resolve(selected || null);
    });
  });
}

function getArtifactMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  return 'application/octet-stream';
}

function streamLocalArtifactFile(req: IncomingMessage, res: ServerResponse, filePath: string): void {
  if (!fs.existsSync(filePath)) {
    sendJson(res, 404, { error: 'Artifact not found' });
    return;
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    sendJson(res, 404, { error: 'Artifact is not a regular file' });
    return;
  }

  const mime = getArtifactMimeType(filePath);
  const total = stat.size;
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': mime,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    'Accept-Ranges': 'bytes',
    'Content-Length': total,
    'Content-Type': mime,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
}

export function createVideoMcpHttpApp(options?: VideoMcpHttpAppOptions): {
  httpServer: http.Server;
  sessionStore: VideoSessionStore;
  bridge: VideoStudioWebSocketBridge;
  renderPipeline: VideoRenderPipeline;
  config: VideoMcpEnvConfig;
  stopCleanup: () => void;
} {
  const cfg = options?.config ?? loadOrCreateVideoEnvMcp();
  const sessionStore =
    options?.sessionStore ??
    new VideoSessionStore({ persist: Boolean(options?.persistWorkspace) });
  const bridge = options?.bridge ?? new VideoStudioWebSocketBridge(sessionStore, cfg.VIDEO_MCP_HTTP_PORT);
  const renderPipeline =
    options?.renderPipeline ??
    new VideoRenderPipeline(sessionStore, bridge, cfg.VIDEO_MCP_HTTP_PORT);
  const tokensPath = options?.tokensPath === undefined ? VIDEO_TOKENS_PATH : options.tokensPath;
  const authCodes = new Map<string, AuthCodeRecord>();
  const tokens = loadTokens(tokensPath);
  const registeredClients = new Map<
    string,
    { client_id: string; client_secret?: string; redirect_uris: string[] }
  >();
  registeredClients.set(cfg.VIDEO_OAUTH_CLIENT_ID, {
    client_id: cfg.VIDEO_OAUTH_CLIENT_ID,
    client_secret: cfg.VIDEO_OAUTH_CLIENT_SECRET,
    redirect_uris: [],
  });

  const pruneExpired = () => {
    const now = Date.now();
    for (const [codeKey, rec] of authCodes.entries()) {
      if (rec.expiresAt <= now) authCodes.delete(codeKey);
    }
    let tokensPruned = false;
    for (const [tokKey, rec] of tokens.entries()) {
      if (rec.expiresAt <= now) {
        tokens.delete(tokKey);
        tokensPruned = true;
      }
    }
    if (tokensPruned) saveTokens(tokens, tokensPath);
  };

  const cleanupTimer = setInterval(pruneExpired, 5 * 60_000);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  const httpServer = http.createServer(async (req, res) => {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${cfg.VIDEO_MCP_HTTP_PORT}`);
    const { normalizedPath: pathname, mountPrefix } = stripOptionalVideoPrefix(url.pathname);
    const baseUrl = getBaseUrl(req, cfg.VIDEO_MCP_HTTP_PORT, mountPrefix);

    try {
      if (req.method === 'GET' && pathname === '/health') {
        const health = bridge.getHealth();
        sendJson(res, 200, {
          ok: true,
          service: VIDEO_MCP_SERVER_NAME,
          port: cfg.VIDEO_MCP_HTTP_PORT,
          bridgeConnected: health.wsConnected,
          ...health,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/state') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: session state is localhost-only.' });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const tabIdParam = url.searchParams.get('tabId') || undefined;
        sendJson(res, 200, { ok: true, snapshot: sessionStore.getSnapshot(tabIdParam) });
        return;
      }

      if (req.method === 'POST' && pathname === '/open-output-folder') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, {
            error: 'Forbidden: video output folder can only be opened from localhost.',
          });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const raw = await readRawBody(req, 64 * 1024);
        let bucket: VideoOutputBucket = 'root';
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw) as { bucket?: string };
            if (parsed.bucket === 'drafts' || parsed.bucket === 'exports') {
              bucket = parsed.bucket;
            }
          } catch {
            // default to root
          }
        }
        const opened = await openVideoOutputFolderInOS(bucket);
        sendJson(res, 200, { ok: opened.opened, ...opened });
        return;
      }

      if (req.method === 'POST' && pathname === '/render/retry') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Local requests only' }); return; }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        const {jobId} = JSON.parse(await readRawBody(req, 4096));
        const ok = typeof jobId === 'string' && renderPipeline.retryExport(jobId);
        sendJson(res, ok ? 200 : 409, {ok});
        return;
      }

      if (req.method === 'POST' && pathname === '/render/start') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: render triggers are localhost-only.' });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const raw = await readRawBody(req, 64 * 1024);
        let tier: 'draft' | 'final' = 'draft';
        let tabId: string | undefined;
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw) as { tier?: string; tabId?: string };
            if (parsed.tier === 'final') tier = 'final';
            if (typeof parsed.tabId === 'string' && parsed.tabId.trim()) tabId = parsed.tabId.trim();
          } catch {
            // default draft
          }
        }
        const tabState = sessionStore.getTabState(tabId);
        if (!tabState.scene) {
          sendJson(res, 400, {
            ok: false,
            error: 'No active video scene in this tab. Create or load a scene first.',
          });
          return;
        }
        if (tier === 'draft') {
          if (renderPipeline.isDraftBusy()) {
            sendJson(res, 409, { ok: false, error: 'A Draft Preview render is already in progress.' });
            return;
          }
          void renderPipeline.renderDraft({ tabId: tabState.tabId });
          sendJson(res, 202, {
            ok: true,
            accepted: true,
            tier: 'draft',
            tabId: tabState.tabId,
            snapshot: sessionStore.getSnapshot(tabState.tabId),
          });
          return;
        }
        const queued = renderPipeline.enqueueFinalExport({ tabId: tabState.tabId });
        if (!queued.ok) {
          sendJson(res, 400, queued);
          return;
        }
        sendJson(res, 202, {
          ...queued,
          accepted: true,
          tier: 'final',
          snapshot: sessionStore.getSnapshot(tabState.tabId),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/render/queue') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: export queue is localhost-only.' });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const raw = await readRawBody(req, 64 * 1024);
        let body: {
          tabIds?: string[];
          tabId?: string;
          queueReady?: boolean;
          onlyReady?: boolean;
        } = {};
        if (raw.trim()) {
          try {
            body = JSON.parse(raw) as typeof body;
          } catch {
            // default empty
          }
        }
        let targetIds: string[] = [];
        if (Array.isArray(body.tabIds) && body.tabIds.length > 0) {
          targetIds = body.tabIds;
        } else if (body.queueReady) {
          targetIds = sessionStore
            .listTabs()
            .filter((t) =>
              t.hasScene &&
              (body.onlyReady
                ? t.status === 'ready' && t.auditStatus === 'pass'
                : t.status === 'ready' || t.status === 'in_progress')
            )
            .map((t) => t.tabId);
        } else {
          targetIds = [body.tabId || sessionStore.getActiveTabId()];
        }
        const results = targetIds.map((id) => renderPipeline.enqueueFinalExport({ tabId: id }));
        const queuedCount = results.filter((r) => r.ok).length;
        sendJson(res, queuedCount > 0 ? 202 : 400, {
          ok: queuedCount > 0,
          queuedCount,
          results,
          snapshot: sessionStore.getSnapshot(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/render/wake-lock') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: wake lock settings are localhost-only.' });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const raw = await readRawBody(req, 16 * 1024);
        let enabled = true;
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw) as { enabled?: boolean };
            if (typeof parsed.enabled === 'boolean') enabled = parsed.enabled;
          } catch {
            // default true
          }
        }
        const wakeLockActive = renderPipeline.setKeepAwakeEnabled(enabled);
        sendJson(res, 200, { ok: true, keepAwakeEnabled: enabled, wakeLockActive });
        return;
      }

      if (req.method === 'POST' && pathname === '/choose-exports-folder') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: folder selection is localhost-only.' });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const selected = await pickFolderOnWindows(sessionStore.getEffectiveExportsDir());
        if (selected) {
          sessionStore.setCustomExportsDir(selected);
          bridge.broadcastStateSync();
        }
        sendJson(res, 200, {
          ok: true,
          selected: Boolean(selected),
          exportsDir: sessionStore.getEffectiveExportsDir(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/tabs/create') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: tab controls are localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        const raw = await readRawBody(req, 32 * 1024);
        const body = raw.trim() ? (JSON.parse(raw) as { title?: string }) : {};
        const tab = sessionStore.createTab({ title: body.title, switchTo: true });
        bridge.broadcastStateSync();
        sendJson(res, 200, { ok: true, tab, snapshot: sessionStore.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/tabs/switch') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: tab controls are localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        const raw = await readRawBody(req, 16 * 1024);
        const body = raw.trim() ? (JSON.parse(raw) as { tabId?: string }) : {};
        if (!body.tabId) {
          sendJson(res, 400, { ok: false, error: 'Missing tabId' });
          return;
        }
        const tab = sessionStore.switchTab(body.tabId);
        bridge.broadcastStateSync();
        sendJson(res, 200, { ok: true, tab, snapshot: sessionStore.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/tabs/close') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: tab controls are localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        const raw = await readRawBody(req, 16 * 1024);
        const body = raw.trim() ? (JSON.parse(raw) as { tabId?: string }) : {};
        if (!body.tabId) {
          sendJson(res, 400, { ok: false, error: 'Missing tabId' });
          return;
        }
        const result = sessionStore.closeTab(body.tabId);
        bridge.broadcastStateSync();
        sendJson(res, 200, { ok: true, ...result, snapshot: sessionStore.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/tabs/status') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: tab controls are localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        const raw = await readRawBody(req, 16 * 1024);
        const body = raw.trim()
          ? (JSON.parse(raw) as { tabId?: string; status?: VideoTabWorkflowStatus })
          : {};
        if (body.status !== 'in_progress' && body.status !== 'ready') {
          sendJson(res, 400, { ok: false, error: 'status must be "in_progress" or "ready"' });
          return;
        }
        const tab = sessionStore.setTabStatus(body.status, body.tabId);
        bridge.broadcastStateSync();
        sendJson(res, 200, { ok: true, tab, snapshot: sessionStore.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/catalog/load') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: catalog loading is localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        const raw = await readRawBody(req, 16 * 1024);
        const body = raw.trim()
          ? (JSON.parse(raw) as { id?: string; tabId?: string; newTab?: boolean })
          : {};
        if (!body.id) {
          sendJson(res, 400, { ok: false, error: 'Missing catalog id' });
          return;
        }
        const entry = loadVideoCatalog().find((e) => e.id === body.id!.trim());
        const savedCode = entry ? loadCatalogSceneCode(entry.id) : null;
        if (!entry || !savedCode) {
          sendJson(res, 404, { ok: false, error: 'Saved scene source code not found on disk.' });
          return;
        }
        const existingTarget = body.newTab ? null : sessionStore.getTabState(body.tabId);
        const isBusyExportTab =
          existingTarget &&
          (existingTarget.status === 'rendering' || existingTarget.status === 'queued');
        const targetTab =
          body.newTab || isBusyExportTab
            ? sessionStore.createTab({ title: entry.title, switchTo: true })
            : existingTarget!;
        sessionStore.updateSettings(
          {
            resolution: entry.resolution,
            aspectRatio: entry.aspectRatio ?? '16:9',
            fps: entry.fps,
            durationSec: entry.durationSec,
            loopMode: entry.loopMode,
            backgroundMode: entry.backgroundMode,
          },
          targetTab.tabId
        );
        sessionStore.setScene(
          {
            sceneId: entry.id,
            title: entry.title,
            engine: entry.engine,
            code: savedCode,
            description: entry.summary,
            niche: entry.niche,
            tags: entry.tags,
            saveToCatalogDraft: false,
          },
          targetTab.tabId
        );
        bridge.broadcastStateSync();
        sendJson(res, 200, { ok: true, tabId: targetTab.tabId, snapshot: sessionStore.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/render/pause') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: render pause is localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        sendJson(res, 200, {
          ...renderPipeline.pauseActiveExport(),
          snapshot: sessionStore.getSnapshot(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/render/resume') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: render resume is localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        sendJson(res, 200, {
          ...renderPipeline.resumeActiveExport(),
          snapshot: sessionStore.getSnapshot(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/render/cancel') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: render cancellation is localhost-only.' });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const raw = await readRawBody(req, 16 * 1024);
        let jobId: string | undefined;
        let tier: 'draft' | 'final' | undefined;
        let tabId: string | undefined;
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw) as { jobId?: string; tier?: 'draft' | 'final'; tabId?: string };
            jobId = parsed.jobId;
            tier = parsed.tier;
            tabId = typeof parsed.tabId === 'string' && parsed.tabId.trim() ? parsed.tabId.trim() : undefined;
          } catch {
            // cancel all
          }
        }
        const result = await renderPipeline.cancelActiveRender({ jobId, tier });
        sendJson(res, 200, { ok: true, ...result, snapshot: sessionStore.getSnapshot(tabId) });
        return;
      }

      if (req.method === 'POST' && pathname === '/audit/run') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: video audit endpoint is localhost-only.' });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const raw = await readRawBody(req, 64 * 1024);
        let includePixelProbe = true;
        let tabId: string | undefined;
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw) as { includePixelProbe?: boolean; tabId?: string };
            if (parsed.includePixelProbe === false) includePixelProbe = false;
            if (typeof parsed.tabId === 'string' && parsed.tabId.trim()) tabId = parsed.tabId.trim();
          } catch {
            // default true
          }
        }
        const result = await renderPipeline.runSceneAudit({ tabId, includePixelProbe });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/artifacts/thumbs/')) {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: thumbnails are localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        const rawName = decodeURIComponent(pathname.slice('/artifacts/thumbs/'.length));
        const targetPath = resolveCatalogThumbnailPath(rawName);
        if (!targetPath) {
          sendJson(res, 404, { error: 'Thumbnail not found' });
          return;
        }
        streamLocalArtifactFile(req, res, targetPath);
        return;
      }

      if (
        req.method === 'GET' &&
        (pathname.startsWith('/artifacts/drafts/') || pathname.startsWith('/artifacts/exports/'))
      ) {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: video artifacts are localhost-only.' });
          return;
        }
        const isDraftBucket = pathname.startsWith('/artifacts/drafts/');
        const prefix = isDraftBucket ? '/artifacts/drafts/' : '/artifacts/exports/';
        const rawName = decodeURIComponent(pathname.slice(prefix.length));
        if (!rawName || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
          sendJson(res, 400, { error: 'Invalid artifact filename.' });
          return;
        }
        if (!isDraftBucket) {
          const resolvedExport = renderPipeline.resolveExportedFilePath(rawName);
          if (resolvedExport) {
            streamLocalArtifactFile(req, res, resolvedExport);
            return;
          }
        }
        const dirs = resolveVideoOutputDirs();
        const baseDir = isDraftBucket ? dirs.draftsDir : sessionStore.getEffectiveExportsDir() || dirs.exportsDir;
        const targetPath = path.join(baseDir, rawName);
        assertPathInsideDir(baseDir, targetPath);
        streamLocalArtifactFile(req, res, targetPath);
        return;
      }

      if (req.method === 'POST' && pathname === '/catalog/thumbnail') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: catalog thumbnails are localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        const raw = await readRawBody(req, 2 * 1024 * 1024);
        const body = raw.trim() ? (JSON.parse(raw) as { id?: string; dataUrl?: string }) : {};
        if (!body.id || !body.dataUrl || !body.dataUrl.includes('base64,')) {
          sendJson(res, 400, { ok: false, error: 'Missing id or base64 dataUrl' });
          return;
        }
        const b64 = body.dataUrl.split('base64,').pop() || '';
        const savedName = saveCatalogThumbnailBuffer(body.id, Buffer.from(b64, 'base64'));
        sendJson(res, 200, {
          ok: Boolean(savedName),
          thumbnailFilename: savedName,
          thumbnailUrl: savedName
            ? `http://127.0.0.1:${cfg.VIDEO_MCP_HTTP_PORT}/artifacts/thumbs/${encodeURIComponent(savedName)}?v=${Date.now()}`
            : null,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/catalog/export') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: catalog backup export is localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        sendJson(res, 200, exportCatalogBackupBundle());
        return;
      }

      if (req.method === 'POST' && pathname === '/catalog/import') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: catalog backup import is localhost-only.' });
          return;
        }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        const raw = await readRawBody(req, MAX_VIDEO_HTTP_BODY_BYTES);
        const parsed = JSON.parse(raw || '{}') as { entries?: unknown[] };
        const resImport = importCatalogBackupBundle(parsed);
        bridge.broadcastStateSync();
        sendJson(res, 200, { ok: true, ...resImport });
        return;
      }

      if (req.method === 'GET' && pathname === '/catalog') {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: video catalog is localhost-only.' });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const all = loadVideoCatalog();
        const engineParam = url.searchParams.get('engine');
        const bgParam = url.searchParams.get('backgroundMode');
        const entries = filterVideoCatalog(all, {
          query: url.searchParams.get('q') || undefined,
          niche: url.searchParams.get('niche') || undefined,
          engine:
            engineParam === '3d-webgl' || engineParam === '2d-canvas' ? engineParam : undefined,
          backgroundMode:
            bgParam === 'studio' ||
            bgParam === 'black' ||
            bgParam === 'greenscreen' ||
            bgParam === 'transparent'
              ? bgParam
              : undefined,
        }).map((entry) => {
          const thumbCandidate =
            entry.thumbnailFilename || `${entry.id.replace(/[^a-zA-Z0-9_-]/g, '_')}.jpg`;
          const existsOnDisk = Boolean(resolveCatalogThumbnailPath(thumbCandidate));
          return {
            ...entry,
            ...(existsOnDisk
              ? {
                  thumbnailFilename: thumbCandidate,
                  thumbnailUrl: `http://127.0.0.1:${cfg.VIDEO_MCP_HTTP_PORT}/artifacts/thumbs/${encodeURIComponent(
                    thumbCandidate
                  )}?v=${encodeURIComponent(entry.updatedAt || entry.createdAt)}`,
                }
              : {}),
          };
        });
        sendJson(res, 200, {
          ok: true,
          count: entries.length,
          totalCount: all.length,
          catalogPath: getVideoCatalogPath(),
          entries,
        });
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/catalog/')) {
        if (!isLocalhostRequest(req)) {
          sendJson(res, 403, { error: 'Forbidden: video catalog deletion is localhost-only.' });
          return;
        }
        if (req.headers.origin) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        }
        const rawId = decodeURIComponent(pathname.slice('/catalog/'.length)).trim();
        if (!rawId || rawId.includes('/') || rawId.includes('\\')) {
          sendJson(res, 400, { ok: false, error: 'Invalid catalog entry id.' });
          return;
        }
        const result = deleteVideoCatalogEntry(rawId);
        if (result.deleted) {
          bridge.broadcastStateSync();
        }
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // RFC 9728 Protected Resource Metadata (supports root and path-inserted /video forms)
      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp' ||
          pathname === '/.well-known/oauth-protected-resource/video' ||
          pathname === '/.well-known/oauth-protected-resource/video/mcp')
      ) {
        const effectiveBase =
          pathname.includes('/video') && !baseUrl.endsWith('/video') ? `${baseUrl}/video` : baseUrl;
        sendJson(res, 200, {
          resource: `${effectiveBase}/mcp`,
          authorization_servers: [effectiveBase],
          bearer_methods_supported: ['header'],
          scopes_supported: ['mcp:tools'],
        });
        return;
      }

      // RFC 8414 Authorization Server Metadata (supports root and path-inserted /video forms)
      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-authorization-server' ||
          pathname === '/.well-known/oauth-authorization-server/video' ||
          pathname === '/.well-known/openid-configuration' ||
          pathname === '/.well-known/openid-configuration/video')
      ) {
        const effectiveBase =
          pathname.endsWith('/video') && !baseUrl.endsWith('/video') ? `${baseUrl}/video` : baseUrl;
        sendJson(res, 200, {
          issuer: effectiveBase,
          authorization_endpoint: `${effectiveBase}/authorize`,
          token_endpoint: `${effectiveBase}/token`,
          registration_endpoint: `${effectiveBase}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: [
            'client_secret_basic',
            'client_secret_post',
            'none',
          ],
          scopes_supported: ['mcp:tools'],
        });
        return;
      }

      // RFC 7591 Dynamic Client Registration
      if (req.method === 'POST' && pathname === '/register') {
        const raw = await readRawBody(req);
        let body: {
          redirect_uris?: unknown;
          client_name?: string;
          token_endpoint_auth_method?: string;
        } = {};
        if (raw && raw.trim()) {
          try {
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              sendJson(res, 400, {
                error: 'invalid_client_metadata',
                error_description: 'Registration payload must be a JSON object',
              });
              return;
            }
            body = parsed as typeof body;
          } catch {
            sendJson(res, 400, {
              error: 'invalid_client_metadata',
              error_description: 'Invalid JSON body',
            });
            return;
          }
        }

        const redirectUris: string[] = [];
        if (body.redirect_uris !== undefined) {
          if (!Array.isArray(body.redirect_uris)) {
            sendJson(res, 400, {
              error: 'invalid_redirect_uri',
              error_description: 'redirect_uris must be an array of valid http(s) URLs',
            });
            return;
          }
          for (const entry of body.redirect_uris) {
            if (typeof entry !== 'string' || !isValidOAuthRedirectUri(entry)) {
              sendJson(res, 400, {
                error: 'invalid_redirect_uri',
                error_description: 'Each redirect_uri must be a valid http(s) URL',
              });
              return;
            }
            redirectUris.push(entry);
          }
        }

        const authMethod =
          body.token_endpoint_auth_method === 'none'
            ? 'none'
            : body.token_endpoint_auth_method === 'client_secret_basic'
              ? 'client_secret_basic'
              : 'client_secret_post';
        const clientId = `vmv_dyn_${crypto.randomBytes(6).toString('hex')}`;
        const clientSecret =
          authMethod === 'none' ? undefined : crypto.randomBytes(20).toString('hex');
        registeredClients.set(clientId, {
          client_id: clientId,
          ...(clientSecret ? { client_secret: clientSecret } : {}),
          redirect_uris: redirectUris,
        });
        sendJson(res, 201, {
          client_id: clientId,
          ...(clientSecret ? { client_secret: clientSecret } : {}),
          client_name:
            typeof body.client_name === 'string' && body.client_name.trim()
              ? body.client_name.trim()
              : 'Gemini Video MCP Client',
          redirect_uris: redirectUris,
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: authMethod,
        });
        return;
      }

      // OAuth 2.1 Authorization Endpoint (GET)
      if (req.method === 'GET' && pathname === '/authorize') {
        const clientId = url.searchParams.get('client_id') || '';
        const redirectUri = url.searchParams.get('redirect_uri') || '';
        const state = url.searchParams.get('state') || '';
        const scope = url.searchParams.get('scope') || 'mcp:tools';
        const codeChallenge = url.searchParams.get('code_challenge') || '';
        const codeChallengeMethod = url.searchParams.get('code_challenge_method') || 'S256';

        if (!clientId || !redirectUri) {
          sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'Missing client_id or redirect_uri',
          });
          return;
        }
        if (!isValidOAuthRedirectUri(redirectUri)) {
          sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'Invalid redirect_uri: must be a valid http(s) URL',
          });
          return;
        }
        const registered = registeredClients.get(clientId);
        if (
          registered &&
          registered.redirect_uris.length > 0 &&
          !registered.redirect_uris.includes(redirectUri)
        ) {
          sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'redirect_uri is not registered for this client_id',
          });
          return;
        }
        sendHtml(
          res,
          200,
          renderAuthorizeHtml({
            actionPath: `${baseUrl}/authorize`,
            clientId,
            redirectUri,
            state,
            scope,
            codeChallenge,
            codeChallengeMethod,
          })
        );
        return;
      }

      // OAuth 2.1 Authorization Endpoint (POST)
      if (req.method === 'POST' && pathname === '/authorize') {
        pruneExpired();
        const raw = await readRawBody(req);
        const form = new URLSearchParams(raw);
        const clientId = form.get('client_id') || '';
        const redirectUri = form.get('redirect_uri') || '';
        const state = form.get('state') || '';
        const scope = form.get('scope') || 'mcp:tools';
        const codeChallenge = form.get('code_challenge') || '';
        const codeChallengeMethod = form.get('code_challenge_method') || 'S256';
        const passcode = form.get('passcode') || '';

        if (!clientId || !isValidOAuthRedirectUri(redirectUri)) {
          sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'Invalid client_id or redirect_uri',
          });
          return;
        }
        const registered = registeredClients.get(clientId);
        if (
          registered &&
          registered.redirect_uris.length > 0 &&
          !registered.redirect_uris.includes(redirectUri)
        ) {
          sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'redirect_uri is not registered for this client_id',
          });
          return;
        }

        if (!timingSafeEqualString(passcode, cfg.VIDEO_OAUTH_PASSCODE)) {
          sendHtml(
            res,
            403,
            renderAuthorizeHtml({
              actionPath: `${baseUrl}/authorize`,
              clientId,
              redirectUri,
              state,
              scope,
              codeChallenge,
              codeChallengeMethod,
              error: 'Invalid passcode. Check .env.video-mcp for VIDEO_OAUTH_PASSCODE.',
            })
          );
          return;
        }

        const code = crypto.randomBytes(24).toString('base64url');
        authCodes.set(code, {
          clientId,
          redirectUri,
          codeChallenge: codeChallenge || undefined,
          codeChallengeMethod: codeChallengeMethod || undefined,
          scope,
          expiresAt: Date.now() + 5 * 60_000,
        });

        const dest = new URL(redirectUri);
        dest.searchParams.set('code', code);
        if (state) dest.searchParams.set('state', state);
        res.writeHead(302, { Location: dest.toString() });
        res.end();
        return;
      }

      // OAuth 2.1 Token Endpoint
      if (req.method === 'POST' && pathname === '/token') {
        pruneExpired();
        const raw = await readRawBody(req);
        const contentType = req.headers['content-type'] || '';
        let params: URLSearchParams;
        if (contentType.includes('application/json')) {
          try {
            const parsed = JSON.parse(raw || '{}');
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              sendJson(res, 400, { error: 'invalid_request', error_description: 'Invalid JSON body' });
              return;
            }
            params = new URLSearchParams(parsed as Record<string, string>);
          } catch {
            sendJson(res, 400, { error: 'invalid_request', error_description: 'Invalid JSON body' });
            return;
          }
        } else {
          params = new URLSearchParams(raw);
        }

        let clientId = params.get('client_id') || '';
        let clientSecret = params.get('client_secret') || '';
        const authHeader = req.headers.authorization;
        if (authHeader?.startsWith('Basic ')) {
          const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
          const sep = decoded.indexOf(':');
          if (sep >= 0) {
            clientId = decodeURIComponent(decoded.slice(0, sep));
            clientSecret = decodeURIComponent(decoded.slice(sep + 1));
          }
        }

        const grantType = params.get('grant_type');
        const code = params.get('code') || '';
        const redirectUri = params.get('redirect_uri') || '';
        const codeVerifier = params.get('code_verifier') || '';

        if (grantType !== 'authorization_code') {
          sendJson(res, 400, { error: 'unsupported_grant_type' });
          return;
        }

        const record = authCodes.get(code);
        authCodes.delete(code);
        if (!record || record.expiresAt < Date.now()) {
          sendJson(res, 400, {
            error: 'invalid_grant',
            error_description: 'Invalid or expired code',
          });
          return;
        }

        if (clientId && clientId !== record.clientId) {
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' });
          return;
        }
        if (record.redirectUri !== redirectUri) {
          sendJson(res, 400, {
            error: 'invalid_grant',
            error_description: 'redirect_uri mismatch',
          });
          return;
        }
        if (record.codeChallenge) {
          if (!codeVerifier || !verifyPkceS256(codeVerifier, record.codeChallenge)) {
            sendJson(res, 400, {
              error: 'invalid_grant',
              error_description: 'PKCE code_verifier mismatch',
            });
            return;
          }
        }

        const effectiveClientId = clientId || record.clientId;
        const registered = registeredClients.get(effectiveClientId);
        if (registered?.client_secret) {
          if (!clientSecret || !timingSafeEqualString(registered.client_secret, clientSecret)) {
            sendJson(res, 401, { error: 'invalid_client' });
            return;
          }
        }

        const accessToken = crypto.randomBytes(32).toString('base64url');
        const expiresIn = 86_400;
        tokens.set(accessToken, {
          token: accessToken,
          clientId: effectiveClientId,
          scope: record.scope,
          expiresAt: Date.now() + expiresIn * 1000,
        });
        saveTokens(tokens, tokensPath);

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: expiresIn,
          scope: record.scope,
        });
        return;
      }

      // Protected MCP Streamable HTTP Endpoint
      if (pathname === '/mcp') {
        if (!isTrustedLoopbackHubRequest(req)) {
          const authHeader = req.headers.authorization || '';
          const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
          const tokenRecord = bearer ? tokens.get(bearer) : undefined;
          if (!tokenRecord || tokenRecord.expiresAt < Date.now()) {
            if (bearer) tokens.delete(bearer);
            res.writeHead(401, {
              'Content-Type': 'application/json; charset=utf-8',
              'WWW-Authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
            });
            res.end(JSON.stringify({ error: 'unauthorized' }));
            return;
          }
        }

        if (req.method === 'POST') {
          bridge.updateHealth({ lastMcpRequestAt: Date.now() });
          const raw = await readRawBody(req, MAX_VIDEO_HTTP_BODY_BYTES);
          let parsedBody: unknown = undefined;
          if (raw) {
            try {
              parsedBody = JSON.parse(raw);
            } catch (parseErr) {
              sendJson(res, 400, {
                jsonrpc: '2.0',
                error: {
                  code: -32700,
                  message: `Invalid JSON body: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
                },
                id: null,
              });
              return;
            }
          }

          const mcpServer = new McpServer(
            {
              name: VIDEO_MCP_SERVER_NAME,
              version: '1.0.0',
            },
            {
              instructions: VIDEO_MCP_INSTRUCTIONS,
            }
          );
          registerVideoStudioTools(mcpServer, sessionStore, bridge, renderPipeline);

          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });

          res.on('close', () => {
            void transport.close().catch(() => {});
            void mcpServer.close().catch(() => {});
          });

          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }

        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed in stateless mode.' },
            id: null,
          })
        );
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        if (!res.headersSent) sendJson(res, 413, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) sendJson(res, 500, { error: message });
    }
  });

  httpServer.keepAliveTimeout = VIDEO_HTTP_KEEP_ALIVE_TIMEOUT_MS;
  httpServer.headersTimeout = VIDEO_HTTP_HEADERS_TIMEOUT_MS;
  httpServer.requestTimeout = VIDEO_HTTP_REQUEST_TIMEOUT_MS;
  httpServer.timeout = 0;

  return {
    httpServer,
    sessionStore,
    bridge,
    renderPipeline,
    config: cfg,
    stopCleanup: () => clearInterval(cleanupTimer),
  };
}

export async function startVideoHttpServer(): Promise<void> {
  warnIfDistStale(__dirname);
  const { httpServer, bridge, renderPipeline, config: cfg, stopCleanup } = createVideoMcpHttpApp({
    persistWorkspace: true,
  });
  bridge.start(httpServer);
  const stopTunnelMonitor = startVideoTunnelMonitor({
    port: cfg.VIDEO_MCP_HTTP_PORT,
    intervalMs: 10_000,
    timeoutMs: 2_000,
    onUpdate: (result) => bridge.updateHealth(result),
  });

  // Guard against uncaught Chromium / Playwright / FFmpeg rejections crashing port 4120 -> 502
  process.on('uncaughtException', (err) => {
    console.error('[vectormotion-video] Recovered from uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[vectormotion-video] Recovered from unhandledRejection:', reason);
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(cfg.VIDEO_MCP_HTTP_PORT, '127.0.0.1', () => {
      console.error(
        `[vectormotion-video] HTTP + WebSocket Bridge listening on http://127.0.0.1:${cfg.VIDEO_MCP_HTTP_PORT}`
      );
      console.error(`[vectormotion-video] OAuth Client ID: ${cfg.VIDEO_OAUTH_CLIENT_ID}`);
      resolve();
    });
  });

  renderPipeline.enableRecovery();

  const shutdown = async () => {
    renderPipeline.preserveForShutdown();
    renderPipeline.getWakeLock().forceReleaseAll();
    await renderPipeline.cancelActiveRender({tier:'draft'}).catch(() => {});
    stopCleanup();
    stopTunnelMonitor();
    bridge.close();
    httpServer.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  startVideoHttpServer().catch((err) => {
    console.error('[vectormotion-video] Fatal HTTP startup error:', err);
    process.exit(1);
  });
}

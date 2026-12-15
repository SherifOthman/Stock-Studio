import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { runImageCodeAudit } from './auditEngine.js';
import { ImageStudioWebSocketBridge } from './bridge.js';
import { warnIfDistStale } from './distFreshness.js';
import { loadImageMcpEnv } from './envLoader.js';
import { startImageTunnelMonitor } from './healthMonitor.js';
import {
  deleteImageCatalogEntry,
  exportCatalogBackupBundle,
  filterImageCatalog,
  getImageCatalogPath,
  importCatalogBackupBundle,
  loadCatalogSceneCode,
  loadImageCatalog,
  resolveCatalogThumbnailPath,
  saveCatalogThumbnailBuffer,
} from './imageCatalog.js';
import {
  assertPathInsideDir,
  openImageOutputFolderInOS,
  resolveImageOutputDirs,
  type ImageOutputBucket,
} from './outputPaths.js';
import { ImageRenderPipeline } from './renderPipeline.js';
import { resolveRepoRoot } from './repoRoot.js';
import { ImageSessionStore, type ImageTabWorkflowStatus } from './sessionState.js';
import { IMAGE_MCP_INSTRUCTIONS, registerImageStudioTools } from './tools.js';

loadImageMcpEnv();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = resolveRepoRoot(__dirname);
const ENV_IMAGE_MCP_PATH = path.join(REPO_ROOT, '.env.image-mcp');
const IMAGE_TOKENS_PATH = path.join(REPO_ROOT, '.image-mcp-tokens.json');

export const DEFAULT_IMAGE_MCP_PORT = 4130;
export const IMAGE_MCP_SERVER_NAME = 'vectormotion-image';

export interface ImageMcpEnvConfig {
  IMAGE_OAUTH_CLIENT_ID: string;
  IMAGE_OAUTH_CLIENT_SECRET: string;
  IMAGE_OAUTH_PASSCODE: string;
  IMAGE_MCP_HTTP_PORT: number;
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

export function loadOrCreateImageEnvMcp(envPath = ENV_IMAGE_MCP_PATH): ImageMcpEnvConfig {
  const existing: Record<string, string> = {};
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) existing[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }

  let dirty = !fs.existsSync(envPath);
  const clientId = existing.IMAGE_OAUTH_CLIENT_ID || (() => { dirty = true; return `vmi_${crypto.randomBytes(8).toString('hex')}`; })();
  const clientSecret = existing.IMAGE_OAUTH_CLIENT_SECRET || (() => { dirty = true; return crypto.randomBytes(24).toString('hex'); })();
  const passcode = existing.IMAGE_OAUTH_PASSCODE || (() => { dirty = true; return `vmi-${crypto.randomBytes(3).toString('hex')}`; })();
  const port = Number(process.env.IMAGE_MCP_HTTP_PORT || existing.IMAGE_MCP_HTTP_PORT || DEFAULT_IMAGE_MCP_PORT);

  if (dirty) {
    const content = [
      '# Auto-generated local OAuth 2.1 credentials for VectorMotion Image Studio MCP (Port 4130)',
      `IMAGE_OAUTH_CLIENT_ID=${clientId}`,
      `IMAGE_OAUTH_CLIENT_SECRET=${clientSecret}`,
      `IMAGE_OAUTH_PASSCODE=${passcode}`,
      `IMAGE_MCP_HTTP_PORT=${port}`,
      '',
    ].join('\n');
    fs.writeFileSync(envPath, content, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(envPath, 0o600); } catch { /* Windows */ }
  }

  return {
    IMAGE_OAUTH_CLIENT_ID: process.env.IMAGE_OAUTH_CLIENT_ID || clientId,
    IMAGE_OAUTH_CLIENT_SECRET: process.env.IMAGE_OAUTH_CLIENT_SECRET || clientSecret,
    IMAGE_OAUTH_PASSCODE: process.env.IMAGE_OAUTH_PASSCODE || passcode,
    IMAGE_MCP_HTTP_PORT: port,
  };
}

function loadTokens(tokensPath: string | null = IMAGE_TOKENS_PATH): Map<string, TokenRecord> {
  const map = new Map<string, TokenRecord>();
  if (!tokensPath || !fs.existsSync(tokensPath)) return map;
  try {
    const parsed = JSON.parse(fs.readFileSync(tokensPath, 'utf8')) as TokenRecord[];
    const now = Date.now();
    for (const rec of parsed) {
      if (rec?.token && rec.expiresAt > now) map.set(rec.token, rec);
    }
  } catch { /* ignore */ }
  return map;
}

function saveTokens(map: Map<string, TokenRecord>, tokensPath: string | null = IMAGE_TOKENS_PATH): void {
  if (!tokensPath) return;
  const now = Date.now();
  const valid = Array.from(map.values()).filter((t) => t.expiresAt > now);
  fs.writeFileSync(tokensPath, JSON.stringify(valid, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tokensPath, 0o600); } catch { /* ignore */ }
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

function stripOptionalImagePrefix(pathname: string): { normalizedPath: string; mountPrefix: string } {
  if (pathname === '/image' || pathname === '/image/') {
    return { normalizedPath: '/', mountPrefix: '/image' };
  }
  if (pathname.startsWith('/image/')) {
    return { normalizedPath: pathname.slice('/image'.length), mountPrefix: '/image' };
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
  if (host) {
    const scheme = proto || (host.includes('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
    origin = `${scheme}://${host}`;
  } else {
    origin = `http://127.0.0.1:${port}`;
  }
  const envPrefix = normalizeMountPrefix(process.env.IMAGE_PUBLIC_PREFIX);
  const effectivePrefix = normalizeMountPrefix(xfPrefix) || mountPrefix || (isLoopbackHost(host) ? '' : envPrefix);
  return `${origin}${effectivePrefix}`;
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function isLocalhostRequest(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress || '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

function isValidOAuthRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeded ${Math.round(maxBytes / (1024 * 1024))}MB limit`);
    this.name = 'PayloadTooLargeError';
  }
}

async function readRawBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (err) => { if (!settled) { settled = true; reject(err); } });
  });
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  return crypto.createHash('sha256').update(verifier).digest('base64url') === challenge;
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
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize VectorMotion Image Studio MCP</title>
  <style>
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#0b1120; color:#e2e8f0; display:flex; align-items:center; justify-content:center; min-height:100vh; }
    .card { width:100%; max-width:420px; background:#111827; border:1px solid #1e293b; border-radius:16px; padding:28px; box-shadow:0 24px 60px rgba(0,0,0,0.45); }
    h1 { margin:0 0 8px; font-size:20px; color:#f8fafc; }
    p { margin:0 0 18px; font-size:13px; color:#94a3b8; line-height:1.5; }
    .meta { background:#0f172a; border:1px solid #1e293b; border-radius:10px; padding:10px 12px; font-size:12px; color:#cbd5e1; margin-bottom:16px; word-break:break-all; }
    label { display:block; font-size:12px; font-weight:600; color:#cbd5e1; margin-bottom:6px; }
    input[type="password"] { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:10px; border:1px solid #334155; background:#020617; color:#f8fafc; font-size:14px; margin-bottom:16px; }
    button { width:100%; padding:11px 16px; border:0; border-radius:10px; background:#06b6d4; color:#042f2e; font-weight:700; font-size:14px; cursor:pointer; }
    .err { background:#450a0a; border:1px solid #991b1b; color:#fecaca; padding:10px 12px; border-radius:10px; font-size:12px; margin-bottom:14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>VectorMotion Image Studio MCP</h1>
    <p>Enter your local approval passcode from <code>.env.image-mcp</code> to authorize this Image MCP session (Port 4130).</p>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ''}
    <div class="meta">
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
      <input id="passcode" name="passcode" type="password" placeholder="Enter passcode from .env.image-mcp" autofocus required />
      <button type="submit">Approve &amp; Connect</button>
    </form>
  </div>
</body>
</html>`;
}

function getArtifactMime(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
}

export async function startImageHttpServer(options?: {
  port?: number;
  host?: string;
  sessionStore?: ImageSessionStore;
  envConfig?: ImageMcpEnvConfig;
  tokensPath?: string | null;
  enableTunnelMonitor?: boolean;
}) {
  warnIfDistStale(__dirname);
  const cfg = options?.envConfig ?? loadOrCreateImageEnvMcp();
  if (options?.port !== undefined) cfg.IMAGE_MCP_HTTP_PORT = options.port;
  const host = options?.host ?? '127.0.0.1';
  const sessionStore = options?.sessionStore ?? new ImageSessionStore();
  const bridge = new ImageStudioWebSocketBridge(sessionStore, cfg.IMAGE_MCP_HTTP_PORT);
  const renderPipeline = new ImageRenderPipeline(sessionStore, bridge, cfg.IMAGE_MCP_HTTP_PORT);
  const tokensPath = options?.tokensPath === undefined ? IMAGE_TOKENS_PATH : options.tokensPath;

  const authCodes = new Map<string, AuthCodeRecord>();
  const tokens = loadTokens(tokensPath);
  const registeredClients = new Map<string, { client_id: string; client_secret?: string; redirect_uris: string[] }>();
  registeredClients.set(cfg.IMAGE_OAUTH_CLIENT_ID, {
    client_id: cfg.IMAGE_OAUTH_CLIENT_ID,
    client_secret: cfg.IMAGE_OAUTH_CLIENT_SECRET,
    redirect_uris: [],
  });

  const pruneExpired = () => {
    const now = Date.now();
    for (const [k, rec] of authCodes.entries()) if (rec.expiresAt <= now) authCodes.delete(k);
    let dirty = false;
    for (const [k, rec] of tokens.entries()) if (rec.expiresAt <= now) { tokens.delete(k); dirty = true; }
    if (dirty) saveTokens(tokens, tokensPath);
  };
  const cleanupTimer = setInterval(pruneExpired, 5 * 60_000);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  const httpServer = http.createServer(async (req, res) => {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url = new URL(req.url || '/', `http://127.0.0.1:${cfg.IMAGE_MCP_HTTP_PORT}`);
    const { normalizedPath: pathname, mountPrefix } = stripOptionalImagePrefix(url.pathname);
    const baseUrl = getBaseUrl(req, cfg.IMAGE_MCP_HTTP_PORT, mountPrefix);

    try {
      if (req.method === 'GET' && pathname === '/health') {
        const health = bridge.getHealth();
        sendJson(res, 200, { ok: true, service: IMAGE_MCP_SERVER_NAME, port: cfg.IMAGE_MCP_HTTP_PORT, bridgeConnected: health.wsConnected, ...health });
        return;
      }

      if (req.method === 'GET' && pathname === '/state') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        sendJson(res, 200, { ok: true, snapshot: sessionStore.getSnapshot(url.searchParams.get('tabId') || undefined) });
        return;
      }

      if (req.method === 'POST' && pathname === '/open-output-folder') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 64 * 1024);
        let bucket: ImageOutputBucket = 'root';
        if (raw.trim()) {
          try {
            const p = JSON.parse(raw) as { bucket?: string };
            if (p.bucket === 'drafts' || p.bucket === 'exports') bucket = p.bucket;
          } catch { /* ignore */ }
        }
        const opened = await openImageOutputFolderInOS(bucket);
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
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 64 * 1024);
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        const tier = parsed.tier === 'draft' ? 'draft' : 'final';
        const tabId = typeof parsed.tabId === 'string' ? parsed.tabId : undefined;
        if (tier === 'draft') {
          const result = await renderPipeline.renderPreviewAndAudit({ tabId });
          sendJson(res, result.ok ? 200 : 500, result);
        } else {
          const queued = renderPipeline.enqueueFinalExport({
            tabId,
            settingsPatch: parsed.settings,
            outputDir: typeof parsed.outputDir === 'string' && parsed.outputDir.trim() ? parsed.outputDir.trim() : undefined,
          });
          sendJson(res, 202, { ok: true, status: 'queued', jobId: queued.jobId, tabId: queued.tabId, queuePosition: queued.queuePosition });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/render/export-all') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 64 * 1024);
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        const started = renderPipeline.enqueueReadyTabsExport({
          outputDir: typeof parsed.outputDir === 'string' && parsed.outputDir.trim() ? parsed.outputDir.trim() : undefined,
          onlyReady: parsed.onlyReady === true,
        });
        sendJson(res, 202, { ok: true, queuedCount: started.length, jobs: started });
        return;
      }

      if (req.method === 'POST' && pathname === '/render/cancel') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 32 * 1024);
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        const resCancel = await renderPipeline.cancelActiveRender({
          jobId: typeof parsed.jobId === 'string' ? parsed.jobId : undefined,
          tier: parsed.tier === 'draft' || parsed.tier === 'final' ? parsed.tier : undefined,
        });
        sendJson(res, 200, { ok: true, ...resCancel });
        return;
      }

      if (req.method === 'POST' && pathname === '/wakelock') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 16 * 1024);
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        renderPipeline.wakeLock.setEnabled(Boolean(parsed.enabled));
        sessionStore.setWakeLockActive(renderPipeline.wakeLock.isActive());
        sendJson(res, 200, { ok: true, enabled: renderPipeline.wakeLock.isEnabled(), active: renderPipeline.wakeLock.isActive() });
        return;
      }

      if (req.method === 'POST' && pathname === '/settings') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 64 * 1024);
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        const { tabId, ...patch } = parsed as { tabId?: string } & Record<string, unknown>;
        const settings = sessionStore.updateSettings(patch, typeof tabId === 'string' ? tabId : undefined);
        sendJson(res, 200, { ok: true, settings });
        return;
      }

      if (req.method === 'POST' && pathname === '/tabs/create') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 32 * 1024);
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        const created = sessionStore.createTab({ title: typeof parsed.title === 'string' ? parsed.title : undefined, settings: parsed.settings, activate: parsed.activate !== false });
        sendJson(res, 200, { ok: true, tab: created, snapshot: sessionStore.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/tabs/switch') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 16 * 1024);
        const parsed = JSON.parse(raw || '{}') as { tabId?: string };
        const switched = sessionStore.switchTab(String(parsed.tabId || ''));
        sendJson(res, 200, { ok: true, activeTabId: switched.tabId, snapshot: sessionStore.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/tabs/close') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 16 * 1024);
        const parsed = JSON.parse(raw || '{}') as { tabId?: string };
        const closed = sessionStore.closeTab(String(parsed.tabId || ''));
        sendJson(res, 200, { ok: true, ...closed, snapshot: sessionStore.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/tabs/status') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 16 * 1024);
        const parsed = JSON.parse(raw || '{}') as { tabId?: string; status?: ImageTabWorkflowStatus };
        const tab = sessionStore.setTabStatus(parsed.status === 'ready' ? 'ready' : 'in_progress', parsed.tabId);
        sendJson(res, 200, { ok: true, tabId: tab.tabId, status: tab.status, snapshot: sessionStore.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/audit') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 16 * 1024);
        const parsed = raw.trim() ? JSON.parse(raw) : {};
        const tab = sessionStore.getTab(typeof parsed.tabId === 'string' ? parsed.tabId : undefined);
        const audit = runImageCodeAudit(tab.scene, tab.settings);
        sessionStore.setAudit(audit, tab.tabId);
        sendJson(res, 200, { ok: true, audit });
        return;
      }

      if (req.method === 'GET' && pathname === '/catalog') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const q = url.searchParams.get('q') || undefined;
        const engineParam = url.searchParams.get('engine');
        const engine = engineParam === '3d-webgl' || engineParam === '2d-canvas' ? engineParam : undefined;
        const statusParam = url.searchParams.get('status');
        const status = statusParam === 'draft' || statusParam === 'exported' ? statusParam : undefined;
        const all = loadImageCatalog();
        const entries = filterImageCatalog(all, { query: q, engine, status }).map((e) => ({
          ...e,
          thumbnailUrl: e.thumbnailFilename ? `http://127.0.0.1:${cfg.IMAGE_MCP_HTTP_PORT}/catalog-thumbs/${encodeURIComponent(e.thumbnailFilename)}` : undefined,
        }));
        sendJson(res, 200, { ok: true, totalCount: all.length, filteredCount: entries.length, catalogPath: getImageCatalogPath(), entries });
        return;
      }

      if (req.method === 'GET' && pathname === '/catalog/export-bundle') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        sendJson(res, 200, { ok: true, bundle: exportCatalogBackupBundle() });
        return;
      }

      if (req.method === 'POST' && pathname === '/catalog/import-bundle') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 16 * 1024 * 1024);
        const parsed = JSON.parse(raw || '{}') as { bundle?: unknown };
        const result = importCatalogBackupBundle(parsed.bundle ?? parsed);
        bridge.broadcastStateSync();
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'POST' && pathname === '/catalog/load') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 64 * 1024);
        const parsed = JSON.parse(raw || '{}') as { id?: string; newTab?: boolean; tabId?: string };
        const id = String(parsed.id || '').trim();
        const entry = loadImageCatalog().find((e) => e.id === id);
        if (!entry) { sendJson(res, 404, { error: 'Catalog image not found' }); return; }
        const code = loadCatalogSceneCode(entry.id);
        if (!code) { sendJson(res, 404, { error: 'Saved scene code missing for catalog entry' }); return; }
        let useTabId = parsed.tabId;
        if (parsed.newTab) {
          useTabId = sessionStore.createTab({ title: entry.title, activate: true }).tabId;
        }
        sessionStore.setScene({
          sceneId: entry.id,
          title: entry.title,
          engine: entry.engine,
          code,
          description: entry.summary,
          niche: entry.niche,
          tags: entry.tags,
          settings: {
            preset: entry.preset,
            width: entry.width,
            height: entry.height,
            backgroundMode: entry.backgroundMode,
            format: entry.format,
            seedPhase: entry.seedPhase,
          },
        }, useTabId);
        if (entry.thumbnailFilename) {
          sessionStore.setArtifacts({
            previewImageUrl: `http://127.0.0.1:${cfg.IMAGE_MCP_HTTP_PORT}/catalog-thumbs/${encodeURIComponent(entry.thumbnailFilename)}`,
          }, useTabId);
        }
        sendJson(res, 200, { ok: true, loadedId: entry.id, snapshot: sessionStore.getSnapshot(useTabId) });
        return;
      }

      if (req.method === 'POST' && pathname === '/catalog/delete') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 16 * 1024);
        const parsed = JSON.parse(raw || '{}') as { id?: string };
        const result = deleteImageCatalogEntry(String(parsed.id || ''));
        bridge.broadcastStateSync();
        sendJson(res, result.removed ? 200 : 404, { ok: result.removed, ...result });
        return;
      }

      if (req.method === 'POST' && pathname === '/catalog/thumbnail') {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const raw = await readRawBody(req, 2 * 1024 * 1024);
        const parsed = JSON.parse(raw || '{}') as { id?: string; dataUrl?: string };
        const id = String(parsed.id || '').trim();
        const dataUrl = String(parsed.dataUrl || '').trim();
        const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
        const thumbFile = saveCatalogThumbnailBuffer(id, Buffer.from(base64, 'base64'));
        sendJson(res, thumbFile ? 200 : 400, { ok: Boolean(thumbFile), thumbnailFilename: thumbFile });
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/catalog-thumbs/')) {
        const fileName = decodeURIComponent(pathname.slice('/catalog-thumbs/'.length));
        const filePath = resolveCatalogThumbnailPath(fileName);
        if (!filePath) { sendJson(res, 404, { error: 'Thumbnail not found' }); return; }
        const stat = fs.statSync(filePath);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': stat.size, 'Cache-Control': 'public, max-age=3600' });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      if (req.method === 'GET' && (pathname.startsWith('/artifacts/drafts/') || pathname.startsWith('/artifacts/exports/'))) {
        if (!isLocalhostRequest(req)) { sendJson(res, 403, { error: 'Forbidden' }); return; }
        const isDrafts = pathname.startsWith('/artifacts/drafts/');
        const rawName = decodeURIComponent(pathname.slice(isDrafts ? '/artifacts/drafts/'.length : '/artifacts/exports/'.length));
        const dirs = resolveImageOutputDirs();
        const baseDir = isDrafts ? dirs.draftsDir : dirs.exportsDir;
        const filePath = path.join(baseDir, path.basename(rawName));
        assertPathInsideDir(baseDir, filePath);
        if (!fs.existsSync(filePath)) { sendJson(res, 404, { error: 'Artifact not found' }); return; }
        const stat = fs.statSync(filePath);
        res.writeHead(200, { 'Content-Type': getArtifactMime(filePath), 'Content-Length': stat.size, 'Cache-Control': 'no-cache' });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      // OAuth 2.1 Discovery
      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp' ||
          pathname === '/.well-known/oauth-protected-resource/image' ||
          pathname === '/.well-known/oauth-protected-resource/image/mcp')
      ) {
        const effectiveBase = pathname.includes('/image') && !baseUrl.endsWith('/image') ? `${baseUrl}/image` : baseUrl;
        sendJson(res, 200, {
          resource: `${effectiveBase}/mcp`,
          authorization_servers: [effectiveBase],
          bearer_methods_supported: ['header'],
          scopes_supported: ['mcp:tools'],
        });
        return;
      }

      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-authorization-server' ||
          pathname === '/.well-known/oauth-authorization-server/image' ||
          pathname === '/.well-known/openid-configuration' ||
          pathname === '/.well-known/openid-configuration/image')
      ) {
        const effectiveBase = pathname.endsWith('/image') && !baseUrl.endsWith('/image') ? `${baseUrl}/image` : baseUrl;
        sendJson(res, 200, {
          issuer: effectiveBase,
          authorization_endpoint: `${effectiveBase}/authorize`,
          token_endpoint: `${effectiveBase}/token`,
          registration_endpoint: `${effectiveBase}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
          scopes_supported: ['mcp:tools'],
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/register') {
        const raw = await readRawBody(req);
        let body: { redirect_uris?: unknown; client_name?: string; token_endpoint_auth_method?: string } = {};
        if (raw.trim()) body = JSON.parse(raw) as typeof body;
        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === 'string' && isValidOAuthRedirectUri(u)) : [];
        const newClientId = `vmi_dyn_${crypto.randomBytes(6).toString('hex')}`;
        const usesPublicAuth = body.token_endpoint_auth_method === 'none';
        const newClientSecret = usesPublicAuth ? undefined : crypto.randomBytes(20).toString('hex');
        registeredClients.set(newClientId, { client_id: newClientId, client_secret: newClientSecret, redirect_uris: redirectUris });
        sendJson(res, 201, {
          client_id: newClientId,
          ...(newClientSecret ? { client_secret: newClientSecret } : {}),
          redirect_uris: redirectUris,
          client_name: body.client_name || 'MCP Client',
          token_endpoint_auth_method: usesPublicAuth ? 'none' : 'client_secret_post',
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/authorize') {
        const clientId = url.searchParams.get('client_id') || '';
        const redirectUri = url.searchParams.get('redirect_uri') || '';
        const state = url.searchParams.get('state') || '';
        const scope = url.searchParams.get('scope') || 'mcp:tools';
        const codeChallenge = url.searchParams.get('code_challenge') || '';
        const codeChallengeMethod = url.searchParams.get('code_challenge_method') || 'S256';
        if (!clientId || !isValidOAuthRedirectUri(redirectUri)) {
          sendJson(res, 400, { error: 'invalid_request' }); return;
        }
        sendHtml(res, 200, renderAuthorizeHtml({ actionPath: `${baseUrl}/authorize`, clientId, redirectUri, state, scope, codeChallenge, codeChallengeMethod }));
        return;
      }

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
        if (!clientId || !isValidOAuthRedirectUri(redirectUri)) { sendJson(res, 400, { error: 'invalid_request' }); return; }
        if (!timingSafeEqualString(passcode, cfg.IMAGE_OAUTH_PASSCODE)) {
          sendHtml(res, 403, renderAuthorizeHtml({ actionPath: `${baseUrl}/authorize`, clientId, redirectUri, state, scope, codeChallenge, codeChallengeMethod, error: 'Invalid passcode. Check .env.image-mcp for IMAGE_OAUTH_PASSCODE.' }));
          return;
        }
        const code = crypto.randomBytes(24).toString('base64url');
        authCodes.set(code, { clientId, redirectUri, codeChallenge: codeChallenge || undefined, codeChallengeMethod: codeChallengeMethod || undefined, scope, expiresAt: Date.now() + 5 * 60_000 });
        const dest = new URL(redirectUri);
        dest.searchParams.set('code', code);
        if (state) dest.searchParams.set('state', state);
        res.writeHead(302, { Location: dest.toString() });
        res.end();
        return;
      }

      if (req.method === 'POST' && pathname === '/token') {
        pruneExpired();
        const raw = await readRawBody(req);
        const ct = req.headers['content-type'] || '';
        const params = ct.includes('application/json') ? new URLSearchParams(JSON.parse(raw || '{}') as Record<string, string>) : new URLSearchParams(raw);
        let clientId = params.get('client_id') || '';
        let clientSecret = params.get('client_secret') || '';
        const authHeader = req.headers.authorization;
        if (authHeader?.startsWith('Basic ')) {
          const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
          const sep = decoded.indexOf(':');
          if (sep >= 0) { clientId = decodeURIComponent(decoded.slice(0, sep)); clientSecret = decodeURIComponent(decoded.slice(sep + 1)); }
        }
        if (params.get('grant_type') !== 'authorization_code') { sendJson(res, 400, { error: 'unsupported_grant_type' }); return; }
        const code = params.get('code') || '';
        const rec = authCodes.get(code);
        authCodes.delete(code);
        if (!rec || rec.expiresAt < Date.now()) { sendJson(res, 400, { error: 'invalid_grant' }); return; }
        if (rec.redirectUri !== (params.get('redirect_uri') || '')) { sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' }); return; }
        if (rec.codeChallenge && !verifyPkceS256(params.get('code_verifier') || '', rec.codeChallenge)) {
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' }); return;
        }
        const registered = registeredClients.get(clientId || rec.clientId);
        if (registered?.client_secret && (!clientSecret || !timingSafeEqualString(registered.client_secret, clientSecret))) {
          sendJson(res, 401, { error: 'invalid_client' }); return;
        }
        const accessToken = crypto.randomBytes(32).toString('base64url');
        const expiresIn = 30 * 24 * 3600;
        tokens.set(accessToken, { token: accessToken, clientId: clientId || rec.clientId, scope: rec.scope, expiresAt: Date.now() + expiresIn * 1000 });
        saveTokens(tokens, tokensPath);
        sendJson(res, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: expiresIn, scope: rec.scope });
        return;
      }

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
          const raw = await readRawBody(req, 20 * 1024 * 1024);
          const parsedBody = raw ? JSON.parse(raw) : undefined;
          const mcpServer = new McpServer({ name: IMAGE_MCP_SERVER_NAME, version: '1.0.0' }, { instructions: IMAGE_MCP_INSTRUCTIONS });
          registerImageStudioTools(mcpServer, sessionStore, bridge, renderPipeline);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          res.on('close', () => { void transport.close().catch(() => {}); void mcpServer.close().catch(() => {}); });
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) { if (!res.headersSent) sendJson(res, 413, { error: err.message }); return; }
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) sendJson(res, 500, { error: message });
    }
  });

  bridge.attach(httpServer);
  const stopTunnelMonitor = options?.enableTunnelMonitor !== false
    ? startImageTunnelMonitor({ port: cfg.IMAGE_MCP_HTTP_PORT, onUpdate: (res) => bridge.updateHealth(res) })
    : () => {};

  await new Promise<void>((resolve) => {
    httpServer.listen(cfg.IMAGE_MCP_HTTP_PORT, host, () => resolve());
  });

  if (!options?.sessionStore) renderPipeline.enableRecovery();

  const closeServer = async () => {
    clearInterval(cleanupTimer);
    stopTunnelMonitor();
    renderPipeline.wakeLock.releaseAll();
    sessionStore.flushPersistence();
    await bridge.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };

  return { httpServer, sessionStore, bridge, renderPipeline, config: cfg, close: closeServer };
}

const isDirectEntry = Boolean(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);
if (isDirectEntry) {
  startImageHttpServer()
    .then(({ config, close }) => {
      console.error(`[vectormotion-image] HTTP+WS+OAuth listening on http://127.0.0.1:${config.IMAGE_MCP_HTTP_PORT}/mcp`);
      console.error(`[vectormotion-image] Approval Passcode: ${config.IMAGE_OAUTH_PASSCODE}`);
      const shutdown = async () => { await close(); process.exit(0); };
      process.once('SIGINT', () => { void shutdown(); });
      process.once('SIGTERM', () => { void shutdown(); });
    })
    .catch((err) => { console.error('[vectormotion-image] Fatal startup error:', err); process.exit(1); });
}

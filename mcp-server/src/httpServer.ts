import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StudioWebSocketBridge } from './bridge.js';
import { warnIfDistStale } from './distFreshness.js';
import { loadMcpServerEnv } from './envLoader.js';
import { startNgrokTunnelMonitor } from './healthMonitor.js';
import { openInspectionFolderInOS } from './inspectionManager.js';
import { resolveRepoRoot } from './repoRoot.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from './tools.js';
import {
  attachProcessExitDiagnostics,
  attachWireByteCounter,
  classifyErrorKind,
  createDiagnosticId,
  emitDiagnostic,
  hashSessionId,
  inspectJsonRpcRequest,
  isDiagnosticsEnabled,
  registerDiagnosticSecret,
  runWithDiagnosticContext,
  type DiagnosticContext,
} from '../../shared/mcpDiagnostics.mjs';

loadMcpServerEnv();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = resolveRepoRoot(__dirname);
const ENV_MCP_PATH = path.join(REPO_ROOT, '.env.mcp');
const TOKENS_PATH = path.join(REPO_ROOT, '.mcp-tokens.json');

interface McpEnvConfig {
  OAUTH_CLIENT_ID: string;
  OAUTH_CLIENT_SECRET: string;
  OAUTH_PASSCODE: string;
  MCP_HTTP_PORT: number;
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

function loadOrCreateEnvMcp(): McpEnvConfig {
  const existing: Record<string, string> = {};
  if (fs.existsSync(ENV_MCP_PATH)) {
    const lines = fs.readFileSync(ENV_MCP_PATH, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        existing[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
      }
    }
  }

  let dirty = !fs.existsSync(ENV_MCP_PATH);
  const clientId = existing.OAUTH_CLIENT_ID || (() => {
    dirty = true;
    return `vm_${crypto.randomBytes(8).toString('hex')}`;
  })();
  const clientSecret = existing.OAUTH_CLIENT_SECRET || (() => {
    dirty = true;
    return crypto.randomBytes(24).toString('hex');
  })();
  const passcode = existing.OAUTH_PASSCODE || (() => {
    dirty = true;
    return `vm-${crypto.randomBytes(3).toString('hex')}`;
  })();
  const port = Number(process.env.MCP_HTTP_PORT || existing.MCP_HTTP_PORT || 4110);

  if (dirty) {
    const content = [
      '# Auto-generated local OAuth 2.1 credentials for VectorMotion Studio MCP',
      `OAUTH_CLIENT_ID=${clientId}`,
      `OAUTH_CLIENT_SECRET=${clientSecret}`,
      `OAUTH_PASSCODE=${passcode}`,
      `MCP_HTTP_PORT=${port}`,
      '',
    ].join('\n');
    fs.writeFileSync(ENV_MCP_PATH, content, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(ENV_MCP_PATH, 0o600);
    } catch {
      // Best effort on platforms that ignore POSIX chmod
    }
  }

  return {
    OAUTH_CLIENT_ID: process.env.OAUTH_CLIENT_ID || clientId,
    OAUTH_CLIENT_SECRET: process.env.OAUTH_CLIENT_SECRET || clientSecret,
    OAUTH_PASSCODE: process.env.OAUTH_PASSCODE || passcode,
    MCP_HTTP_PORT: port,
  };
}

function loadTokens(tokensPath: string | null = TOKENS_PATH): Map<string, TokenRecord> {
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

function saveTokens(map: Map<string, TokenRecord>, tokensPath: string | null = TOKENS_PATH): void {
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
    // Best effort on platforms that ignore POSIX chmod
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

function getBaseUrl(req: IncomingMessage, port: number): string {
  const xfProto = req.headers['x-forwarded-proto'];
  const xfHost = req.headers['x-forwarded-host'];
  const proto = Array.isArray(xfProto) ? xfProto[0] : xfProto;
  const host = Array.isArray(xfHost) ? xfHost[0] : xfHost || req.headers.host;
  if (proto && host) {
    return `${proto.split(',')[0].trim()}://${host.split(',')[0].trim()}`;
  }
  if (host) {
    const inferredProto = host.includes('trycloudflare.com') ? 'https' : 'http';
    return `${inferredProto}://${host}`;
  }
  return process.env.PUBLIC_URL || `http://127.0.0.1:${port}`;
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

export const MAX_HTTP_BODY_BYTES = 50 * 1024 * 1024; // 50 MB
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 120_000;
export const HTTP_HEADERS_TIMEOUT_MS = 125_000;
export const HTTP_REQUEST_TIMEOUT_MS = 300_000;

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(maxBytes: number) {
    super(`Request payload exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))}MB).`);
    this.name = 'PayloadTooLargeError';
  }
}

export function configureHttpServerTimeouts(server: http.Server): void {
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
  server.timeout = 0;
}

export async function readRawBody(
  req: IncomingMessage,
  maxBytes = MAX_HTTP_BODY_BYTES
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

function renderAuthorizeHtml(params: {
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
  <title>Authorize VectorMotion Studio MCP</title>
  <style>
    body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b132b; color:#f8fafc; font-family:system-ui,-apple-system,sans-serif; }
    .card { width:100%; max-width:420px; background:#1c2541; border:1px solid #2d3a66; border-radius:16px; padding:28px; box-shadow:0 20px 50px rgba(0,0,0,.45); }
    h1 { margin:0 0 8px; font-size:20px; color:#f8fafc; }
    p { margin:0 0 20px; font-size:14px; color:#cbd5e1; line-height:1.5; }
    .meta { background:#0b132b; border:1px solid #253256; border-radius:10px; padding:12px; font-size:12px; color:#94a3b8; margin-bottom:18px; word-break:break-all; }
    label { display:block; font-size:13px; font-weight:600; margin-bottom:8px; color:#e2e8f0; }
    input[type=password] { width:100%; box-sizing:border-box; padding:11px 12px; border-radius:10px; border:1px solid #334155; background:#0b132b; color:#f8fafc; font-size:15px; outline:none; }
    input[type=password]:focus { border-color:#06b6d4; }
    button { width:100%; margin-top:16px; padding:12px; border:0; border-radius:10px; background:#10b981; color:#052e16; font-weight:700; font-size:15px; cursor:pointer; }
    button:hover { background:#34d399; }
    .err { background:#7f1d1d; color:#fecaca; padding:10px 12px; border-radius:8px; font-size:13px; margin-bottom:14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>VectorMotion Studio MCP</h1>
    <p>Enter your local approval passcode to grant access to your Studio canvas.</p>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ''}
    <div class="meta">
      <div><strong>Client:</strong> ${escapeHtml(params.clientId)}</div>
      <div><strong>Scope:</strong> ${escapeHtml(params.scope || 'mcp:tools')}</div>
    </div>
    <form method="POST" action="/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <label for="passcode">Approval Passcode</label>
      <input id="passcode" name="passcode" type="password" required autofocus placeholder="Enter passcode from .env.mcp" />
      <button type="submit">Approve &amp; Connect</button>
    </form>
  </div>
</body>
</html>`;
}

export interface McpHttpAppOptions {
  config?: McpEnvConfig;
  bridge?: StudioWebSocketBridge;
  /** Pass null to keep tokens strictly in memory (ideal for isolated tests). */
  tokensPath?: string | null;
}

export function createMcpHttpApp(options?: McpHttpAppOptions): {
  httpServer: http.Server;
  bridge: StudioWebSocketBridge;
  config: McpEnvConfig;
  stopCleanup: () => void;
} {
  const cfg = options?.config ?? loadOrCreateEnvMcp();
  registerDiagnosticSecret(cfg.OAUTH_CLIENT_SECRET);
  registerDiagnosticSecret(cfg.OAUTH_PASSCODE);
  if (process.env.VM_HUB_INTERNAL_KEY) registerDiagnosticSecret(process.env.VM_HUB_INTERNAL_KEY);
  const bridge = options?.bridge ?? new StudioWebSocketBridge(cfg.MCP_HTTP_PORT);
  const tokensPath = options?.tokensPath === undefined ? TOKENS_PATH : options.tokensPath;
  const authCodes = new Map<string, AuthCodeRecord>();
  const tokens = loadTokens(tokensPath);
  const registeredClients = new Map<
    string,
    { client_id: string; client_secret?: string; redirect_uris: string[] }
  >();
  registeredClients.set(cfg.OAUTH_CLIENT_ID, {
    client_id: cfg.OAUTH_CLIENT_ID,
    client_secret: cfg.OAUTH_CLIENT_SECRET,
    redirect_uris: [],
  });

  const pruneExpired = () => {
    const now = Date.now();
    for (const [codeKey, rec] of authCodes.entries()) {
      if (rec.expiresAt <= now) {
        authCodes.delete(codeKey);
      }
    }
    let tokensPruned = false;
    for (const [tokKey, rec] of tokens.entries()) {
      if (rec.expiresAt <= now) {
        tokens.delete(tokKey);
        tokensPruned = true;
      }
    }
    if (tokensPruned) {
      saveTokens(tokens, tokensPath);
    }
  };

  const cleanupTimer = setInterval(pruneExpired, 5 * 60_000);
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  const httpServer = http.createServer(async (req, res) => {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${cfg.MCP_HTTP_PORT}`);
    const pathname = url.pathname;
    const baseUrl = getBaseUrl(req, cfg.MCP_HTTP_PORT);

    try {
      if (req.method === 'GET' && pathname === '/health') {
        const health = bridge.getHealth();
        sendJson(res, 200, { ok: true, bridgeConnected: health.wsConnected, ...health });
        return;
      }

      // Local-only endpoint to open `inspection-shots/` in OS file explorer (strictly blocked from remote tunnels/origins)
      if (req.method === 'POST' && pathname === '/open-inspection-folder') {
        const remote = req.socket.remoteAddress || '';
        const isLoopback =
          remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        const hasForwardedFor = Boolean(req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip']);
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
        if (!isLoopback || hasForwardedFor || !originAllowed) {
          sendJson(res, 403, { error: 'Forbidden: inspection folder can only be opened from localhost.' });
          return;
        }
        if (originHeader) {
          res.setHeader('Access-Control-Allow-Origin', originHeader);
        }
        const opened = await openInspectionFolderInOS();
        sendJson(res, 200, { ok: opened.opened, ...opened });
        return;
      }

      // RFC 9728 Protected Resource Metadata
      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp')
      ) {
        sendJson(res, 200, {
          resource: `${baseUrl}/mcp`,
          authorization_servers: [baseUrl],
          bearer_methods_supported: ['header'],
          scopes_supported: ['mcp:tools'],
        });
        return;
      }

      // RFC 8414 Authorization Server Metadata
      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-authorization-server' ||
          pathname === '/.well-known/openid-configuration')
      ) {
        sendJson(res, 200, {
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: `${baseUrl}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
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
        const clientId = `vm_dyn_${crypto.randomBytes(6).toString('hex')}`;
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
          client_name: typeof body.client_name === 'string' && body.client_name.trim()
            ? body.client_name.trim()
            : 'Gemini MCP Client',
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
          sendJson(res, 400, { error: 'invalid_request', error_description: 'Missing client_id or redirect_uri' });
          return;
        }
        if (!isValidOAuthRedirectUri(redirectUri)) {
          sendJson(res, 400, { error: 'invalid_request', error_description: 'Invalid redirect_uri: must be a valid http(s) URL' });
          return;
        }
        const registered = registeredClients.get(clientId);
        if (registered && registered.redirect_uris.length > 0 && !registered.redirect_uris.includes(redirectUri)) {
          sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'redirect_uri is not registered for this client_id',
          });
          return;
        }
        sendHtml(
          res,
          200,
          renderAuthorizeHtml({ clientId, redirectUri, state, scope, codeChallenge, codeChallengeMethod })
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
          sendJson(res, 400, { error: 'invalid_request', error_description: 'Invalid client_id or redirect_uri' });
          return;
        }
        const registered = registeredClients.get(clientId);
        if (registered && registered.redirect_uris.length > 0 && !registered.redirect_uris.includes(redirectUri)) {
          sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'redirect_uri is not registered for this client_id',
          });
          return;
        }

        if (!timingSafeEqualString(passcode, cfg.OAUTH_PASSCODE)) {
          sendHtml(
            res,
            403,
            renderAuthorizeHtml({
              clientId,
              redirectUri,
              state,
              scope,
              codeChallenge,
              codeChallengeMethod,
              error: 'Invalid passcode. Check .env.mcp for OAUTH_PASSCODE.',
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
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired code' });
          return;
        }

        if (clientId && clientId !== record.clientId) {
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' });
          return;
        }

        if (record.redirectUri !== redirectUri) {
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
          return;
        }

        if (record.codeChallenge) {
          if (!codeVerifier || !verifyPkceS256(codeVerifier, record.codeChallenge)) {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE code_verifier mismatch' });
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
        const expiresIn = 86_400; // 24 hours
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
        const isHubInternal = isTrustedLoopbackHubRequest(req);
        if (!isHubInternal) {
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
          const diagEnabled = isDiagnosticsEnabled();
          const startedAt = Date.now();
          const hdrStr = (name: string): string | undefined => {
            const v = req.headers[name];
            return Array.isArray(v) ? v[0] : v;
          };
          const requestId = (isHubInternal && hdrStr('x-vm-request-id')) || createDiagnosticId('svg');
          const parentId = isHubInternal ? hdrStr('x-vm-parent-id') : undefined;
          const internalReason = isHubInternal ? hdrStr('x-vm-internal-reason') : undefined;
          const origin: 'external' | 'hub_internal' = isHubInternal ? 'hub_internal' : 'external';
          const sessionHash = hashSessionId(hdrStr('mcp-session-id'));
          const raw = await readRawBody(req, MAX_HTTP_BODY_BYTES);
          const reqBytes = Buffer.byteLength(raw, 'utf8');
          let parsedBody: unknown = undefined;
          if (raw) {
            try {
              parsedBody = JSON.parse(raw);
            } catch (parseErr) {
              if (diagEnabled) {
                emitDiagnostic({
                  service: 'svg-mcp',
                  kind: 'mcp_request',
                  origin,
                  requestId,
                  ...(parentId ? { parentId } : {}),
                  ...(sessionHash ? { sessionHash } : {}),
                  status: 'error',
                  httpStatus: 400,
                  durationMs: Date.now() - startedAt,
                  reqBytes,
                  resBytes: 0,
                  errorKind: 'parse_error',
                  error: parseErr instanceof Error ? parseErr.message : String(parseErr),
                });
              }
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
              name: 'VectorMotion Studio',
              version: '1.0.0',
            },
            {
              instructions: STUDIO_MCP_INSTRUCTIONS,
            }
          );
          registerStudioTools(mcpServer, bridge);

          // Stateless mode prevents stale-session deadlocks on parallel tool calls or tunnel hiccups
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });

          if (!diagEnabled) {
            res.on('close', () => {
              void transport.close().catch(() => {});
              void mcpServer.close().catch(() => {});
            });

            await mcpServer.connect(transport);
            await transport.handleRequest(req, res, parsedBody);
            return;
          }

          const rpcMeta = inspectJsonRpcRequest(parsedBody);
          const isDiscovery =
            rpcMeta.rpcMethod === 'initialize' ||
            rpcMeta.rpcMethod === 'notifications/initialized' ||
            rpcMeta.rpcMethod === 'tools/list' ||
            rpcMeta.rpcMethod === 'resources/list' ||
            rpcMeta.rpcMethod === 'prompts/list' ||
            rpcMeta.rpcMethod === 'ping';
          const isCancelNotification = rpcMeta.rpcMethod === 'notifications/cancelled';
          const diagCtx: DiagnosticContext = {
            requestId,
            ...(parentId ? { parentId } : {}),
            origin,
            ...(internalReason ? { internalReason } : {}),
            rpcMethod: rpcMeta.rpcMethod,
            toolName: rpcMeta.toolName,
            batchSize: rpcMeta.batchSize,
          };
          const wireCounter = attachWireByteCounter(res);
          let emitted = false;
          const finishDiag = (cancelled: boolean, thrownErr?: unknown) => {
            if (emitted) return;
            emitted = true;
            const errMsg = thrownErr
              ? (thrownErr instanceof Error ? thrownErr.message : String(thrownErr))
              : diagCtx.error;
            let status: 'ok' | 'error' | 'timeout' | 'cancelled' | 'disconnected' = 'ok';
            let errorKind = diagCtx.errorKind;
            if (cancelled || isCancelNotification) {
              status = 'cancelled';
              errorKind = errorKind || 'cancelled';
            } else if (thrownErr || diagCtx.isError || res.statusCode >= 400) {
              errorKind = errorKind || classifyErrorKind(errMsg, res.statusCode >= 400 ? 'transport_error' : 'tool_error');
              status = errorKind === 'timeout' ? 'timeout' : errorKind === 'disconnect' ? 'disconnected' : 'error';
            }
            emitDiagnostic({
              service: 'svg-mcp',
              kind: isDiscovery ? 'mcp_discovery' : (internalReason ? 'internal_call' : 'mcp_request'),
              origin,
              ...(internalReason ? { internalReason } : {}),
              requestId,
              ...(parentId ? { parentId } : {}),
              ...(sessionHash ? { sessionHash } : {}),
              rpcMethod: diagCtx.rpcMethod,
              ...(rpcMeta.isBatchJsonRpc ? { isBatchJsonRpc: true, jsonRpcBatchCount: rpcMeta.jsonRpcBatchCount } : {}),
              toolName: diagCtx.toolName,
              batchSize: diagCtx.batchSize,
              status,
              httpStatus: res.statusCode,
              durationMs: Date.now() - startedAt,
              reqBytes,
              resBytes: wireCounter.getBytes(),
              ...(diagCtx.contentSummary ? { contentSummary: diagCtx.contentSummary } : {}),
              ...(errorKind ? { errorKind } : {}),
              ...(errMsg ? { error: errMsg } : {}),
            });
          };

          res.on('finish', () => finishDiag(false));
          res.on('close', () => {
            if (!res.writableEnded) finishDiag(true);
            void transport.close().catch(() => {});
            void mcpServer.close().catch(() => {});
          });

          await runWithDiagnosticContext(diagCtx, async () => {
            try {
              await mcpServer.connect(transport);
              await transport.handleRequest(req, res, parsedBody);
            } catch (err) {
              finishDiag(false, err);
              throw err;
            }
          });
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
        if (!res.headersSent) {
          sendJson(res, 413, { error: err.message });
        }
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: message });
      }
    }
  });

  configureHttpServerTimeouts(httpServer);
  return {
    httpServer,
    bridge,
    config: cfg,
    stopCleanup: () => clearInterval(cleanupTimer),
  };
}

export async function startHttpServer(): Promise<void> {
  warnIfDistStale(__dirname);
  const { httpServer, bridge, config: cfg, stopCleanup } = createMcpHttpApp();
  bridge.start(httpServer);
  const stopTunnelMonitor = startNgrokTunnelMonitor({
    port: cfg.MCP_HTTP_PORT,
    intervalMs: 10_000,
    timeoutMs: 2_000,
    onUpdate: (result) => bridge.updateHealth(result),
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(cfg.MCP_HTTP_PORT, () => {
      console.error(`[vectormotion-mcp] HTTP + WebSocket Bridge listening on http://127.0.0.1:${cfg.MCP_HTTP_PORT}`);
      console.error(`[vectormotion-mcp] OAuth Client ID: ${cfg.OAUTH_CLIENT_ID}`);
      resolve();
    });
  });

  const shutdown = async () => {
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
  attachProcessExitDiagnostics('svg-mcp');
  startHttpServer().catch((err) => {
    console.error('[vectormotion-mcp] Fatal HTTP startup error:', err);
    process.exit(1);
  });
}

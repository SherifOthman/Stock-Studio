import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { warnIfDistStale } from './distFreshness.js';
import { HubBackendRouter } from './hubClient.js';
import { resolveRepoRoot } from './repoRoot.js';
import { HUB_MCP_INSTRUCTIONS, registerUnifiedHubTools } from './tools.js';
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = resolveRepoRoot(__dirname);
const ENV_HUB_MCP_PATH = path.join(REPO_ROOT, '.env.hub-mcp');
const HUB_TOKENS_PATH = path.join(REPO_ROOT, '.hub-mcp-tokens.json');

export const DEFAULT_HUB_MCP_PORT = 4100;
export const HUB_MCP_SERVER_NAME = 'vectormotion-hub';

export interface HubMcpEnvConfig {
  HUB_OAUTH_CLIENT_ID: string;
  HUB_OAUTH_CLIENT_SECRET: string;
  HUB_OAUTH_PASSCODE: string;
  HUB_INTERNAL_KEY: string;
  HUB_MCP_HTTP_PORT: number;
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

export function loadOrCreateHubEnvMcp(envPath = ENV_HUB_MCP_PATH): HubMcpEnvConfig {
  const existing: Record<string, string> = {};
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) existing[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }

  let dirty = !fs.existsSync(envPath);
  const clientId = existing.HUB_OAUTH_CLIENT_ID || (() => { dirty = true; return `vmh_${crypto.randomBytes(8).toString('hex')}`; })();
  const clientSecret = existing.HUB_OAUTH_CLIENT_SECRET || (() => { dirty = true; return crypto.randomBytes(24).toString('hex'); })();
  const passcode = existing.HUB_OAUTH_PASSCODE || (() => { dirty = true; return `vmh-${crypto.randomBytes(3).toString('hex')}`; })();
  const internalKey = existing.HUB_INTERNAL_KEY || (() => { dirty = true; return crypto.randomBytes(24).toString('hex'); })();
  const port = Number(process.env.HUB_MCP_HTTP_PORT || existing.HUB_MCP_HTTP_PORT || DEFAULT_HUB_MCP_PORT);

  if (dirty) {
    const content = [
      '# Auto-generated Unified Hub OAuth 2.1 credentials (Port 4100 - Single URL for SVG + Video + Image)',
      `HUB_OAUTH_CLIENT_ID=${clientId}`,
      `HUB_OAUTH_CLIENT_SECRET=${clientSecret}`,
      `HUB_OAUTH_PASSCODE=${passcode}`,
      `HUB_INTERNAL_KEY=${internalKey}`,
      `HUB_MCP_HTTP_PORT=${port}`,
      '',
    ].join('\n');
    fs.writeFileSync(envPath, content, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(envPath, 0o600); } catch { /* Windows */ }
  }

  return {
    HUB_OAUTH_CLIENT_ID: process.env.HUB_OAUTH_CLIENT_ID || clientId,
    HUB_OAUTH_CLIENT_SECRET: process.env.HUB_OAUTH_CLIENT_SECRET || clientSecret,
    HUB_OAUTH_PASSCODE: process.env.HUB_OAUTH_PASSCODE || passcode,
    HUB_INTERNAL_KEY: process.env.VM_HUB_INTERNAL_KEY || process.env.HUB_INTERNAL_KEY || internalKey,
    HUB_MCP_HTTP_PORT: port,
  };
}

function loadTokens(tokensPath: string | null = HUB_TOKENS_PATH): Map<string, TokenRecord> {
  const map = new Map<string, TokenRecord>();
  if (!tokensPath || !fs.existsSync(tokensPath)) return map;
  try {
    const parsed = JSON.parse(fs.readFileSync(tokensPath, 'utf8')) as TokenRecord[];
    const now = Date.now();
    for (const rec of parsed) if (rec?.token && rec.expiresAt > now) map.set(rec.token, rec);
  } catch { /* ignore */ }
  return map;
}

function saveTokens(map: Map<string, TokenRecord>, tokensPath: string | null = HUB_TOKENS_PATH): void {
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

function stripOptionalHubPrefix(pathname: string): { normalizedPath: string; mountPrefix: string } {
  if (pathname === '/hub' || pathname === '/hub/') return { normalizedPath: '/', mountPrefix: '/hub' };
  if (pathname.startsWith('/hub/')) return { normalizedPath: pathname.slice('/hub'.length), mountPrefix: '/hub' };
  return { normalizedPath: pathname, mountPrefix: '' };
}

function getBaseUrl(req: IncomingMessage, port: number, mountPrefix: string): string {
  const xfProto = req.headers['x-forwarded-proto'];
  const xfHost = req.headers['x-forwarded-host'];
  const proto = Array.isArray(xfProto) ? xfProto[0] : xfProto;
  const host = Array.isArray(xfHost) ? xfHost[0] : xfHost || req.headers.host;
  const origin = host
    ? `${proto || (host.includes('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https')}://${host}`
    : `http://127.0.0.1:${port}`;
  return `${origin}${mountPrefix}`;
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

function isValidOAuthRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

async function readRawBody(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) { reject(new Error('Body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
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
  <title>Authorize VectorMotion Unified Studio Hub</title>
  <style>
    body { margin:0; font-family: system-ui, sans-serif; background:#0b1120; color:#e2e8f0; display:flex; align-items:center; justify-content:center; min-height:100vh; }
    .card { width:100%; max-width:420px; background:#111827; border:1px solid #1e293b; border-radius:16px; padding:28px; box-shadow:0 24px 60px rgba(0,0,0,0.45); }
    h1 { margin:0 0 8px; font-size:20px; color:#f8fafc; }
    p { margin:0 0 18px; font-size:13px; color:#94a3b8; line-height:1.5; }
    .meta { background:#0f172a; border:1px solid #1e293b; border-radius:10px; padding:10px 12px; font-size:12px; color:#cbd5e1; margin-bottom:16px; }
    label { display:block; font-size:12px; font-weight:600; color:#cbd5e1; margin-bottom:6px; }
    input[type="password"] { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:10px; border:1px solid #334155; background:#020617; color:#f8fafc; font-size:14px; margin-bottom:16px; }
    button { width:100%; padding:11px 16px; border:0; border-radius:10px; background:#3b82f6; color:#ffffff; font-weight:700; font-size:14px; cursor:pointer; }
    .err { background:#450a0a; border:1px solid #991b1b; color:#fecaca; padding:10px 12px; border-radius:10px; font-size:12px; margin-bottom:14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>VectorMotion Unified Hub MCP</h1>
    <p>One permanent connection for SVG Studio, Video Studio, and Image Studio. Enter passcode from <code>.env.hub-mcp</code>.</p>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ''}
    <div class="meta"><strong>Client:</strong> ${escapeHtml(params.clientId)}</div>
    <form method="POST" action="${escapeHtml(params.actionPath)}">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <label for="passcode">Hub Passcode</label>
      <input id="passcode" name="passcode" type="password" placeholder="Enter passcode from .env.hub-mcp" autofocus required />
      <button type="submit">Approve &amp; Connect All 3 Studios</button>
    </form>
  </div>
</body>
</html>`;
}

export async function startHubHttpServer(options?: {
  port?: number;
  host?: string;
  envConfig?: HubMcpEnvConfig;
  tokensPath?: string | null;
  backendPorts?: Partial<Record<'svg' | 'video' | 'image', number>>;
}) {
  warnIfDistStale(__dirname);
  const cfg = options?.envConfig ?? loadOrCreateHubEnvMcp();
  registerDiagnosticSecret(cfg.HUB_OAUTH_CLIENT_SECRET);
  registerDiagnosticSecret(cfg.HUB_OAUTH_PASSCODE);
  registerDiagnosticSecret(cfg.HUB_INTERNAL_KEY);
  if (options?.port !== undefined) cfg.HUB_MCP_HTTP_PORT = options.port;
  const host = options?.host ?? '127.0.0.1';
  const tokensPath = options?.tokensPath === undefined ? HUB_TOKENS_PATH : options.tokensPath;
  const router = new HubBackendRouter({ hubKey: cfg.HUB_INTERNAL_KEY, ports: options?.backendPorts });

  const authCodes = new Map<string, AuthCodeRecord>();
  const tokens = loadTokens(tokensPath);
  const registeredClients = new Map<string, { client_id: string; client_secret?: string; redirect_uris: string[] }>();
  registeredClients.set(cfg.HUB_OAUTH_CLIENT_ID, {
    client_id: cfg.HUB_OAUTH_CLIENT_ID,
    client_secret: cfg.HUB_OAUTH_CLIENT_SECRET,
    redirect_uris: [],
  });

  const httpServer = http.createServer(async (req, res) => {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const url = new URL(req.url || '/', `http://127.0.0.1:${cfg.HUB_MCP_HTTP_PORT}`);
    const { normalizedPath: pathname, mountPrefix } = stripOptionalHubPrefix(url.pathname);
    const baseUrl = getBaseUrl(req, cfg.HUB_MCP_HTTP_PORT, mountPrefix);

    try {
      if (req.method === 'GET' && pathname === '/health') {
        const studios = await router.checkAllHealth();
        sendJson(res, 200, { ok: true, service: HUB_MCP_SERVER_NAME, port: cfg.HUB_MCP_HTTP_PORT, activeCorridor: router.getActiveStudio(), studios });
        return;
      }

      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp' ||
          pathname === '/.well-known/oauth-protected-resource/hub' ||
          pathname === '/.well-known/oauth-protected-resource/hub/mcp')
      ) {
        const effectiveBase = pathname.includes('/hub') && !baseUrl.endsWith('/hub') ? `${baseUrl}/hub` : baseUrl;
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
          pathname === '/.well-known/oauth-authorization-server/hub' ||
          pathname === '/.well-known/openid-configuration' ||
          pathname === '/.well-known/openid-configuration/hub')
      ) {
        const effectiveBase = pathname.endsWith('/hub') && !baseUrl.endsWith('/hub') ? `${baseUrl}/hub` : baseUrl;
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
        const body = raw.trim() ? JSON.parse(raw) as { redirect_uris?: unknown; client_name?: string; token_endpoint_auth_method?: string } : {};
        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === 'string' && isValidOAuthRedirectUri(u)) : [];
        const newClientId = `vmh_dyn_${crypto.randomBytes(6).toString('hex')}`;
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
        if (!clientId || !isValidOAuthRedirectUri(redirectUri)) { sendJson(res, 400, { error: 'invalid_request' }); return; }
        sendHtml(res, 200, renderAuthorizeHtml({
          actionPath: `${baseUrl}/authorize`,
          clientId,
          redirectUri,
          state: url.searchParams.get('state') || '',
          scope: url.searchParams.get('scope') || 'mcp:tools',
          codeChallenge: url.searchParams.get('code_challenge') || '',
          codeChallengeMethod: url.searchParams.get('code_challenge_method') || 'S256',
        }));
        return;
      }

      if (req.method === 'POST' && pathname === '/authorize') {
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
        if (!timingSafeEqualString(passcode, cfg.HUB_OAUTH_PASSCODE)) {
          sendHtml(res, 403, renderAuthorizeHtml({ actionPath: `${baseUrl}/authorize`, clientId, redirectUri, state, scope, codeChallenge, codeChallengeMethod, error: 'Invalid passcode. Check .env.hub-mcp for HUB_OAUTH_PASSCODE.' }));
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
        if (rec.redirectUri !== (params.get('redirect_uri') || '')) { sendJson(res, 400, { error: 'invalid_grant' }); return; }
        if (rec.codeChallenge && !verifyPkceS256(params.get('code_verifier') || '', rec.codeChallenge)) {
          sendJson(res, 400, { error: 'invalid_grant' }); return;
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

        if (req.method === 'POST') {
          const diagEnabled = isDiagnosticsEnabled();
          const startedAt = Date.now();
          const requestId = createDiagnosticId('hub');
          const sessionHeader = req.headers['mcp-session-id'];
          const sessionHash = hashSessionId(Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader);
          const raw = await readRawBody(req, 20 * 1024 * 1024);
          const reqBytes = Buffer.byteLength(raw, 'utf8');
          let parsedBody: unknown;
          try {
            parsedBody = raw ? JSON.parse(raw) : undefined;
          } catch (parseErr) {
            if (diagEnabled) {
              emitDiagnostic({
                service: 'hub',
                kind: 'mcp_request',
                origin: 'external',
                requestId,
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
            throw parseErr;
          }

          if (!diagEnabled) {
            const mcpServer = new McpServer({ name: HUB_MCP_SERVER_NAME, version: '1.0.0' }, { instructions: HUB_MCP_INSTRUCTIONS });
            registerUnifiedHubTools(mcpServer, router);
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
            res.on('close', () => { void transport.close().catch(() => {}); void mcpServer.close().catch(() => {}); });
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
            origin: 'external',
            rpcMethod: rpcMeta.rpcMethod,
            toolName: rpcMeta.toolName,
            studio: rpcMeta.studio,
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
            let status: 'ok' | 'error' | 'partial_error' | 'timeout' | 'cancelled' | 'disconnected' = 'ok';
            let errorKind = diagCtx.errorKind;
            if (cancelled || isCancelNotification) {
              status = 'cancelled';
              errorKind = errorKind || 'cancelled';
            } else if (thrownErr || diagCtx.isError || res.statusCode >= 400) {
              errorKind = errorKind || classifyErrorKind(errMsg, res.statusCode >= 400 ? 'transport_error' : 'tool_error');
              status = errorKind === 'timeout' ? 'timeout' : errorKind === 'disconnect' ? 'disconnected' : 'error';
            }
            const finalCtx = diagCtx as typeof diagCtx & {
              statusOverride?: 'ok' | 'error' | 'partial_error' | 'timeout' | 'cancelled' | 'disconnected';
              completedCount?: number;
              skippedCount?: number;
              contentSummary?: { itemCount: number; textBytes: number; imageCount: number; images: Array<{ mimeType: string; bytes: number }> };
            };
            if (!cancelled && !thrownErr && finalCtx.statusOverride) {
              status = finalCtx.statusOverride;
            }
            emitDiagnostic({
              service: 'hub',
              kind: isDiscovery ? 'mcp_discovery' : 'mcp_request',
              origin: 'external',
              requestId,
              ...(sessionHash ? { sessionHash } : {}),
              rpcMethod: finalCtx.rpcMethod,
              ...(rpcMeta.isBatchJsonRpc ? { isBatchJsonRpc: true, jsonRpcBatchCount: rpcMeta.jsonRpcBatchCount } : {}),
              toolName: finalCtx.toolName,
              studio: finalCtx.studio,
              batchSize: finalCtx.batchSize,
              ...(typeof finalCtx.completedCount === 'number' ? { completedCount: finalCtx.completedCount } : {}),
              ...(typeof finalCtx.skippedCount === 'number' ? { skippedCount: finalCtx.skippedCount } : {}),
              status,
              httpStatus: res.statusCode,
              durationMs: Date.now() - startedAt,
              reqBytes,
              resBytes: wireCounter.getBytes(),
              ...(finalCtx.contentSummary ? { contentSummary: finalCtx.contentSummary } : {}),
              ...(errorKind ? { errorKind } : {}),
              ...(errMsg ? { error: errMsg } : {}),
            });
          };

          const mcpServer = new McpServer({ name: HUB_MCP_SERVER_NAME, version: '1.0.0' }, { instructions: HUB_MCP_INSTRUCTIONS });
          registerUnifiedHubTools(mcpServer, router);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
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
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => httpServer.listen(cfg.HUB_MCP_HTTP_PORT, host, () => resolve()));
  return {
    httpServer,
    router,
    config: cfg,
    close: async () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
  };
}

const isDirectEntry = Boolean(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);
if (isDirectEntry) {
  attachProcessExitDiagnostics('hub');
  startHubHttpServer()
    .then(({ config, close }) => {
      console.error(`[vectormotion-hub] Unified Gateway listening on http://127.0.0.1:${config.HUB_MCP_HTTP_PORT}/mcp`);
      console.error(`[vectormotion-hub] Approval Passcode: ${config.HUB_OAUTH_PASSCODE}`);
      const shutdown = async () => { await close(); process.exit(0); };
      process.once('SIGINT', () => { void shutdown(); });
      process.once('SIGTERM', () => { void shutdown(); });
    })
    .catch((err) => { console.error('[vectormotion-hub] Fatal error:', err); process.exit(1); });
}

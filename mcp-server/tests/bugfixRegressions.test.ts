import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebSocket } from 'ws';
import { StudioWebSocketBridge } from '../src/bridge.js';
import { clipSvgLayerToArtboard } from '../src/geometryEngine.js';
import { createMcpHttpApp } from '../src/httpServer.js';
import { registerStudioTools } from '../src/tools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const INSPECTION_DIR = path.join(REPO_ROOT, 'inspection-shots');
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function startEphemeralBridge(): Promise<{
  bridge: StudioWebSocketBridge;
  server: http.Server;
  port: number;
  cleanup: () => Promise<void>;
}> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const bridge = new StudioWebSocketBridge(port);
  bridge.start(server);
  return {
    bridge,
    server,
    port,
    cleanup: async () => {
      bridge.close();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function httpRequest(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: string,
  headers?: Record<string, string>
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Length': Buffer.byteLength(body).toString() } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// =========================================================================
// Bug #9: clipSvgLayerToArtboard composes ancestor inheritedTransformOffset
// =========================================================================

test('Bug #9: clipSvgLayerToArtboard respects inheritedTransformOffset (translate/scale/rotate) when clipping nested layers', () => {
  // 1. Nested layer lives inside a parent translated by (900, 0) on a 1000x1000 artboard.
  //    In local coords, rect x=0..200 is inside [0,1000], but in world space it spans x=900..1100 (overflows right by 100px!).
  const translatedOverflow = clipSvgLayerToArtboard({
    layerOuterSvg: '<g id="Nested_Sign"><rect x="0" y="100" width="200" height="150" fill="#3B82F6" /></g>',
    artboard: { width: 1000, height: 1000 },
    mode: 'boolean',
    inheritedTransformOffset: { x: 900, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
  });

  assert.equal(translatedOverflow.clippedShapeCount, 1, 'Expected overflowing nested rect to be trimmed');
  assert.equal(translatedOverflow.removedShapeCount, 0);
  assert.equal(translatedOverflow.changed, true);
  // Clipped local path should lie strictly inside x=[0..100] (matching world [900..1000])
  assert.match(translatedOverflow.innerSvg, /<path\b/);
  assert.ok(
    !translatedOverflow.innerSvg.includes('200'),
    `Expected overflowing x=200 coordinate trimmed away, got: ${translatedOverflow.innerSvg}`
  );

  // 2. Nested layer inside a parent translated by (500, 500) with local rect x=-100..100, y=-100..100
  //    is strictly inside artboard world [400..600, 400..600] -> MUST NOT be mistakenly clipped or removed!
  const negativeLocalInsideWorld = clipSvgLayerToArtboard({
    layerOuterSvg: '<g id="Centered_Badge"><rect x="-100" y="-100" width="200" height="200" fill="#10B981" /></g>',
    artboard: { width: 1000, height: 1000 },
    mode: 'boolean',
    inheritedTransformOffset: { x: 500, y: 500, scaleX: 1, scaleY: 1, rotation: 0 },
  });

  assert.equal(negativeLocalInsideWorld.clippedShapeCount, 0, 'World-contained shape with negative local coords must stay untouched');
  assert.equal(negativeLocalInsideWorld.removedShapeCount, 0);
  assert.equal(negativeLocalInsideWorld.changed, false);
});

// =========================================================================
// Bug #16 (Server): StudioWebSocketBridge immediately settles pending commands on close/replace
// =========================================================================

test('Bug #16 (server): StudioWebSocketBridge immediately fails pending commands on socket close & tab replacement without 20s hang', async () => {
  const { bridge, port, cleanup } = await startEphemeralBridge();
  const sockets: WebSocket[] = [];

  try {
    // 1. Client A connects, receives a command, and abruptly closes without replying
    const clientA = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(clientA);
    await new Promise<void>((resolve) => clientA.once('open', () => resolve()));
    await new Promise((r) => setTimeout(r, 30));

    const startClose = Date.now();
    const pendingClose = bridge.executeCommand({ type: 'inspect_scene' }, 20_000);
    setTimeout(() => clientA.close(), 25);

    const closeRes = await pendingClose;
    const elapsedClose = Date.now() - startClose;
    assert.equal(closeRes.ok, false);
    assert.match(closeRes.error || '', /disconnect|closed/i);
    assert.ok(elapsedClose < 2_000, `Expected immediate rejection on close, took ${elapsedClose}ms`);

    // 2. Client B connects, receives a command, then Client C connects and supersedes Client B
    const clientB = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(clientB);
    await new Promise<void>((resolve) => clientB.once('open', () => resolve()));
    await new Promise((r) => setTimeout(r, 30));

    const startReplace = Date.now();
    const pendingReplace = bridge.executeCommand({ type: 'inspect_scene' }, 20_000);

    const clientC = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(clientC);
    await new Promise<void>((resolve) => clientC.once('open', () => resolve()));

    const replaceRes = await pendingReplace;
    const elapsedReplace = Date.now() - startReplace;
    assert.equal(replaceRes.ok, false);
    assert.match(replaceRes.error || '', /superseded|disconnect/i);
    assert.ok(elapsedReplace < 2_000, `Expected immediate rejection on replacement, took ${elapsedReplace}ms`);
  } finally {
    for (const s of sockets) {
      try {
        s.terminate();
      } catch {
        // ignore
      }
    }
    await cleanup();
  }
});

// =========================================================================
// Bug #17: capture_tabs_overview reports accurate clearFolder default (true) & explicit false
// =========================================================================

test('Bug #17: capture_tabs_overview JSON response accurately reports clearFolder=true by default and clearFolder=false when set', async () => {
  const { bridge, port, cleanup } = await startEphemeralBridge();

  const clientWs = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve) => clientWs.once('open', () => resolve()));
  await new Promise((r) => setTimeout(r, 30));

  clientWs.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as {
      kind?: string;
      requestId?: string;
      payload?: { type: string; tabId?: string };
    };
    if (msg.kind !== 'execute_command' || !msg.requestId) return;

    if (msg.payload?.type === 'list_document_tabs') {
      clientWs.send(
        JSON.stringify({
          kind: 'command_result',
          requestId: msg.requestId,
          result: {
            ok: true,
            commandType: 'list_document_tabs',
            summary: '1 tab',
            data: {
              activeTabId: 'tab-1',
              tabs: [{ id: 'tab-1', name: 'Overview Test Tab', width: 800, height: 600, layerCount: 1 }],
            },
          },
        })
      );
      return;
    }

    if (msg.payload?.type === 'capture_inspection_shots') {
      clientWs.send(
        JSON.stringify({
          kind: 'command_result',
          requestId: msg.requestId,
          result: {
            ok: true,
            commandType: 'capture_inspection_shots',
            summary: 'Captured',
            data: {
              shots: [{ label: 'full', dataUrl: TINY_PNG_DATA_URL, width: 800, height: 600 }],
            },
          },
        })
      );
    }
  });

  const server = new McpServer({ name: 'test-mcp', version: '1.0.0' });
  registerStudioTools(server, bridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const mcpClient = new Client({ name: 'test-client', version: '1.0.0' });
  await mcpClient.connect(clientTransport);

  const subDir = path.join(INSPECTION_DIR, 'bug17-test-check');
  try {
    // Default (clearFolder omitted) -> response must report clearFolder: true
    const defaultCall = await mcpClient.callTool({
      name: 'capture_tabs_overview',
      arguments: { subfolder: 'bug17-test-check' },
    });
    const defaultText = (defaultCall.content as Array<{ type: string; text?: string }>)[0]?.text || '{}';
    const defaultJson = JSON.parse(defaultText) as { clearFolder: boolean };
    assert.equal(defaultJson.clearFolder, true, 'Default clearFolder must be reported as true');

    // Explicit clearFolder: false -> response must report clearFolder: false
    const falseCall = await mcpClient.callTool({
      name: 'capture_tabs_overview',
      arguments: { subfolder: 'bug17-test-check', clearFolder: false },
    });
    const falseText = (falseCall.content as Array<{ type: string; text?: string }>)[0]?.text || '{}';
    const falseJson = JSON.parse(falseText) as { clearFolder: boolean };
    assert.equal(falseJson.clearFolder, false, 'Explicit clearFolder: false must be reported as false');
  } finally {
    clientWs.close();
    await mcpClient.close();
    await cleanup();
    if (fs.existsSync(subDir)) {
      fs.rmSync(subDir, { recursive: true, force: true });
    }
  }
});

// =========================================================================
// Bug #18: OAuth 2.1 security hardening on /register, /authorize, /token
// =========================================================================

test('Bug #18: OAuth endpoints enforce confidential client_secret, redirect_uri allowlist, client binding, PKCE, and clean 400 on bad JSON', async () => {
  const bridge = new StudioWebSocketBridge(0);
  const approvalPasscode = 'test-passcode-999';
  const app = createMcpHttpApp({
    bridge,
    tokensPath: null,
    config: {
      MCP_HTTP_PORT: 4199,
      OAUTH_PASSCODE: approvalPasscode,
      OAUTH_CLIENT_ID: 'default-confidential-client',
      OAUTH_CLIENT_SECRET: 'default-super-secret',
    },
  });

  await new Promise<void>((resolve) => app.httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = app.httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const createPkce = () => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
  };

  const approveAndGetCode = async (clientId: string, redirectUri: string, challenge: string) => {
    const form = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      state: 'xyz123',
      scope: 'mcp:tools',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      passcode: approvalPasscode,
    }).toString();

    const res = await httpRequest(baseUrl, 'POST', '/authorize', form, {
      'Content-Type': 'application/x-www-form-urlencoded',
    });
    assert.equal(res.status, 302, `Expected 302 redirect on /authorize, got ${res.status}: ${res.text}`);
    const location = res.headers.location || '';
    const code = new URL(location).searchParams.get('code');
    assert.ok(code, 'Expected authorization code in redirect Location');
    return code;
  };

  try {
    // 1. Malformed JSON on /register and /token -> 400 (NOT 500!)
    const badReg = await httpRequest(baseUrl, 'POST', '/register', '{not-json', {
      'Content-Type': 'application/json',
    });
    assert.equal(badReg.status, 400);

    const badTok = await httpRequest(baseUrl, 'POST', '/token', '{not-json', {
      'Content-Type': 'application/json',
    });
    assert.equal(badTok.status, 400);

    // 2. Register a confidential client with a registered redirect_uri
    const regConfRes = await httpRequest(
      baseUrl,
      'POST',
      '/register',
      JSON.stringify({
        client_name: 'Confidential Test Client',
        redirect_uris: ['https://allowed.example/cb'],
      }),
      { 'Content-Type': 'application/json' }
    );
    assert.equal(regConfRes.status, 201);
    const confClient = JSON.parse(regConfRes.text) as {
      client_id: string;
      client_secret: string;
      token_endpoint_auth_method: string;
    };
    assert.ok(confClient.client_secret, 'Confidential client must receive a client_secret');
    assert.equal(confClient.token_endpoint_auth_method, 'client_secret_post');

    // 3. Unregistered redirect_uri on GET & POST /authorize -> 400
    const badGetAuth = await httpRequest(
      baseUrl,
      'GET',
      `/authorize?client_id=${encodeURIComponent(confClient.client_id)}&redirect_uri=${encodeURIComponent('https://evil.example/steal')}&response_type=code`
    );
    assert.equal(badGetAuth.status, 400);

    const badPostAuth = await httpRequest(
      baseUrl,
      'POST',
      '/authorize',
      new URLSearchParams({
        client_id: confClient.client_id,
        redirect_uri: 'https://evil.example/steal',
        passcode: approvalPasscode,
      }).toString(),
      { 'Content-Type': 'application/x-www-form-urlencoded' }
    );
    assert.equal(badPostAuth.status, 400);

    // 4. Confidential client OMITTING client_secret on /token MUST fail with 401 invalid_client
    const pkce1 = createPkce();
    const code1 = await approveAndGetCode(confClient.client_id, 'https://allowed.example/cb', pkce1.challenge);

    const omitSecretRes = await httpRequest(
      baseUrl,
      'POST',
      '/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: code1,
        client_id: confClient.client_id,
        redirect_uri: 'https://allowed.example/cb',
        code_verifier: pkce1.verifier,
      }).toString(),
      { 'Content-Type': 'application/x-www-form-urlencoded' }
    );
    assert.equal(omitSecretRes.status, 401, 'Confidential client omitting client_secret MUST be rejected with 401');
    assert.equal(JSON.parse(omitSecretRes.text).error, 'invalid_client');

    // 5. Confidential client with WRONG client_secret -> 401 invalid_client (fresh single-use code)
    const pkceWrong = createPkce();
    const codeWrong = await approveAndGetCode(confClient.client_id, 'https://allowed.example/cb', pkceWrong.challenge);
    const wrongSecretRes = await httpRequest(
      baseUrl,
      'POST',
      '/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: codeWrong,
        client_id: confClient.client_id,
        client_secret: 'wrong-secret',
        redirect_uri: 'https://allowed.example/cb',
        code_verifier: pkceWrong.verifier,
      }).toString(),
      { 'Content-Type': 'application/x-www-form-urlencoded' }
    );
    assert.equal(wrongSecretRes.status, 401);
    assert.equal(JSON.parse(wrongSecretRes.text).error, 'invalid_client');

    // 6. Confidential client with VALID client_secret + PKCE -> 200 + access_token (fresh single-use code)
    const pkceValid = createPkce();
    const codeValid = await approveAndGetCode(confClient.client_id, 'https://allowed.example/cb', pkceValid.challenge);
    const validConfRes = await httpRequest(
      baseUrl,
      'POST',
      '/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: codeValid,
        client_id: confClient.client_id,
        client_secret: confClient.client_secret,
        redirect_uri: 'https://allowed.example/cb',
        code_verifier: pkceValid.verifier,
      }).toString(),
      { 'Content-Type': 'application/x-www-form-urlencoded' }
    );
    assert.equal(validConfRes.status, 200);
    assert.ok(JSON.parse(validConfRes.text).access_token);

    // 7. Public PKCE client (token_endpoint_auth_method: 'none') succeeds without a secret
    const regPubRes = await httpRequest(
      baseUrl,
      'POST',
      '/register',
      JSON.stringify({
        client_name: 'Public PKCE Client',
        redirect_uris: ['https://public.example/cb'],
        token_endpoint_auth_method: 'none',
      }),
      { 'Content-Type': 'application/json' }
    );
    assert.equal(regPubRes.status, 201);
    const pubClient = JSON.parse(regPubRes.text) as {
      client_id: string;
      client_secret?: string;
      token_endpoint_auth_method: string;
    };
    assert.equal(pubClient.client_secret, undefined);
    assert.equal(pubClient.token_endpoint_auth_method, 'none');

    const pkce2 = createPkce();
    const code2 = await approveAndGetCode(pubClient.client_id, 'https://public.example/cb', pkce2.challenge);

    // Cross-client code theft attempt: confidential client tries to redeem public client's code -> 400 invalid_grant
    const crossClientRes = await httpRequest(
      baseUrl,
      'POST',
      '/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        client_id: confClient.client_id,
        client_secret: confClient.client_secret,
        redirect_uri: 'https://public.example/cb',
        code_verifier: pkce2.verifier,
      }).toString(),
      { 'Content-Type': 'application/x-www-form-urlencoded' }
    );
    assert.equal(crossClientRes.status, 400);
    assert.equal(JSON.parse(crossClientRes.text).error, 'invalid_grant');

    // Public client redeems its own code with PKCE verifier -> 200 + access_token
    const pkce3 = createPkce();
    const code3 = await approveAndGetCode(pubClient.client_id, 'https://public.example/cb', pkce3.challenge);
    const validPubRes = await httpRequest(
      baseUrl,
      'POST',
      '/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: code3,
        client_id: pubClient.client_id,
        redirect_uri: 'https://public.example/cb',
        code_verifier: pkce3.verifier,
      }).toString(),
      { 'Content-Type': 'application/x-www-form-urlencoded' }
    );
    assert.equal(validPubRes.status, 200);
    assert.ok(JSON.parse(validPubRes.text).access_token);
  } finally {
    app.stopCleanup();
    await new Promise<void>((resolve) => app.httpServer.close(() => resolve()));
    bridge.close();
  }
});

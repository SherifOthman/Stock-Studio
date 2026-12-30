import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import test from 'node:test';
import type { WebSocket as WsType } from '../../mcp-server/node_modules/@types/ws/index.js';
const require = createRequire(import.meta.url);
const { WebSocket } = require('../../mcp-server/node_modules/ws') as { WebSocket: typeof WsType };
import {
  clearRegisteredDiagnosticSecretsForTest,
  emitDiagnostic,
  flushDiagnostics,
  redactDiagnosticText,
  registerDiagnosticSecret,
  resetDiagnosticsStatsForTest,
} from '../../shared/mcpDiagnostics.mjs';
import { StudioWebSocketBridge } from '../../mcp-server/src/bridge.js';
import { createMcpHttpApp } from '../../mcp-server/src/httpServer.js';
import { startHubHttpServer } from '../src/httpServer.js';

interface DiagEntry {
  ts: string;
  service: string;
  kind: string;
  origin?: string;
  internalReason?: string;
  event?: string;
  requestId?: string;
  parentId?: string;
  rpcMethod?: string;
  toolName?: string;
  commandType?: string;
  studio?: string;
  batchSize?: number;
  batchIndex?: number;
  completedCount?: number;
  skippedCount?: number;
  status?: string;
  httpStatus?: number;
  durationMs?: number;
  reqBytes?: number;
  resBytes?: number;
  contentSummary?: {
    itemCount: number;
    textBytes: number;
    imageCount: number;
    images: Array<{ mimeType: string; bytes: number }>;
  };
  closeCode?: number;
  pendingCount?: number;
  disconnectGapMs?: number;
  errorKind?: string;
  error?: string;
  exitCode?: number;
  restartCount?: number;
  stderrTail?: string;
}

function readJsonl(filePath: string): DiagEntry[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as DiagEntry);
}

async function mintHubToken(hubPort: number, clientId: string, clientSecret: string, passcode: string): Promise<string> {
  const redirectUri = 'http://127.0.0.1:9999/callback';
  const verifier = crypto.randomBytes(24).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authRes = await fetch(`http://127.0.0.1:${hubPort}/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      state: 'st1',
      scope: 'mcp:tools',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      passcode,
    }),
  });
  assert.equal(authRes.status, 302);
  const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
  const tokRes = await fetch(`http://127.0.0.1:${hubPort}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokRes.status, 200);
  const tokJson = (await tokRes.json()) as { access_token: string };
  return tokJson.access_token;
}

async function postMcp(port: number, token: string, body: unknown, signal?: AbortSignal): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  return { status: res.status, text };
}

test('MCP diagnostics: single call, batch partial failure, large SVG UTF-8 bytes, containment internal call, discovery, cancel, bridge lifecycle, rotation & secret redaction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-mcp-diag-'));
  const logFile = path.join(tmpDir, 'mcp-diagnostics.jsonl');

  const prevEnv = {
    VM_MCP_DIAG: process.env.VM_MCP_DIAG,
    VM_MCP_DIAG_LOG: process.env.VM_MCP_DIAG_LOG,
    VM_MCP_DIAG_MAX_BYTES: process.env.VM_MCP_DIAG_MAX_BYTES,
    VM_MCP_DIAG_MAX_FILES: process.env.VM_MCP_DIAG_MAX_FILES,
    VM_HUB_INTERNAL_KEY: process.env.VM_HUB_INTERNAL_KEY,
  };

  const hubSecret = 'SYNTH_HUB_SECRET_99887766';
  const hubPass = 'SYNTH_PASS_445566';
  const hubKey = 'SYNTH_INTERNAL_KEY_112233445566';
  const svgSecret = 'SYNTH_SVG_SECRET_77665544';
  const svgPass = 'SYNTH_SVG_PASS_332211';

  process.env.VM_HUB_INTERNAL_KEY = hubKey;
  process.env.VM_MCP_DIAG_LOG = logFile;
  delete process.env.VM_MCP_DIAG; // Start disabled to confirm opt-in & identical payloads

  const bridge = new StudioWebSocketBridge(0);
  const svgApp = createMcpHttpApp({
    bridge,
    tokensPath: null,
    config: {
      OAUTH_CLIENT_ID: 'vm_diag_svg',
      OAUTH_CLIENT_SECRET: svgSecret,
      OAUTH_PASSCODE: svgPass,
      MCP_HTTP_PORT: 0,
    },
  });
  bridge.start(svgApp.httpServer);
  await new Promise<void>((resolve) => svgApp.httpServer.listen(0, '127.0.0.1', () => resolve()));
  const svgPort = (svgApp.httpServer.address() as AddressInfo).port;

  const hub = await startHubHttpServer({
    port: 0,
    host: '127.0.0.1',
    tokensPath: null,
    backendPorts: { svg: svgPort, video: 49993, image: 49994 },
    envConfig: {
      HUB_OAUTH_CLIENT_ID: 'vmh_diag_hub',
      HUB_OAUTH_CLIENT_SECRET: hubSecret,
      HUB_OAUTH_PASSCODE: hubPass,
      HUB_INTERNAL_KEY: hubKey,
      HUB_MCP_HTTP_PORT: 0,
    },
  });
  const hubPort = (hub.httpServer.address() as AddressInfo).port;

  // Synthetic large SVG (>250 KB UTF-8 with multibyte chars so UTF-8 byte count != JS length)
  const multibyteSegment = '<path id="seg" d="M0 0 L10 0 L10 10 Z" data-note="€→★" fill="#2563EB"/>';
  const largeSvgPayload = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">${multibyteSegment.repeat(3600)}</svg>`;
  const largeSvgUtf8Bytes = Buffer.byteLength(largeSvgPayload, 'utf8');
  assert.ok(largeSvgUtf8Bytes > 250_000, `Expected >250KB SVG, got ${largeSvgUtf8Bytes}`);
  assert.ok(largeSvgUtf8Bytes > largeSvgPayload.length, 'Expected multibyte UTF-8 length > UTF-16 length');

  const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const tinyPngBytes = Buffer.byteLength(tinyPngBase64, 'base64');

  let slowRespond = false;
  let wsHandlerMode: 'normal' | 'silent' | 'close_on_cmd' = 'normal';

  const attachMockBrowser = async (): Promise<WsType> => {
    const ws = new WebSocket(`ws://127.0.0.1:${svgPort}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { kind?: string; requestId?: string; payload?: { type?: string; id?: string } };
      if (msg.kind === 'ping') {
        ws.send(JSON.stringify({ kind: 'pong', requestId: msg.requestId }));
        return;
      }
      if (msg.kind !== 'execute_command' || !msg.requestId) return;
      if (wsHandlerMode === 'silent') return;
      if (wsHandlerMode === 'close_on_cmd') {
        ws.close(1001, 'Simulated browser disconnect with Bearer secret_ws_tok_999');
        return;
      }

      const cmdType = msg.payload?.type;
      const sendResult = (result: Record<string, unknown>) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ kind: 'command_result', requestId: msg.requestId, result }));
        }
      };

      if (cmdType === 'list_document_tabs') {
        const delay = slowRespond ? 350 : 0;
        setTimeout(() => sendResult({ ok: true, commandType: cmdType, data: { tabs: [{ id: 'tab_1', name: 'Test', width: 1000, height: 1000 }] } }), delay);
      } else if (cmdType === 'get_document_svg') {
        sendResult({ ok: true, commandType: cmdType, data: { svg: largeSvgPayload, artboard: { width: 1000, height: 1000 } } });
      } else if (cmdType === 'export_clean_svg') {
        sendResult({ ok: true, commandType: cmdType, data: { svg: largeSvgPayload, artboard: { width: 1000, height: 1000 } } });
      } else if (cmdType === 'upsert_layer') {
        sendResult({ ok: true, commandType: cmdType, data: { layerId: msg.payload?.id ?? 'layer_1' } });
      } else if (cmdType === 'inspect_scene') {
        sendResult({ ok: true, commandType: cmdType, data: { snapshotBase64: `data:image/png;base64,${tinyPngBase64}` } });
      } else if (cmdType === 'delete_layer') {
        sendResult({ ok: false, commandType: cmdType, error: `Cannot delete layer; Bearer tok_leaked_12345 passcode=${hubPass} <svg><path d="M0 0"/></svg>` });
      } else {
        sendResult({ ok: true, commandType: cmdType, data: { ok: true } });
      }
    });
    return ws;
  };

  let ws: WsType | null = null;

  try {
    ws = await attachMockBrowser();
    const token = await mintHubToken(hubPort, 'vmh_diag_hub', hubSecret, hubPass);

    // 1. Verify opt-in default OFF + baseline response payload
    const offRes = await postMcp(hubPort, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'studio_call', arguments: { studio: 'svg', tool: 'list_document_tabs', args: {} } },
    });
    assert.equal(offRes.status, 200);
    await flushDiagnostics();
    assert.equal(fs.existsSync(logFile), false, 'Diagnostics must not write when VM_MCP_DIAG is unset');

    // Enable diagnostics now
    process.env.VM_MCP_DIAG = '1';

    // Reconnect mock browser with diagnostics enabled so initial 'connected' event is recorded
    ws.close(1000, 'restart with diagnostics');
    await new Promise((r) => setTimeout(r, 40));
    ws = await attachMockBrowser();

    // 2. Verify identical response payload when diagnostics ON
    const onRes = await postMcp(hubPort, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'studio_call', arguments: { studio: 'svg', tool: 'list_document_tabs', args: {} } },
    });
    assert.equal(onRes.status, 200);
    assert.equal(onRes.text, offRes.text, 'Diagnostic instrumentation must not alter tool response payloads');

    // 3. Discovery calls
    const initRes = await postMcp(hubPort, token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'synth-client', version: '1.0.0' } },
    });
    assert.equal(initRes.status, 200);

    const listRes = await postMcp(hubPort, token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
      params: {},
    });
    assert.equal(listRes.status, 200);

    // 4. Single call with internal containment check (upsert_layer triggers get_document_svg internally)
    const upsertRes = await postMcp(hubPort, token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'studio_call',
        arguments: {
          studio: 'svg',
          tool: 'upsert_layer',
          args: { id: 'sky_layer', innerSvg: '<rect x="0" y="0" width="100" height="100" fill="#112233"/>' },
        },
      },
    });
    assert.equal(upsertRes.status, 200);

    // 5. Large SVG response + image content summary
    const largeSvgRes = await postMcp(hubPort, token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'studio_call', arguments: { studio: 'svg', tool: 'export_clean_svg', args: {} } },
    });
    assert.equal(largeSvgRes.status, 200);

    const imgRes = await postMcp(hubPort, token, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'studio_call', arguments: { studio: 'svg', tool: 'inspect_scene', args: {} } },
    });
    assert.equal(imgRes.status, 200);

    // 6. Batch partial failure (3 steps: step 0 ok, step 1 error with secrets, step 2 skipped)
    const batchRes = await postMcp(hubPort, token, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'studio_batch',
        arguments: {
          studio: 'svg',
          calls: [
            { tool: 'list_document_tabs', args: {} },
            { tool: 'delete_layer', args: { layerId: 'missing' } },
            { tool: 'list_document_tabs', args: {} },
          ],
        },
      },
    });
    assert.equal(batchRes.status, 200);

    // 7. Cancellation notification
    const cancelNotifRes = await postMcp(hubPort, token, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 99, reason: 'user cancelled' },
    });
    assert.ok(cancelNotifRes.status === 202 || cancelNotifRes.status === 200);

    // 8. Aborted in-flight request (client disconnect/cancellation)
    slowRespond = true;
    const ac = new AbortController();
    const slowPromise = postMcp(
      hubPort,
      token,
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'studio_call', arguments: { studio: 'svg', tool: 'list_document_tabs', args: {} } },
      },
      ac.signal
    ).catch(() => null);
    setTimeout(() => ac.abort(), 80);
    await slowPromise;
    await new Promise((r) => setTimeout(r, 80));
    slowRespond = false;

    // 9. Simulated bridge disconnect + reconnect + timeout
    wsHandlerMode = 'close_on_cmd';
    const disconnRes = await bridge.executeCommand({ type: 'list_document_tabs' }, 2000);
    assert.equal(disconnRes.ok, false);
    await new Promise((r) => setTimeout(r, 60));

    wsHandlerMode = 'silent';
    ws = await attachMockBrowser();
    const timeoutRes = await bridge.executeCommand({ type: 'list_document_tabs' }, 60);
    assert.equal(timeoutRes.ok, false);
    assert.ok(timeoutRes.error?.includes('timed out'));

    await flushDiagnostics();
    const rawLog = fs.readFileSync(logFile, 'utf8');
    const entries = readJsonl(logFile);

    // Check discovery records
    assert.ok(entries.some((e) => e.service === 'hub' && e.kind === 'mcp_discovery' && e.rpcMethod === 'initialize'));
    assert.ok(entries.some((e) => e.service === 'hub' && e.kind === 'mcp_discovery' && e.rpcMethod === 'tools/list'));

    // Check single batch counted as ONE external hub request with 2 correlated batch_items
    const externalBatch = entries.filter((e) => e.service === 'hub' && e.kind === 'mcp_request' && e.origin === 'external' && e.toolName === 'studio_batch');
    assert.equal(externalBatch.length, 1);
    assert.equal(externalBatch[0].batchSize, 3);
    assert.equal(externalBatch[0].completedCount, 1);
    assert.equal(externalBatch[0].skippedCount, 1);
    assert.equal(externalBatch[0].status, 'partial_error');

    const batchItems = entries.filter((e) => e.service === 'hub' && e.kind === 'batch_item' && e.parentId === externalBatch[0].requestId);
    assert.equal(batchItems.length, 2);
    assert.equal(batchItems[0].origin, 'internal');
    assert.equal(batchItems[0].batchIndex, 0);
    assert.equal(batchItems[0].status, 'ok');
    assert.equal(batchItems[1].batchIndex, 1);
    assert.equal(batchItems[1].status, 'error');
    assert.equal(externalBatch[0].error?.includes('list_document_tabs'), false, 'studio_batch error summary must not dump previous step outputs');

    // Check Hub -> SVG correlation separated from external calls
    const svgHubInternal = entries.filter((e) => e.service === 'svg-mcp' && e.origin === 'hub_internal');
    assert.ok(svgHubInternal.length >= 4);
    assert.ok(svgHubInternal.every((e) => Boolean(e.parentId)));

    // Check internal containment check is marked separately from external requests
    const containmentBridge = entries.filter(
      (e) => e.service === 'svg-mcp' && e.kind === 'bridge_command' && e.internalReason === 'containment_check' && e.commandType === 'get_document_svg'
    );
    assert.ok(containmentBridge.length >= 1, 'Expected internal containment_check bridge command record');
    assert.equal(containmentBridge[0].origin, 'internal');
    assert.ok(containmentBridge[0].parentId);

    // Check large SVG response wire bytes (actual serialized UTF-8)
    const largeSvgEntry = entries.find((e) => e.service === 'svg-mcp' && e.kind === 'mcp_request' && e.toolName === 'export_clean_svg');
    assert.ok(largeSvgEntry, 'Expected SVG export_clean_svg entry');
    assert.ok((largeSvgEntry.resBytes ?? 0) >= largeSvgUtf8Bytes, `Expected resBytes >= ${largeSvgUtf8Bytes}, got ${largeSvgEntry.resBytes}`);
    assert.ok((largeSvgEntry.contentSummary?.textBytes ?? 0) >= largeSvgUtf8Bytes, `Expected contentSummary.textBytes >= ${largeSvgUtf8Bytes}`);

    // Check image content summary (mimeType/count/bytes only)
    const imgEntry = entries.find((e) => e.service === 'hub' && e.kind === 'mcp_proxy' && e.toolName === 'inspect_scene');
    assert.ok(imgEntry?.contentSummary, 'Expected image contentSummary');
    assert.equal(imgEntry.contentSummary.imageCount, 1);
    assert.equal(imgEntry.contentSummary.images[0].mimeType, 'image/png');
    assert.equal(imgEntry.contentSummary.images[0].bytes, tinyPngBytes);

    // Check cancellation
    assert.ok(entries.some((e) => e.service === 'hub' && e.rpcMethod === 'notifications/cancelled' && e.status === 'cancelled'));

    // Check bridge disconnect, reconnect, and timeout
    assert.ok(entries.some((e) => e.kind === 'bridge_event' && e.event === 'reconnected'));
    assert.ok(entries.some((e) => e.kind === 'bridge_event' && e.event === 'disconnected' && e.closeCode === 1001 && (e.pendingCount ?? 0) >= 1));
    assert.ok(entries.some((e) => e.kind === 'bridge_event' && e.event === 'reconnected' && typeof e.disconnectGapMs === 'number'));
    assert.ok(entries.some((e) => e.kind === 'bridge_command' && e.status === 'timeout' && e.errorKind === 'timeout'));

    // Also verify fresh bridge emits initial 'connected' event
    const freshBridge = new StudioWebSocketBridge(0);
    freshBridge.start();
    const freshPort = ((freshBridge as unknown as { wss: { address: () => AddressInfo } }).wss.address()).port;
    const freshWs = new WebSocket(`ws://127.0.0.1:${freshPort}`);
    await new Promise<void>((resolve, reject) => {
      freshWs.once('open', () => resolve());
      freshWs.once('error', reject);
    });
    await new Promise((r) => setTimeout(r, 40));
    freshWs.close(1000, 'done');
    await new Promise((r) => setTimeout(r, 40));
    freshBridge.close();
    await flushDiagnostics();
    const updatedEntries = readJsonl(logFile);
    assert.ok(updatedEntries.some((e) => e.kind === 'bridge_event' && e.event === 'connected'));

    // Optionally dump sample redacted lines when debugging
    if (process.env.VM_PRINT_DIAG_SAMPLES === '1') {
      const picks = [
        updatedEntries.find((e) => e.service === 'hub' && e.kind === 'mcp_discovery' && e.rpcMethod === 'tools/list'),
        updatedEntries.find((e) => e.service === 'hub' && e.kind === 'mcp_request' && e.toolName === 'studio_batch'),
        updatedEntries.find((e) => e.service === 'hub' && e.kind === 'batch_item' && e.status === 'error'),
        updatedEntries.find((e) => e.service === 'svg-mcp' && e.kind === 'mcp_request' && e.toolName === 'export_clean_svg'),
        updatedEntries.find((e) => e.service === 'svg-mcp' && e.kind === 'bridge_command' && e.internalReason === 'containment_check'),
        updatedEntries.find((e) => e.service === 'hub' && e.kind === 'mcp_proxy' && e.toolName === 'inspect_scene'),
        updatedEntries.find((e) => e.kind === 'bridge_event' && e.event === 'disconnected' && e.closeCode === 1001),
        updatedEntries.find((e) => e.kind === 'bridge_command' && e.status === 'timeout'),
      ].filter(Boolean);
      console.log('SAMPLE_RECORDS:\n' + picks.map((p) => JSON.stringify(p)).join('\n'));
    }

    // Secret & raw-payload redaction checks across the ENTIRE JSONL log
    for (const forbidden of [
      hubSecret,
      hubPass,
      hubKey,
      svgSecret,
      svgPass,
      token,
      'tok_leaked_12345',
      'secret_ws_tok_999',
      tinyPngBase64.slice(0, 32),
      'data-note="€→★"',
      '<svg xmlns=',
    ]) {
      assert.equal(rawLog.includes(forbidden), false, `Diagnostic log must not leak sensitive/raw content: ${forbidden}`);
    }

    // Check standalone redaction helper
    registerDiagnosticSecret('MY_SUPER_PRIVATE_VALUE_XYZ');
    const redacted = redactDiagnosticText(
      'MY_SUPER_PRIVATE_VALUE_XYZ Basic YWJjOnNlYw== client_secret="abc123" <svg><path d="M1 1"/></svg> data:image/jpeg;base64,AAAA'
    )!;
    assert.equal(redacted.includes('MY_SUPER_PRIVATE_VALUE_XYZ'), false);
    assert.equal(redacted.includes('YWJjOnNlYw=='), false);
    assert.equal(redacted.includes('abc123'), false);
    assert.equal(redacted.includes('<svg'), false);
    assert.equal(redacted.includes('AAAA'), false);

    // 10. Log rotation bounds check
    const rotPath = path.join(tmpDir, 'rotate-test.jsonl');
    for (let i = 0; i < 20; i++) {
      emitDiagnostic(
        { service: 'hub', kind: 'mcp_request', toolName: `rot_${i}`, error: 'x'.repeat(220) },
        { sync: true, logPath: rotPath, maxBytes: 1200, maxFiles: 3 }
      );
    }
    const rotFiles = fs.readdirSync(tmpDir).filter((n) => n.startsWith('rotate-test'));
    assert.ok(rotFiles.includes('rotate-test.jsonl'));
    assert.ok(rotFiles.includes('rotate-test.1.jsonl'));
    assert.ok(rotFiles.includes('rotate-test.2.jsonl'));
    assert.equal(rotFiles.includes('rotate-test.3.jsonl'), false, 'Rotation must stay bounded to maxFiles=3');

    // 11. Launcher crash-log rotation & exit-code JSONL test (PowerShell 5.1 syntax + behavior in temp dir only)
    if (process.platform === 'win32') {
      const psTmp = path.join(tmpDir, 'ps-launcher-test');
      fs.mkdirSync(psTmp, { recursive: true });
      const testDir = path.dirname(fileURLToPath(import.meta.url));
      const launcherSrc = fs.readFileSync(path.resolve(testDir, '..', '..', 'scripts', 'launch-studio.ps1'), 'utf8');
      const fnStart = launcherSrc.indexOf('function Redact-DiagText');
      const fnEnd = launcherSrc.indexOf('foreach ($f in @($ViteOut');
      assert.ok(fnStart > 0 && fnEnd > fnStart, 'Expected launcher diagnostic helper block');
      const helperScript = launcherSrc.slice(fnStart, fnEnd);
      const testErr = path.join(psTmp, 'hub-mcp.err.log');
      fs.writeFileSync(testErr, 'Fatal crash Bearer super_secret_token_xyz passcode=my_pass_123\n', 'utf8');
      const psDiagLog = path.join(psTmp, 'diagnostics', 'mcp-diagnostics.jsonl');
      const psCmd = `
        $ErrorActionPreference = 'Stop'
        $DiagDir = '${path.join(psTmp, 'diagnostics').replace(/'/g, "''")}'
        $DiagLogFile = '${psDiagLog.replace(/'/g, "''")}'
        $ProcLogArchiveDir = '${path.join(psTmp, 'diagnostics', 'process-logs').replace(/'/g, "''")}'
        $MaxArchivedLogsPerStream = 2
        $MaxDiagFileBytes = 50000
        $MaxDiagFiles = 3
        ${helperScript}
        $tail = Get-RedactedLogTail -FilePath '${testErr.replace(/'/g, "''")}'
        Write-LauncherDiagnosticEvent -EventName 'child_exit_restart' -Target 'hub' -TargetPid 4242 -ExitCode 1 -Reason 'unexpected_exit' -RestartCount 1 -StderrTail $tail
        Rotate-StudioProcessLog -FilePath '${testErr.replace(/'/g, "''")}' -Label 'restart1'
        for ($k = 2; $k -le 4; $k++) {
          Set-Content -Path '${testErr.replace(/'/g, "''")}' -Value "err $k"
          Rotate-StudioProcessLog -FilePath '${testErr.replace(/'/g, "''")}' -Label "restart$k"
        }
      `;
      execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], { stdio: 'inherit' });
      const psEntries = readJsonl(psDiagLog);
      assert.equal(psEntries.length, 1);
      assert.equal(psEntries[0].service, 'launcher');
      assert.equal(psEntries[0].event, 'child_exit_restart');
      assert.equal(psEntries[0].exitCode, 1);
      assert.equal(psEntries[0].restartCount, 1);
      assert.equal(psEntries[0].stderrTail?.includes('super_secret_token_xyz'), false);
      assert.equal(psEntries[0].stderrTail?.includes('my_pass_123'), false);
      const archives = fs.readdirSync(path.join(psTmp, 'diagnostics', 'process-logs'));
      assert.equal(archives.length, 2, 'Launcher archive rotation must stay bounded');
    }
  } finally {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.close();
    }
    bridge.close();
    svgApp.stopCleanup();
    await new Promise<void>((resolve) => svgApp.httpServer.close(() => resolve()));
    await hub.close();
    await flushDiagnostics();
    clearRegisteredDiagnosticSecretsForTest();
    resetDiagnosticsStatsForTest();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

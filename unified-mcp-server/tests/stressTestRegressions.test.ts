import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { HubBackendRouter } from '../src/hubClient.js';
import { registerUnifiedHubTools } from '../src/tools.js';

test('HubBackendRouter.waitForBridgeConnected polls until target studio reports bridgeConnected=true', async () => {
  let healthHits = 0;
  const mockServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      healthHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bridgeConnected: healthHits >= 3 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = (mockServer.address() as AddressInfo).port;

  try {
    const router = new HubBackendRouter({ hubKey: 'test', ports: { svg: port } });
    const connected = await router.waitForBridgeConnected('svg', 1500, 30);
    assert.equal(connected, true);
    assert.ok(healthHits >= 3, `Expected polling until 3rd hit, got ${healthHits}`);
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});

test('Unified Hub registers svg_carve_shaded_region, svg_fit_or_align, and forces includeLayoutPrecision=true in svg_run_audits', async () => {
  const registered = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  const fakeServer = {
    tool(name: string, _desc: string, _schema: unknown, _ann: unknown, cb: (args: Record<string, unknown>) => Promise<unknown>) {
      registered.set(name, cb);
    },
  } as unknown as McpServer;

  const calls: Array<{ studio: string; tool: string; args: Record<string, unknown> }> = [];
  const fakeRouter = {
    callStudioTool: async (studio: string, tool: string, args: Record<string, unknown>) => {
      calls.push({ studio, tool, args });
      return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ ok: true }) }] };
    },
    getActiveStudio: () => 'svg',
    checkAllHealth: async () => ({ svg: { online: true }, video: { online: true }, image: { online: true } }),
    enterStudioCorridor: async () => ({ ok: true, studio: 'svg', label: 'SVG', bridgeConnected: true, instructions: '', tools: [] }),
  } as unknown as HubBackendRouter;

  registerUnifiedHubTools(fakeServer, fakeRouter);

  assert.ok(registered.has('svg_apply_lighting'), 'svg_apply_lighting canonical Hub shortcut must be registered');
  assert.ok(registered.has('svg_project_shadow'), 'svg_project_shadow canonical Hub shortcut must be registered');
  assert.ok(registered.has('svg_carve_shaded_region'), 'svg_carve_shaded_region Hub shortcut must remain registered');
  assert.ok(registered.has('svg_fit_or_align'), 'svg_fit_or_align Hub shortcut must be registered');

  await registered.get('svg_apply_lighting')!({ receiverLayerId: 'Floor', lights: [] });
  await registered.get('svg_project_shadow')!({ source: { layerId: 'Col' }, receiverLayerId: 'Floor' });
  assert.ok(calls.some((c) => c.studio === 'svg' && c.tool === 'apply_lighting'));
  assert.ok(calls.some((c) => c.studio === 'svg' && c.tool === 'project_shadow'));

  const runAudits = registered.get('svg_run_audits');
  assert.ok(runAudits);
  await runAudits({ tabId: 'tab_1' });

  const seamsCall = calls.find((c) => c.tool === 'audit_seams');
  assert.ok(seamsCall, 'svg_run_audits must call audit_seams');
  assert.equal(seamsCall.args.includeLayoutPrecision, true, 'svg_run_audits must pass includeLayoutPrecision: true');
});

test('hub reports partial failure without running subsequent edits or dropping previews', async () => {
  let batch: any;
  const server = {
    tool(name: string, _desc: string, _schema: unknown, hints: {readOnlyHint: boolean}, cb: unknown) {
      if (name === 'studio_batch') {
        assert.equal(hints.readOnlyHint, false);
        batch = cb;
      }
    }
  };
  let calls = 0;
  const router = {
    async callStudioTool() {
      calls++;
      return calls === 1
        ? { content: [{type: 'image', data: 'AA==', mimeType: 'image/png'}] }
        : { isError: true, content: [{type: 'text', text: 'invalid scene'}] };
    }
  };
  registerUnifiedHubTools(server as unknown as McpServer, router as unknown as HubBackendRouter);
  const result = await batch({studio: 'image', calls: ['preview', 'build', 'export'].map(tool => ({tool}))});
  assert.equal(calls, 2);
  assert.equal(result.isError, true);
  assert.equal(result.content[1].type, 'image');
  const report = JSON.parse(result.content[0].text);
  assert.equal(report.ok, false);
  assert.equal(report.skipped, 1);
  assert.equal(report.results[1].output, 'invalid scene');
});

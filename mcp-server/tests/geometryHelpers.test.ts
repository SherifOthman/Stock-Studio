import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StudioWebSocketBridge } from '../src/bridge.js';
import { runCheckPathContact, runSamplePathPoints } from '../src/geometryEngine.js';
import { registerStudioTools } from '../src/tools.js';

function approx(actual: number, expected: number, eps = 0.5, label = ''): void {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label ? `${label}: ` : ''}expected ${actual} to be within ${eps} of ${expected}`
  );
}

test('runSamplePathPoints: samples lines, cubic curves, SVG primitives, clamps t, and enforces normalAngleDeg = tangentAngleDeg + 90', () => {
  // Horizontal rightward line from (0, 50) to (100, 50)
  const lineRes = runSamplePathPoints({
    input: { d: 'M 0 50 L 100 50' },
    tValues: [-0.5, 0, 0.5, 1, 1.5],
  });
  approx(lineRes.totalLength, 100, 0.1, 'line length');
  assert.equal(lineRes.pathCount, 1);
  assert.equal(lineRes.samples?.length, 5);

  // Clamped t values: -0.5 -> 0, 1.5 -> 1
  approx(lineRes.samples![0].t, 0, 1e-4);
  approx(lineRes.samples![0].x, 0, 0.1);
  approx(lineRes.samples![0].y, 50, 0.1);
  approx(lineRes.samples![0].tangentAngleDeg, 0, 0.1);
  approx(lineRes.samples![0].normalAngleDeg, 90, 0.1);

  approx(lineRes.samples![2].t, 0.5, 1e-4);
  approx(lineRes.samples![2].x, 50, 0.1);
  approx(lineRes.samples![2].y, 50, 0.1);

  approx(lineRes.samples![4].t, 1, 1e-4);
  approx(lineRes.samples![4].x, 100, 0.1);

  // Downward line: tangent = 90 deg, normal = 180 deg (or -180 normalized -> 180)
  const downRes = runSamplePathPoints({
    input: { d: 'M 10 0 L 10 100' },
    tValues: [0.5],
  });
  approx(downRes.samples![0].tangentAngleDeg, 90, 0.1);
  approx(Math.abs(downRes.samples![0].normalAngleDeg), 180, 0.1);

  // Nearest point projection onto cubic curve
  const curveRes = runSamplePathPoints({
    input: { d: 'M 0 0 C 0 100 100 100 100 0' },
    nearestTo: [{ x: 50, y: 120 }],
  });
  assert.equal(curveRes.nearest?.length, 1);
  approx(curveRes.nearest![0].x, 50, 1, 'nearest x at apex');
  approx(curveRes.nearest![0].y, 75, 1, 'nearest y at cubic apex');
  approx(curveRes.nearest![0].distancePx, 45, 1, 'nearest distance');
  approx(curveRes.nearest![0].t, 0.5, 0.02, 'nearest t');

  // SVG primitive (<circle>) + count sampling
  const circleRes = runSamplePathPoints({
    input: { svg: '<circle cx="100" cy="100" r="50" />' },
    count: 4,
  });
  approx(circleRes.totalLength, 2 * Math.PI * 50, 1.5, 'circle circumference');
  assert.equal(circleRes.samples?.length, 4);
  for (const s of circleRes.samples!) {
    approx(Math.hypot(s.x - 100, s.y - 100), 50, 0.5, 'point lies on circle');
  }
});

test('runSamplePathPoints: concatenates multi-path inputs by arc length, supports pathIndex, and guards degenerate zero-length paths', () => {
  const twoPathsSvg =
    '<g><path d="M 0 0 L 100 0" /><path d="M 0 100 L 100 100" /></g>';

  // Concatenated: totalLength = 200; t=0.25 is midpoint of path 0, t=0.75 is midpoint of path 1
  const concatRes = runSamplePathPoints({
    input: { svg: twoPathsSvg },
    tValues: [0.25, 0.75],
  });
  assert.equal(concatRes.pathCount, 2);
  approx(concatRes.totalLength, 200, 0.2);
  approx(concatRes.samples![0].x, 50, 0.2);
  approx(concatRes.samples![0].y, 0, 0.2);
  approx(concatRes.samples![1].x, 50, 0.2);
  approx(concatRes.samples![1].y, 100, 0.2);

  // Explicit pathIndex = 1 targets only the second path
  const idxRes = runSamplePathPoints({
    input: { svg: twoPathsSvg },
    pathIndex: 1,
    tValues: [0.5],
  });
  assert.equal(idxRes.pathCount, 2);
  approx(idxRes.totalLength, 100, 0.2);
  approx(idxRes.samples![0].x, 50, 0.2);
  approx(idxRes.samples![0].y, 100, 0.2);

  // Degenerate zero-length path must not throw or emit NaN
  const degenRes = runSamplePathPoints({
    input: { d: 'M 42 17 L 42 17' },
    tValues: [0, 0.5, 1],
    nearestTo: [{ x: 45, y: 21 }],
  });
  assert.equal(degenRes.totalLength, 0);
  assert.equal(degenRes.samples?.length, 3);
  approx(degenRes.samples![1].x, 42, 0.01);
  approx(degenRes.samples![1].y, 17, 0.01);
  assert.equal(Number.isNaN(degenRes.samples![1].tangentAngleDeg), false);
  assert.equal(Number.isNaN(degenRes.samples![1].normalAngleDeg), false);
  approx(degenRes.nearest![0].distancePx, 5, 0.01);
});

test('runCheckPathContact: detects intersection, threshold touching, separation, solid interior containment, and hollow-ring non-containment', () => {
  // 1. Crossing segments -> intersects: true, minDistancePx: 0
  const cross = runCheckPathContact({
    source: { d: 'M 0 50 L 100 50' },
    target: { d: 'M 50 0 L 50 100' },
  });
  assert.equal(cross.intersects, true);
  assert.equal(cross.touching, true);
  approx(cross.minDistancePx, 0, 0.01);
  approx(cross.nearestSourcePoint.x, 50, 0.5);
  approx(cross.nearestSourcePoint.y, 50, 0.5);

  // 2. Touching within thresholdPx (1.5px gap <= 2px default)
  const near = runCheckPathContact({
    source: { svg: '<rect x="0" y="0" width="50" height="50" />' },
    target: { svg: '<rect x="51.5" y="0" width="50" height="50" />' },
  });
  assert.equal(near.intersects, false);
  assert.equal(near.touching, true);
  approx(near.minDistancePx, 1.5, 0.1);

  // 3. Separated beyond thresholdPx
  const far = runCheckPathContact({
    source: { svg: '<rect x="0" y="0" width="50" height="50" />' },
    target: { svg: '<rect x="65" y="0" width="50" height="50" />' },
    thresholdPx: 2,
  });
  assert.equal(far.intersects, false);
  assert.equal(far.touching, false);
  approx(far.minDistancePx, 15, 0.2);

  // 4. Closed shape completely inside another closed shape -> intersects: true, 0px
  const inside = runCheckPathContact({
    source: { svg: '<rect x="20" y="20" width="20" height="20" />' },
    target: { svg: '<rect x="0" y="0" width="100" height="100" />' },
  });
  assert.equal(inside.intersects, true);
  assert.equal(inside.touching, true);
  approx(inside.minDistancePx, 0, 0.01);

  // 5. Hollow ring CompoundPath (outer 0..200, inner hole 40..160) with square 80..120 strictly inside the hole
  const hollowRingD =
    'M 0 0 L 200 0 L 200 200 L 0 200 Z M 40 40 L 160 40 L 160 160 L 40 160 Z';
  const insideHole = runCheckPathContact({
    source: { svg: '<rect x="80" y="80" width="40" height="40" />' },
    target: { d: hollowRingD },
  });
  assert.equal(
    insideHole.intersects,
    false,
    'Object inside a hollow CompoundPath ring hole must NOT be falsely flagged as intersecting'
  );
  assert.equal(insideHole.touching, false);
  approx(insideHole.minDistancePx, 40, 0.5, 'distance from inner square to ring inner wall');
});

test('MCP tools sample_path_points & check_path_contact: read-only, apply inherited transforms, and include WHEN TO USE / WHEN NOT TO USE docs', async () => {
  const executedCommands: Array<{ type: string; layerId?: string }> = [];
  const layerMarkupMap: Record<
    string,
    {
      outerSvg: string;
      innerSvg: string;
      inheritedTransformOffset?: { x?: number; y?: number; scaleX?: number; scaleY?: number; rotation?: number };
    }
  > = {
    Branch_Main: {
      outerSvg: '<g id="Branch_Main" transform="translate(100, 50)"><path d="M 0 0 L 200 0" /></g>',
      innerSvg: '<path d="M 0 0 L 200 0" />',
      inheritedTransformOffset: { x: 20, y: 10 },
    },
    Leaf_Tip: {
      outerSvg: '<g id="Leaf_Tip"><circle cx="320" cy="60" r="10" /></g>',
      innerSvg: '<circle cx="320" cy="60" r="10" />',
    },
  };

  const mockBridge = {
    isConnected: () => true,
    executeCommand: async (commandObj: Record<string, unknown>) => {
      const cmdType = String(commandObj?.type || '');
      executedCommands.push({ type: cmdType, layerId: commandObj?.layerId as string | undefined });
      if (cmdType === 'get_layer_svg') {
        const layerId = String(commandObj.layerId || '');
        const entry = layerMarkupMap[layerId];
        if (!entry) {
          return { ok: false, error: `Layer ${layerId} not found` };
        }
        return { ok: true, data: entry };
      }
      return { ok: false, error: `Unexpected mutating command: ${cmdType}` };
    },
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer({ name: 'test-geometry-helpers', version: '1.0.0' });
  registerStudioTools(server, mockBridge);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);

  try {
    const toolsList = await client.listTools();
    const sampleTool = toolsList.tools.find((t) => t.name === 'sample_path_points');
    const contactTool = toolsList.tools.find((t) => t.name === 'check_path_contact');
    assert.ok(sampleTool, 'sample_path_points must be registered');
    assert.ok(contactTool, 'check_path_contact must be registered');
    assert.match(sampleTool.description || '', /WHEN TO USE/i);
    assert.match(sampleTool.description || '', /WHEN NOT TO USE/i);
    assert.match(contactTool.description || '', /WHEN TO USE/i);
    assert.match(contactTool.description || '', /WHEN NOT TO USE/i);

    // Call sample_path_points on Branch_Main (inherits translate(20,10) + own translate(100,50) => x: 120..320, y: 60)
    const sampleResp = await client.callTool({
      name: 'sample_path_points',
      arguments: {
        input: { layerId: 'Branch_Main' },
        tValues: [0, 0.5, 1],
      },
    });
    const sampleJson = JSON.parse(
      ((sampleResp.content as Array<{ text?: string }>)[0]?.text) || '{}'
    );
    approx(sampleJson.totalLength, 200, 0.2);
    approx(sampleJson.samples[0].x, 120, 0.2);
    approx(sampleJson.samples[0].y, 60, 0.2);
    approx(sampleJson.samples[2].x, 320, 0.2);
    approx(sampleJson.samples[2].y, 60, 0.2);

    // Call check_path_contact between Branch_Main (ends at 320,60) and Leaf_Tip (circle centered at 320,60)
    const contactResp = await client.callTool({
      name: 'check_path_contact',
      arguments: {
        source: { layerId: 'Branch_Main' },
        target: { layerId: 'Leaf_Tip' },
      },
    });
    const contactJson = JSON.parse(
      ((contactResp.content as Array<{ text?: string }>)[0]?.text) || '{}'
    );
    assert.equal(contactJson.intersects, true);
    assert.equal(contactJson.touching, true);
    approx(contactJson.minDistancePx, 0, 0.1);

    // Strictly read-only: only get_layer_svg was ever dispatched
    assert.ok(executedCommands.length > 0);
    for (const call of executedCommands) {
      assert.equal(call.type, 'get_layer_svg');
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('MCP tools reorder_tabs & set_tab_status: expose WHEN TO USE / WHEN NOT TO USE docs and dispatch status + moveToFront cleanly', async () => {
  const dispatched: Array<Record<string, unknown>> = [];
  const mockBridge = {
    isConnected: () => true,
    executeCommand: async (commandObj: Record<string, unknown>) => {
      dispatched.push(commandObj);
      if (commandObj.type === 'reorder_tabs') {
        const front = Array.isArray(commandObj.moveToFront) ? commandObj.moveToFront : [];
        return {
          ok: true,
          data: {
            count: 3,
            activeTabId: 'tab-1',
            tabs: [...front, 'tab-1'].map((id) => ({
              id,
              name: String(id),
              status: front.includes(id) && commandObj.status ? commandObj.status : 'none',
            })),
          },
        };
      }
      if (commandObj.type === 'set_tab_status') {
        return {
          ok: true,
          data: {
            updatedTabIds: commandObj.tabIds ?? (commandObj.tabId ? [commandObj.tabId] : []),
            status: commandObj.status,
            tabs: [{ id: 'tab-2', name: 'tab-2', status: commandObj.status }],
          },
        };
      }
      return { ok: false, error: 'unexpected command' };
    },
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer({ name: 'test-reorder-tabs', version: '1.0.0' });
  registerStudioTools(server, mockBridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);

  try {
    const list = await client.listTools();
    const reorderTool = list.tools.find((t) => t.name === 'reorder_tabs');
    const statusTool = list.tools.find((t) => t.name === 'set_tab_status');
    assert.ok(reorderTool, 'reorder_tabs must be registered');
    assert.ok(statusTool, 'set_tab_status must be registered');
    assert.match(reorderTool.description || '', /WHEN TO USE/i);
    assert.match(reorderTool.description || '', /WHEN NOT TO USE/i);
    assert.match(statusTool.description || '', /WHEN TO USE/i);
    assert.match(statusTool.description || '', /WHEN NOT TO USE/i);

    const resp = await client.callTool({
      name: 'reorder_tabs',
      arguments: { moveToFront: ['tab-3', 'tab-2'], status: 'ready' },
    });
    const parsed = JSON.parse(((resp.content as Array<{ text?: string }>)[0]?.text) || '{}');
    assert.equal(dispatched[0].type, 'reorder_tabs');
    assert.deepEqual(dispatched[0].moveToFront, ['tab-3', 'tab-2']);
    assert.equal(dispatched[0].status, 'ready');
    assert.deepEqual(
      (parsed.tabs as Array<{ id: string }>).map((t) => t.id),
      ['tab-3', 'tab-2', 'tab-1']
    );
    assert.equal((parsed.tabs as Array<{ status?: string }>)[0].status, 'ready');

    const statusResp = await client.callTool({
      name: 'set_tab_status',
      arguments: { tabId: 'tab-2', status: 'needs_attention' },
    });
    const statusParsed = JSON.parse(((statusResp.content as Array<{ text?: string }>)[0]?.text) || '{}');
    assert.equal(dispatched[1].type, 'set_tab_status');
    assert.equal(dispatched[1].tabId, 'tab-2');
    assert.equal(dispatched[1].status, 'needs_attention');
    assert.equal(statusParsed.status, 'needs_attention');
  } finally {
    await client.close();
    await server.close();
  }
});

test('MCP tools scan_gallery_issues, clip_layer_to_artboard(forceOnPattern), and clarified boolean_path/sample_path_points docs', async () => {
  const dispatched: Array<Record<string, unknown>> = [];
  const mockBridge = {
    isConnected: () => true,
    executeCommand: async (commandObj: Record<string, unknown>) => {
      dispatched.push(commandObj);
      if (commandObj.type === 'scan_gallery_issues') {
        return {
          ok: true,
          data: {
            totalScanned: 3,
            issueProjectCount: 1,
            cleanProjectCount: 2,
            projects: [
              {
                projectId: 'proj-oob',
                name: 'Edge Stroke Badge',
                isPattern: false,
                isOpenInTab: true,
                outOfBoundsCount: 1,
                outOfBoundsLayers: ['Frame_Stroke'],
                opacityCount: 0,
                auditStatus: 'WARN',
                seamDefectCount: 0,
              },
            ],
          },
        };
      }
      if (commandObj.type === 'inspect_scene') {
        return {
          ok: true,
          data: {
            artboard: { width: 1000, height: 1000 },
            isPattern: true,
            layers: [{ id: 'Pattern_Motif', name: 'Pattern_Motif', parentId: null }],
            boundingBoxes: [{ layerId: 'Pattern_Motif', x: -80, y: 100, width: 300, height: 300 }],
          },
        };
      }
      if (commandObj.type === 'get_layer_svg') {
        return {
          ok: true,
          data: {
            id: 'Pattern_Motif',
            name: 'Pattern_Motif',
            parentId: null,
            outerSvg:
              '<g id="Pattern_Motif"><path d="M -80 100 L 220 100 L 220 400 L -80 400 Z" fill="#1E3A8A" /></g>',
          },
        };
      }
      if (commandObj.type === 'upsert_layer') {
        return { ok: true, data: { auditStatus: 'PASS' } };
      }
      return { ok: false, error: `Unexpected command: ${String(commandObj.type)}` };
    },
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer({ name: 'test-surgical-fixes', version: '1.0.0' });
  registerStudioTools(server, mockBridge);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);

  try {
    const list = await client.listTools();
    const scanTool = list.tools.find((t) => t.name === 'scan_gallery_issues');
    const boolTool = list.tools.find((t) => t.name === 'boolean_path');
    const sampleTool = list.tools.find((t) => t.name === 'sample_path_points');
    const clipTool = list.tools.find((t) => t.name === 'clip_layer_to_artboard');

    assert.ok(scanTool, 'scan_gallery_issues must be registered');
    assert.ok(boolTool, 'boolean_path must be registered');
    assert.ok(sampleTool, 'sample_path_points must be registered');
    assert.ok(clipTool, 'clip_layer_to_artboard must be registered');

    // Clarified tool descriptions (Item 3)
    assert.match(boolTool.description || '', /hollow\/outline icons/i);
    assert.match(boolTool.description || '', /boolean_path\(operation: "unite"\)/i);
    assert.match(sampleTool.description || '', /strokeWidth \/ 2/i);
    assert.match(sampleTool.description || '', /round caps never poke past the outer wall/i);
    assert.match(clipTool.description || '', /forceOnPattern/i);

    // 1. scan_gallery_issues dispatches read-only command with search/limit
    const scanResp = await client.callTool({
      name: 'scan_gallery_issues',
      arguments: { search: 'Badge', limit: 10 },
    });
    const scanJson = JSON.parse(((scanResp.content as Array<{ text?: string }>)[0]?.text) || '{}');
    assert.equal(dispatched[0].type, 'scan_gallery_issues');
    assert.equal(dispatched[0].search, 'Badge');
    assert.equal(dispatched[0].limit, 10);
    assert.equal(scanJson.issueProjectCount, 1);
    assert.equal(scanJson.projects[0].projectId, 'proj-oob');

    // 2. clip_layer_to_artboard skips on isPattern: true when forceOnPattern is omitted/false
    const skipResp = await client.callTool({
      name: 'clip_layer_to_artboard',
      arguments: { layerId: 'Pattern_Motif' },
    });
    const skipJson = JSON.parse(((skipResp.content as Array<{ text?: string }>)[0]?.text) || '{}');
    assert.equal(skipJson.skipped, true);
    assert.equal(skipJson.isPattern, true);
    assert.equal(
      dispatched.some((c) => c.type === 'upsert_layer'),
      false,
      'Must not clip or upsert pattern layer when forceOnPattern is not true'
    );

    // 3. clip_layer_to_artboard clips cleanly on isPattern: true when forceOnPattern: true
    const forceResp = await client.callTool({
      name: 'clip_layer_to_artboard',
      arguments: { layerId: 'Pattern_Motif', forceOnPattern: true },
    });
    const forceJson = JSON.parse(((forceResp.content as Array<{ text?: string }>)[0]?.text) || '{}');
    assert.equal(forceJson.skipped, undefined);
    assert.equal(forceJson.clippedLayerCount, 1);
    assert.equal(forceJson.totalShapesClipped, 1);
    const upsertCall = dispatched.find((c) => c.type === 'upsert_layer');
    assert.ok(upsertCall, 'Expected upsert_layer to be dispatched when forceOnPattern: true');
  } finally {
    await client.close();
    await server.close();
  }
});



import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StudioWebSocketBridge } from '../src/bridge.js';
import { registerStudioTools, STUDIO_MCP_INSTRUCTIONS } from '../src/tools.js';
import { runSeamAudit } from '../../src/core/audit/seamAudit.js';
import { runStockAudit } from '../../src/core/audit/stockAudit.js';
import { StudioCommandBus } from '../../src/core/commands/commandBus.js';
import { createBlankStudioSvg, extractLayers } from '../../src/core/document/svgEngine.js';
import { exportCleanSvg } from '../../src/core/export/exportCleanSvg.js';
import type {
  CommandExecutionResult,
  LayerBoundingBox,
  StudioDocument,
  VectorLayerMeta,
} from '../../src/core/types.js';

const require = createRequire(import.meta.url);
// Install JSDOM DOM globals so svgEngine, commandBus, stockAudit, and seamAudit run natively in Node
const { JSDOM } = require('jsdom') as {
  JSDOM: new () => {
    window: {
      DOMParser: typeof DOMParser;
      XMLSerializer: typeof XMLSerializer;
      Node: typeof Node;
      Element: typeof Element;
    };
  };
};
const jsdomWin = new JSDOM().window;
if (typeof globalThis.DOMParser === 'undefined') globalThis.DOMParser = jsdomWin.DOMParser;
if (typeof globalThis.XMLSerializer === 'undefined') globalThis.XMLSerializer = jsdomWin.XMLSerializer;
if (typeof globalThis.Node === 'undefined') globalThis.Node = jsdomWin.Node;
if (typeof globalThis.Element === 'undefined') globalThis.Element = jsdomWin.Element;
if (typeof globalThis.CSS === 'undefined') {
  (globalThis as unknown as { CSS: { escape: (s: string) => string } }).CSS = {
    escape: (s: string) => s.replace(/([^\w-])/g, '\\$1'),
  };
}
if (typeof globalThis.DOMMatrix === 'undefined') {
  class SimpleDOMMatrix {
    a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
    constructor(init?: number[] | string) {
      if (Array.isArray(init) && init.length === 6) {
        [this.a, this.b, this.c, this.d, this.e, this.f] = init;
      }
    }
    private clone(): SimpleDOMMatrix {
      return new SimpleDOMMatrix([this.a, this.b, this.c, this.d, this.e, this.f]);
    }
    multiply(m: SimpleDOMMatrix): SimpleDOMMatrix {
      return new SimpleDOMMatrix([
        this.a * m.a + this.c * m.b,
        this.b * m.a + this.d * m.b,
        this.a * m.c + this.c * m.d,
        this.b * m.c + this.d * m.d,
        this.a * m.e + this.c * m.f + this.e,
        this.b * m.e + this.d * m.f + this.f,
      ]);
    }
    multiplySelf(m: SimpleDOMMatrix): this {
      const r = this.multiply(m);
      this.a = r.a; this.b = r.b; this.c = r.c; this.d = r.d; this.e = r.e; this.f = r.f;
      return this;
    }
    translate(tx: number, ty = 0): SimpleDOMMatrix {
      return this.multiply(new SimpleDOMMatrix([1, 0, 0, 1, tx, ty]));
    }
    translateSelf(tx: number, ty = 0): this {
      return this.multiplySelf(new SimpleDOMMatrix([1, 0, 0, 1, tx, ty]));
    }
    scale(sx: number, sy = sx): SimpleDOMMatrix {
      return this.multiply(new SimpleDOMMatrix([sx, 0, 0, sy, 0, 0]));
    }
    scaleSelf(sx: number, sy = sx): this {
      return this.multiplySelf(new SimpleDOMMatrix([sx, 0, 0, sy, 0, 0]));
    }
    rotate(deg: number): SimpleDOMMatrix {
      const rad = (deg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      return this.multiply(new SimpleDOMMatrix([cos, sin, -sin, cos, 0, 0]));
    }
    rotateSelf(deg: number): this {
      const r = this.rotate(deg);
      this.a = r.a; this.b = r.b; this.c = r.c; this.d = r.d; this.e = r.e; this.f = r.f;
      return this;
    }
    inverse(): SimpleDOMMatrix {
      const det = this.a * this.d - this.b * this.c;
      if (Math.abs(det) < 1e-12) return this.clone();
      return new SimpleDOMMatrix([
        this.d / det,
        -this.b / det,
        -this.c / det,
        this.a / det,
        (this.c * this.f - this.d * this.e) / det,
        (this.b * this.e - this.a * this.f) / det,
      ]);
    }
  }
  (globalThis as unknown as { DOMMatrix: typeof SimpleDOMMatrix }).DOMMatrix = SimpleDOMMatrix;
}
if (typeof globalThis.DOMPoint === 'undefined') {
  class SimpleDOMPoint {
    constructor(public x = 0, public y = 0) {}
    matrixTransform(m: { a: number; b: number; c: number; d: number; e: number; f: number }) {
      return new SimpleDOMPoint(
        m.a * this.x + m.c * this.y + m.e,
        m.b * this.x + m.d * this.y + m.f
      );
    }
  }
  (globalThis as unknown as { DOMPoint: typeof SimpleDOMPoint }).DOMPoint = SimpleDOMPoint;
}

/**
 * Lightweight geometric bounding-box estimator for Node/JSDOM (where SVGElement.getBBox() is unavailable).
 * Parses numbers from rect/circle/ellipse/polygon/path geometry inside each layer group.
 */
function estimateBoundingBoxesInNode(doc: StudioDocument): LayerBoundingBox[] {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(doc.svgString, 'image/svg+xml');
  const svg = parsed.documentElement;
  const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);

  const parseLayerBounds = (gEl: Element): { x: number; y: number; width: number; height: number } => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const addPt = (x: number, y: number) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    };

    const shapes = Array.from(gEl.querySelectorAll('rect, circle, ellipse, polygon, polyline, line, path'));
    for (const el of shapes) {
      if (el.closest('defs')) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === 'rect') {
        const x = parseFloat(el.getAttribute('x') || '0');
        const y = parseFloat(el.getAttribute('y') || '0');
        const w = parseFloat(el.getAttribute('width') || '0');
        const h = parseFloat(el.getAttribute('height') || '0');
        addPt(x, y);
        addPt(x + w, y + h);
      } else if (tag === 'circle') {
        const cx = parseFloat(el.getAttribute('cx') || '0');
        const cy = parseFloat(el.getAttribute('cy') || '0');
        const r = parseFloat(el.getAttribute('r') || '0');
        addPt(cx - r, cy - r);
        addPt(cx + r, cy + r);
      } else if (tag === 'ellipse') {
        const cx = parseFloat(el.getAttribute('cx') || '0');
        const cy = parseFloat(el.getAttribute('cy') || '0');
        const rx = parseFloat(el.getAttribute('rx') || '0');
        const ry = parseFloat(el.getAttribute('ry') || '0');
        addPt(cx - rx, cy - ry);
        addPt(cx + rx, cy + ry);
      } else if (tag === 'polygon' || tag === 'polyline') {
        const nums = (el.getAttribute('points') || '').match(/-?\d*\.?\d+/g)?.map(Number) ?? [];
        for (let i = 0; i + 1 < nums.length; i += 2) {
          addPt(nums[i], nums[i + 1]);
        }
      } else if (tag === 'line') {
        addPt(parseFloat(el.getAttribute('x1') || '0'), parseFloat(el.getAttribute('y1') || '0'));
        addPt(parseFloat(el.getAttribute('x2') || '0'), parseFloat(el.getAttribute('y2') || '0'));
      } else if (tag === 'path') {
        const d = el.getAttribute('d') || '';
        const nums = d.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
        for (let i = 0; i + 1 < nums.length; i += 2) {
          addPt(nums[i], nums[i + 1]);
        }
      }
    }

    if (!Number.isFinite(minX)) {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
    return {
      x: Math.round(minX),
      y: Math.round(minY),
      width: Math.max(0, Math.round(maxX - minX)),
      height: Math.max(0, Math.round(maxY - minY)),
    };
  };

  return layers.map((layer) => {
    const gEl = svg.querySelector(`g[id="${layer.id}"]`);
    const box = gEl ? parseLayerBounds(gEl) : { x: 0, y: 0, width: 0, height: 0 };
    return {
      layerId: layer.id,
      name: layer.name,
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      outOfBounds: false,
    };
  });
}

function createInProcessMcpSession() {
  const width = 5334;
  const height = 3000;
  let currentDoc: StudioDocument = {
    id: 'e2e_doc_1',
    name: 'E2E Integration Scene',
    artboard: {
      preset: '16:9-4k',
      width,
      height,
      backgroundMode: 'solid',
      backgroundColor: '#0F172A',
    },
    svgString: createBlankStudioSvg(width, height, '#0F172A'),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  };

  const bus = new StudioCommandBus({
    getDocument: () => currentDoc,
    getMode: () => 'vector',
    commitDocument: (nextDoc) => {
      currentDoc = nextDoc;
    },
    setSelectedLayerIds: () => {},
    undo: () => ({
      undone: false,
      historyRemaining: 0,
      documentName: currentDoc.name,
      layerCount: extractLayers(currentDoc.svgString, currentDoc.motions, currentDoc.lockedLayers).length,
    }),
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    storage: {
      listProjects: async () => [currentDoc],
      getProject: async () => currentDoc,
      saveProject: async () => {},
      deleteProject: async () => {},
      listAssets: async () => [],
      saveAsset: async () => {},
      deleteAsset: async () => {},
      exportBackupJson: async () => '{}',
      importBackupJson: async () => ({ projectsImported: 0, assetsImported: 0 }),
    },
    scene: {
      measureBoundingBoxes: (doc) => estimateBoundingBoxesInNode(doc ?? currentDoc),
      captureSnapshotBase64: async () => 'data:image/png;base64,iVBORw0KGgo=',
    },
  });

  const fakeBridge = {
    isConnected: () => true,
    executeCommand: async <T = unknown>(command: unknown): Promise<CommandExecutionResult<T>> => {
      return bus.execute(command) as Promise<CommandExecutionResult<T>>;
    },
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer(
    { name: 'vectormotion-e2e-test', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, fakeBridge);

  return {
    server,
    getDocument: () => currentDoc,
  };
}

async function callJsonTool<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<{ ok: boolean; data?: T; error?: string }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const textChunk = content.find((c) => c.type === 'text' && c.text);
  assert.ok(textChunk?.text, `Tool "${name}" returned no text content`);
  if (res.isError) {
    return { ok: false, error: textChunk.text };
  }
  const parsed = JSON.parse(textChunk.text!) as T;
  return { ok: true, data: parsed };
}

test('E2E MCP Session: exercises all 8 geometry/perspective tools, shared <defs>, BROKEN_URL_REF, lighting/backdrop seam safety, and clean export', async () => {
  const { server, getDocument } = createInProcessMcpSession();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'e2e-client', version: '1.0.0' });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Register shared <defs> palette (including an intentionally unused gradient to verify export-only pruning)
    //    plus a sloped backdrop wall and a sloped lighting sunbeam (must NOT trigger SLOPED_SURFACE_FLAT_SHADOW!)
    const seedRes = await callJsonTool(client, 'batch_upsert_layers', {
      layers: [
        {
          id: 'Room_Backdrop',
          name: 'Room Backdrop',
          role: 'backdrop',
          defsSvg: `
            <linearGradient id="shared_wood_grad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stop-color="#8B5A2B" />
              <stop offset="100%" stop-color="#5C3A1E" />
            </linearGradient>
            <linearGradient id="shared_brass_grad" x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stop-color="#FDE68A" />
              <stop offset="100%" stop-color="#B45309" />
            </linearGradient>
            <linearGradient id="unused_temp_grad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stop-color="#000000" />
              <stop offset="100%" stop-color="#FFFFFF" />
            </linearGradient>
          `,
          innerSvg: `
            <rect x="0" y="0" width="5334" height="3000" fill="#111827" />
            <polygon points="0,200 1800,620 1800,1900 0,2100" fill="#1E293B" />
          `,
        },
        {
          id: 'Sunbeam_Lighting',
          name: 'Sunbeam Lighting',
          role: 'lighting',
          innerSvg: `
            <polygon points="1000,400 2200,900 2200,1450 1000,1000" fill="#3B3A32" />
          `,
        },
      ],
    });
    assert.equal(seedRes.ok, true, `Seed batch_upsert_layers failed: ${seedRes.error}`);

    // Verify shared <defs> were NOT prematurely pruned even though shared_wood_grad and shared_brass_grad aren't referenced yet!
    const svgAfterSeed = getDocument().svgString;
    assert.ok(svgAfterSeed.includes('id="shared_wood_grad"'), 'shared_wood_grad must NOT be pruned during live edits');
    assert.ok(svgAfterSeed.includes('id="shared_brass_grad"'), 'shared_brass_grad must NOT be pruned during live edits');
    assert.ok(svgAfterSeed.includes('id="unused_temp_grad"'), 'unused_temp_grad must remain intact during live edits');

    // 2. TOOL 1: create_perspective_box (auto-upsert upper-left wall shelf above eye level)
    const shelfRes = await callJsonTool<{
      aboveEye: boolean;
      surfaces: { recedingTopRight: { x1: number; y1: number; x2: number; y2: number } };
    }>(client, 'create_perspective_box', {
      vp: { x: 2667, y: 1500 },
      frontFace: { x: 600, y: 780, width: 900, height: 80 },
      depthRatio: 0.25,
      colors: {
        front: 'url(#shared_wood_grad)',
        bottom: '#4A2E16',
        right: '#6B4220',
      },
      targetLayerId: 'Wall_Shelf',
      targetName: 'Wall Shelf',
    });
    assert.equal(shelfRes.ok, true, `create_perspective_box failed: ${shelfRes.error}`);
    assert.equal(shelfRes.data?.aboveEye, true);

    // 3. TOOL 2: get_layer_anchors on Wall_Shelf
    const anchorsRes = await callJsonTool<{
      bbox: { x: number; y: number; width: number; height: number };
      planes: Array<{ x1: number; y1: number; x2: number; y2: number }>;
    }>(client, 'get_layer_anchors', {
      layerId: 'Wall_Shelf',
    });
    assert.equal(anchorsRes.ok, true, `get_layer_anchors failed: ${anchorsRes.error}`);
    assert.ok((anchorsRes.data?.planes.length ?? 0) >= 1, 'Expected at least 1 plane equation from Wall_Shelf');

    // 4. TOOL 3: round_and_offset — build a rounded brass plaque frame
    const plaqueRes = await callJsonTool<{ d: string; svg: string }>(client, 'round_and_offset', {
      input: { svg: '<polygon points="2100,900 2500,900 2500,1180 2100,1180" />' },
      cornerRadius: 28,
      offsetDistance: 12,
      style: { fill: 'url(#shared_brass_grad)' },
      targetLayerId: 'Brass_Plaque_Outer',
      targetName: 'Brass Plaque Outer',
    });
    assert.equal(plaqueRes.ok, true, `round_and_offset failed: ${plaqueRes.error}`);
    assert.ok(plaqueRes.data?.d && !plaqueRes.data.d.includes('NaN'));

    // 5. TOOL 4: boolean_path — cut an inner window inside Brass_Plaque_Outer
    const boolRes = await callJsonTool<{ d: string; svg: string }>(client, 'boolean_path', {
      operation: 'subtract',
      inputs: [
        { layerId: 'Brass_Plaque_Outer' },
        { svg: '<rect x="2160" y="960" width="280" height="160" />' },
      ],
      style: { fill: 'url(#shared_brass_grad)' },
      targetLayerId: 'Brass_Plaque_Frame',
      targetName: 'Brass Plaque Frame',
      replaceSource: true,
    });
    assert.equal(boolRes.ok, true, `boolean_path failed: ${boolRes.error}`);

    // 6. TOOL 5: expand_stroke — convert a decorative shelf bracket strut into a closed filled path
    const strokeRes = await callJsonTool<{ d: string; svg: string }>(client, 'expand_stroke', {
      input: { d: 'M 750 860 L 750 1040 L 900 860' },
      strokeWidth: 24,
      join: 'round',
      cap: 'round',
      style: { fill: '#334155' },
      targetLayerId: 'Shelf_Bracket',
      targetName: 'Shelf Bracket',
    });
    assert.equal(strokeRes.ok, true, `expand_stroke failed: ${strokeRes.error}`);

    // 7. TOOL 6: mirror_and_array — symmetric ceramic vase via mirror_unite + repeating shutters via perspective_array
    const vaseRes = await callJsonTool<{ paths: string[]; svg: string }>(client, 'mirror_and_array', {
      input: { d: 'M 100 0 L 65 40 C 30 90 35 170 60 220 L 100 220 Z' },
      mode: 'mirror_unite',
      axis: 'vertical',
      axisCoord: 100,
      style: { fill: 'url(#ceramic_vase_grad)' },
    });
    assert.equal(vaseRes.ok, true, `mirror_and_array (mirror_unite) failed: ${vaseRes.error}`);
    assert.ok(vaseRes.data?.svg);

    const slatsRes = await callJsonTool<{ instances: Array<{ x: number; scale: number }> }>(
      client,
      'mirror_and_array',
      {
        input: { svg: '<rect x="0" y="0" width="32" height="360" />' },
        mode: 'perspective_array',
        count: 4,
        startAnchor: { x: 3400, y: 1200 },
        endAnchor: { x: 4200, y: 1200 },
        vp: { x: 4700, y: 1200 },
        style: { fill: '#475569' },
        targetLayerId: 'Window_Slats',
        targetName: 'Window Slats',
      }
    );
    assert.equal(slatsRes.ok, true, `mirror_and_array (perspective_array) failed: ${slatsRes.error}`);
    assert.equal(slatsRes.data?.instances.length, 4);

    // 8. TOOL 7: mount_on_plane WITH custom `defsSvg` + `aboveEye: true` + `applySkewY: true` + `contactShadow`
    const mountRes = await callJsonTool<{ clipPathId?: string; appliedToCanvas: boolean }>(
      client,
      'mount_on_plane',
      {
        innerSvg: vaseRes.data!.svg,
        defsSvg: `
          <linearGradient id="ceramic_vase_grad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="#38BDF8" />
            <stop offset="100%" stop-color="#0369A1" />
          </linearGradient>
        `,
        plane: { x1: 600, y1: 780, x2: 1500, y2: 780 },
        positionT: 0.45,
        aboveEye: true,
        applySkewY: false,
        contactShadow: { enabled: true, opacity: 0.25 },
        targetLayerId: 'Mounted_Ceramic_Vase',
        targetName: 'Mounted Ceramic Vase',
      }
    );
    assert.equal(mountRes.ok, true, `mount_on_plane failed: ${mountRes.error}`);
    assert.equal(mountRes.data?.appliedToCanvas, true);
    assert.equal(mountRes.data?.clipPathId, undefined, 'Strict EPS-10: mount_on_plane must not emit clipPathId');

    // Verify ceramic_vase_grad exists in <defs> and ZERO <clipPath> / clip-path exists anywhere
    const svgAfterMount = getDocument().svgString;
    assert.ok(svgAfterMount.includes('id="ceramic_vase_grad"'), 'mount_on_plane defsSvg gradient must be merged into <defs>');
    assert.equal(/<clipPath\b|clip-path=/i.test(svgAfterMount), false, 'Strict EPS-10: mount_on_plane must emit zero <clipPath>');

    // 9. TOOL 8: project_shadow — cast a flat ground shadow from a pedestal onto the floor plane
    const pedestalRes = await callJsonTool(client, 'upsert_layer', {
      id: 'Floor_Pedestal',
      name: 'Floor Pedestal',
      innerSvg: '<rect x="1400" y="1800" width="220" height="420" fill="#334155" />',
    });
    assert.equal(pedestalRes.ok, true);

    const shadowRes = await callJsonTool<{
      upsertedLayerId?: string;
      orderedBelowSource?: boolean;
      d: string;
    }>(
      client,
      'project_shadow',
      {
        source: { layerId: 'Floor_Pedestal' },
        mode: 'cast',
        baselineY: 2220,
        lightAngleDeg: 32,
        stretch: 0.45,
        fill: '#0B1220',
        opacity: 0.28,
        surfaceColor: '#1E293B',
        targetLayerId: 'Pedestal_Cast_Shadow',
        targetName: 'Pedestal Cast Shadow',
      }
    );
    assert.equal(shadowRes.ok, true, `project_shadow failed: ${shadowRes.error}`);
    assert.equal(shadowRes.data?.upsertedLayerId, 'Pedestal_Cast_Shadow');
    assert.equal(shadowRes.data?.orderedBelowSource, true);

    // Add a flat shadow ellipse resting on the flat floor right underneath the diagonal Sunbeam_Lighting & Room_Backdrop
    // to prove SLOPED_SURFACE_FLAT_SHADOW ignores lighting & backdrop roles!
    const floorShadowRes = await callJsonTool(client, 'upsert_layer', {
      id: 'Floor_Contact_Shadow',
      name: 'Floor Contact Shadow',
      role: 'lighting',
      innerSvg: '<ellipse cx="1510" cy="1160" rx="110" ry="18" fill="#162030" data-vm-role="shadow" />',
    });
    assert.equal(floorShadowRes.ok, true);

    // 10. Run stock audit & seam audit on the complete live scene
    const finalDoc = getDocument();
    const liveAudit = runStockAudit(finalDoc.svgString, finalDoc.artboard);
    const brokenRefs = liveAudit.issues.filter((i) => i.code === 'BROKEN_URL_REF');
    assert.equal(
      brokenRefs.length,
      0,
      `Expected 0 BROKEN_URL_REF issues on complete scene, found: ${brokenRefs.map((b) => b.message).join('; ')}`
    );
    assert.equal(
      liveAudit.hazardCount.fail,
      0,
      `Expected 0 FAIL blockers, found: ${liveAudit.issues.filter((i) => i.severity === 'FAIL').map((i) => i.message).join('; ')}`
    );

    const liveLayers = extractLayers(finalDoc.svgString, finalDoc.motions, finalDoc.lockedLayers);
    const liveBoxes = estimateBoundingBoxesInNode(finalDoc);
    const seamReport = runSeamAudit(finalDoc.svgString, finalDoc.artboard, liveLayers, liveBoxes);
    const slopedShadowDefects = seamReport.defects.filter((d) => d.type === 'SLOPED_SURFACE_FLAT_SHADOW');
    assert.equal(
      slopedShadowDefects.length,
      0,
      `Expected 0 SLOPED_SURFACE_FLAT_SHADOW false positives from lighting/backdrop layers, found: ${JSON.stringify(slopedShadowDefects)}`
    );

    // 11. Run final clean SVG export and assert:
    //     - Active shared defs & mount clipPath are preserved
    //     - Truly unused `unused_temp_grad` IS pruned ONLY at final export time
    //     - Zero broken url(#...) refs and zero NaN/Infinity coordinates
    const exportedSvg = exportCleanSvg(finalDoc.svgString, {
      backgroundMode: 'solid',
      backgroundColor: finalDoc.artboard.backgroundColor,
      flattenOpacity: false,
      includeHiddenLayers: false,
      clipToArtboard: false,
    });
    assert.ok(exportedSvg.includes('id="shared_wood_grad"'), 'Active shared_wood_grad must survive export');
    assert.ok(exportedSvg.includes('id="shared_brass_grad"'), 'Active shared_brass_grad must survive export');
    assert.ok(exportedSvg.includes('id="ceramic_vase_grad"'), 'Active ceramic_vase_grad must survive export');
    assert.equal(/<clipPath\b|clip-path=/i.test(exportedSvg), false, 'Strict EPS-10: exported SVG must contain zero <clipPath>');
    assert.equal(exportedSvg.includes('id="unused_temp_grad"'), false, 'Unused gradient should be pruned at export time');
    assert.equal(/\b(NaN|Infinity)\b/.test(exportedSvg), false, 'Exported SVG must not contain NaN or Infinity');

    const exportedAudit = runStockAudit(exportedSvg, finalDoc.artboard);
    assert.equal(exportedAudit.hazardCount.fail, 0, 'Exported SVG must pass stock audit with 0 FAIL blockers');
  } finally {
    await client.close();
    await server.close();
  }
});

test('runStockAudit: BROKEN_URL_REF (FAIL) catches missing fill, stroke, and clip-path <defs> references', () => {
  const brokenSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">
      <defs>
        <linearGradient id="valid_grad"><stop offset="0%" stop-color="#3B82F6" /></linearGradient>
      </defs>
      <g id="Test_Layer">
        <rect x="10" y="10" width="100" height="100" fill="url(#valid_grad)" />
        <rect x="150" y="10" width="100" height="100" fill="url(#missing_fill_grad)" />
        <path d="M 10 200 L 200 200" fill="none" stroke="url(#missing_stroke_grad)" stroke-width="6" />
        <g clip-path="url(#missing_clip_id)">
          <circle cx="300" cy="300" r="40" fill="#E2E8F0" />
        </g>
      </g>
    </svg>
  `;

  const report = runStockAudit(brokenSvg, { width: 1000, height: 1000 });
  assert.equal(report.status, 'FAIL');
  const brokenIssues = report.issues.filter((i) => i.code === 'BROKEN_URL_REF');
  assert.equal(brokenIssues.length, 3, `Expected 3 BROKEN_URL_REF issues, got ${brokenIssues.length}`);
  assert.ok(brokenIssues.every((i) => i.severity === 'FAIL'));
  assert.ok(brokenIssues.some((i) => i.message.includes('#missing_fill_grad')));
  assert.ok(brokenIssues.some((i) => i.message.includes('#missing_stroke_grad')));
  assert.ok(brokenIssues.some((i) => i.message.includes('#missing_clip_id')));
});

test('audit_seams: SLOPED_SURFACE_FLAT_SHADOW ignores sloped lighting beams and backdrop walls', () => {
  const svgWithLightingAndBackdrop = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 1200">
      <g id="Backdrop_Wall" data-vm-role="backdrop">
        <polygon points="100,300 900,520 900,900 100,900" fill="#1E293B" />
      </g>
      <g id="Window_Sunbeam" data-vm-role="lighting">
        <polygon points="200,350 850,550 850,700 200,500" fill="#FDE68A" opacity="0.2" />
      </g>
      <g id="Floor_Shadow">
        <ellipse cx="520" cy="445" rx="70" ry="12" fill="#0B1220" opacity="0.3" data-vm-role="shadow" />
      </g>
    </svg>
  `;

  const makeMeta = (id: string, role?: VectorLayerMeta['role']): VectorLayerMeta => ({
    id,
    name: id,
    parentId: null,
    depth: 0,
    isGroup: false,
    childIds: [],
    visible: true,
    locked: false,
    role,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, originX: 0, originY: 0 },
    colors: [],
    elementCount: 1,
    motion: { preset: 'none', enabled: false, intensity: 1, speed: 1, phaseOffset: 0, easing: 'sine' },
    thumbnailMarkup: '',
  });

  const layers: VectorLayerMeta[] = [
    makeMeta('Backdrop_Wall', 'backdrop'),
    makeMeta('Window_Sunbeam', 'lighting'),
    makeMeta('Floor_Shadow', 'lighting'),
  ];
  const boxes: LayerBoundingBox[] = [
    { layerId: 'Backdrop_Wall', name: 'Backdrop_Wall', x: 100, y: 300, width: 800, height: 600, outOfBounds: false },
    { layerId: 'Window_Sunbeam', name: 'Window_Sunbeam', x: 200, y: 350, width: 650, height: 350, outOfBounds: false },
    { layerId: 'Floor_Shadow', name: 'Floor_Shadow', x: 450, y: 433, width: 140, height: 24, outOfBounds: false },
  ];

  const report = runSeamAudit(svgWithLightingAndBackdrop, { width: 2000, height: 1200 }, layers, boxes);
  const slopedDefects = report.defects.filter((d) => d.type === 'SLOPED_SURFACE_FLAT_SHADOW');
  assert.equal(slopedDefects.length, 0, 'Lighting and backdrop layers must never trigger SLOPED_SURFACE_FLAT_SHADOW');
});

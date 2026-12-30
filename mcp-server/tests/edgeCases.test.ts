import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StudioWebSocketBridge } from '../src/bridge.js';
import {
  runBooleanPaths,
  runExpandStroke,
  runMirrorAndArray,
  runProjectShadow,
  runRoundAndOffset,
} from '../src/geometryEngine.js';
import {
  computeLayerAnchors,
  computePlaneMount,
  createPerspectiveBox,
  sanitizeClipIdSegment,
} from '../src/perspectiveMath.js';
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
    a = 1;
    b = 0;
    c = 0;
    d = 1;
    e = 0;
    f = 0;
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
      this.a = r.a;
      this.b = r.b;
      this.c = r.c;
      this.d = r.d;
      this.e = r.e;
      this.f = r.f;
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
      this.a = r.a;
      this.b = r.b;
      this.c = r.c;
      this.d = r.d;
      this.e = r.e;
      this.f = r.f;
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

function assertNoNaN(value: string, label: string): void {
  assert.equal(/\b(NaN|Infinity|-Infinity)\b/.test(value), false, `${label} must not contain NaN or Infinity: ${value.slice(0, 120)}`);
}

function assertValidBBox(bbox: { x: number; y: number; width: number; height: number }, label: string): void {
  for (const [k, v] of Object.entries(bbox)) {
    assert.ok(Number.isFinite(v), `${label}.bbox.${k} must be finite, got ${v}`);
  }
  assert.ok(bbox.width >= 0 && bbox.height >= 0, `${label}.bbox dimensions must be non-negative`);
}

function assertUniqueDomIds(svgString: string, label: string): void {
  const doc = new DOMParser().parseFromString(svgString, 'image/svg+xml');
  const seen = new Map<string, number>();
  for (const el of Array.from(doc.documentElement.querySelectorAll('[id]'))) {
    const id = el.getAttribute('id') || '';
    seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  const dupes = Array.from(seen.entries()).filter(([, count]) => count > 1);
  assert.equal(dupes.length, 0, `${label}: duplicate XML IDs detected: ${JSON.stringify(dupes)}`);
}

function estimateBoundingBoxesInNode(doc: StudioDocument): LayerBoundingBox[] {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(doc.svgString, 'image/svg+xml');
  const svg = parsed.documentElement;
  const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);

  const parseTranslate = (el: Element): { dx: number; dy: number } => {
    let dx = 0;
    let dy = 0;
    let curr: Element | null = el;
    while (curr && curr.tagName.toLowerCase() !== 'svg') {
      const tf = curr.getAttribute('transform') || '';
      const regex = /translate\(\s*([-+]?\d*\.?\d+)(?:[\s,]+([-+]?\d*\.?\d+))?\s*\)/gi;
      let m: RegExpExecArray | null;
      while ((m = regex.exec(tf)) !== null) {
        dx += parseFloat(m[1] || '0');
        dy += parseFloat(m[2] || '0');
      }
      curr = curr.parentElement;
    }
    return { dx, dy };
  };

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
      const { dx, dy } = parseTranslate(el);
      const tag = el.tagName.toLowerCase();
      if (tag === 'rect') {
        const x = parseFloat(el.getAttribute('x') || '0') + dx;
        const y = parseFloat(el.getAttribute('y') || '0') + dy;
        const w = parseFloat(el.getAttribute('width') || '0');
        const h = parseFloat(el.getAttribute('height') || '0');
        addPt(x, y);
        addPt(x + w, y + h);
      } else if (tag === 'circle') {
        const cx = parseFloat(el.getAttribute('cx') || '0') + dx;
        const cy = parseFloat(el.getAttribute('cy') || '0') + dy;
        const r = parseFloat(el.getAttribute('r') || '0');
        addPt(cx - r, cy - r);
        addPt(cx + r, cy + r);
      } else if (tag === 'ellipse') {
        const cx = parseFloat(el.getAttribute('cx') || '0') + dx;
        const cy = parseFloat(el.getAttribute('cy') || '0') + dy;
        const rx = parseFloat(el.getAttribute('rx') || '0');
        const ry = parseFloat(el.getAttribute('ry') || '0');
        addPt(cx - rx, cy - ry);
        addPt(cx + rx, cy + ry);
      } else if (tag === 'polygon' || tag === 'polyline') {
        const nums = (el.getAttribute('points') || '').match(/-?\d*\.?\d+/g)?.map(Number) ?? [];
        for (let i = 0; i + 1 < nums.length; i += 2) {
          addPt(nums[i] + dx, nums[i + 1] + dy);
        }
      } else if (tag === 'line') {
        addPt(parseFloat(el.getAttribute('x1') || '0') + dx, parseFloat(el.getAttribute('y1') || '0') + dy);
        addPt(parseFloat(el.getAttribute('x2') || '0') + dx, parseFloat(el.getAttribute('y2') || '0') + dy);
      } else if (tag === 'path') {
        const d = el.getAttribute('d') || '';
        const nums = d.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
        for (let i = 0; i + 1 < nums.length; i += 2) {
          addPt(nums[i] + dx, nums[i + 1] + dy);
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

function createStatefulMcpSession() {
  const makeBlankDoc = (
    id: string,
    name: string,
    width = 5334,
    height = 3000,
    preset: StudioDocument['artboard']['preset'] = '16:9-4k',
    bg = '#0F172A'
  ): StudioDocument => ({
    id,
    name,
    artboard: {
      preset,
      width,
      height,
      backgroundMode: 'solid',
      backgroundColor: bg,
    },
    svgString: createBlankStudioSvg(width, height, bg),
    motions: {},
    lockedLayers: { BG_Backdrop: true },
    updatedAt: Date.now(),
  });

  const tabs: StudioDocument[] = [makeBlankDoc('tab_1', 'Primary Scene')];
  let activeIndex = 0;
  const historyByTab = new Map<string, StudioDocument[]>();
  let tabSeq = 1;

  const getActive = () => tabs[activeIndex];
  const pushHistory = (doc: StudioDocument) => {
    const stack = historyByTab.get(doc.id) ?? [];
    stack.push(structuredClone(doc));
    historyByTab.set(doc.id, stack);
  };

  const bus = new StudioCommandBus({
    getDocument: () => getActive(),
    getMode: () => 'vector',
    commitDocument: (nextDoc) => {
      pushHistory(getActive());
      tabs[activeIndex] = nextDoc;
    },
    setSelectedLayerIds: () => {},
    undo: () => {
      const cur = getActive();
      const stack = historyByTab.get(cur.id) ?? [];
      if (stack.length === 0) {
        return {
          undone: false,
          historyRemaining: 0,
          documentName: cur.name,
          layerCount: extractLayers(cur.svgString, cur.motions, cur.lockedLayers).length,
        };
      }
      const prev = stack.pop()!;
      tabs[activeIndex] = prev;
      return {
        undone: true,
        historyRemaining: stack.length,
        documentName: prev.name,
        layerCount: extractLayers(prev.svgString, prev.motions, prev.lockedLayers).length,
      };
    },
    refreshLibrary: async () => {},
    setAuditReport: () => {},
    tabs: {
      listTabs: () =>
        tabs.map((t, i) => ({
          tabId: t.id,
          name: t.name,
          active: i === activeIndex,
          artboard: { width: t.artboard.width, height: t.artboard.height, preset: t.artboard.preset },
          layerCount: extractLayers(t.svgString, t.motions, t.lockedLayers).length,
        })),
      createTab: (opts) => {
        const presetDims: Record<string, [number, number]> = {
          '16:9-4k': [5334, 3000],
          '3:2-stock': [5000, 3334],
          '4:3-4k': [4800, 3600],
          '1:1-3k': [4000, 4000],
          '9:16-4k': [3000, 5334],
        };
        const preset = opts?.preset ?? '16:9-4k';
        const [dw, dh] = presetDims[preset] ?? [5334, 3000];
        const w = opts?.width ?? dw;
        const h = opts?.height ?? dh;
        const id = `tab_${++tabSeq}`;
        const doc = makeBlankDoc(
          id,
          opts?.name || `Tab ${tabSeq}`,
          w,
          h,
          preset,
          opts?.backgroundColor ?? '#0F172A'
        );
        tabs.push(doc);
        activeIndex = tabs.length - 1;
        return {
          tabId: doc.id,
          name: doc.name,
          active: true,
          artboard: { width: w, height: h, preset },
          layerCount: 1,
        };
      },
      switchTab: (tabId) => {
        const idx = tabs.findIndex((t) => t.id === tabId);
        if (idx < 0) return null;
        activeIndex = idx;
        const t = tabs[idx];
        return {
          tabId: t.id,
          name: t.name,
          active: true,
          artboard: { width: t.artboard.width, height: t.artboard.height, preset: t.artboard.preset },
          layerCount: extractLayers(t.svgString, t.motions, t.lockedLayers).length,
        };
      },
    },
    storage: {
      listProjects: async () => tabs,
      getProject: async (id) => tabs.find((t) => t.id === id) ?? null,
      saveProject: async () => {},
      deleteProject: async () => {},
      listAssets: async () => [],
      saveAsset: async () => {},
      deleteAsset: async () => {},
      exportBackupJson: async () => '{}',
      importBackupJson: async () => ({ projectsImported: 0, assetsImported: 0 }),
    },
    scene: {
      measureBoundingBoxes: (doc) => estimateBoundingBoxesInNode(doc ?? getActive()),
      captureSnapshotBase64: async () => 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    },
  });

  const fakeBridge = {
    isConnected: () => true,
    broadcast: () => {},
    executeCommand: async <T = unknown>(command: unknown): Promise<CommandExecutionResult<T>> =>
      bus.execute(command) as Promise<CommandExecutionResult<T>>,
  } as unknown as StudioWebSocketBridge;

  const server = new McpServer(
    { name: 'vectormotion-edge-tests', version: '1.0.0' },
    { instructions: STUDIO_MCP_INSTRUCTIONS }
  );
  registerStudioTools(server, fakeBridge);

  return { server, getDocument: getActive };
}

async function callTool<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ ok: boolean; data?: T; error?: string; rawContent: Array<{ type: string; text?: string; mimeType?: string }> }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string; mimeType?: string }>;
  const textChunk = content.find((c) => c.type === 'text' && c.text);
  if (res.isError) {
    return { ok: false, error: textChunk?.text || 'Unknown MCP error', rawContent: content };
  }
  assert.ok(textChunk?.text, `Tool "${name}" returned no text payload`);
  return { ok: true, data: JSON.parse(textChunk.text) as T, rawContent: content };
}

// =========================================================================
// SECTION 1: UNIT EDGE-CASE TESTS — boolean_path
// =========================================================================

test('UNIT boolean_path edge cases: disjoint unite/intersect, identical subtract/exclude, 3+ chain, transforms, degenerate errors', () => {
  const left = { svg: '<rect x="0" y="0" width="100" height="100" fill="url(#grad_a)" />' };
  const farRight = { svg: '<rect x="500" y="0" width="100" height="100" fill="#3B82F6" />' };

  // 1a. Disjoint unite produces valid 2-part compound path with evenodd
  const disjointUnite = runBooleanPaths({
    operation: 'unite',
    inputs: [left, farRight],
    style: { fill: 'url(#grad_a)' },
  });
  assert.equal(disjointUnite.isCompound, true);
  assert.equal(disjointUnite.pathCount, 2);
  assert.equal(disjointUnite.bbox.width, 600);
  assert.match(disjointUnite.svg, /fill="url\(#grad_a\)"/);
  assert.match(disjointUnite.svg, /fill-rule="evenodd"/);
  assertNoNaN(disjointUnite.d, 'disjointUnite.d');

  // 1b. Disjoint intersect returns empty cleanly with zero NaN
  const disjointIntersect = runBooleanPaths({
    operation: 'intersect',
    inputs: [left, farRight],
  });
  assert.equal(disjointIntersect.d, '');
  assert.equal(disjointIntersect.svg, '');
  assert.equal(disjointIntersect.pathCount, 0);
  assertValidBBox(disjointIntersect.bbox, 'disjointIntersect');

  // 1c. Identical subtract & exclude produce empty cleanly
  const sameSub = runBooleanPaths({ operation: 'subtract', inputs: [left, left] });
  assert.equal(sameSub.d, '');
  assert.equal(sameSub.pathCount, 0);

  const sameExcl = runBooleanPaths({ operation: 'exclude', inputs: [left, left] });
  assert.equal(sameExcl.d, '');
  assert.equal(sameExcl.pathCount, 0);

  // 1d. 3-input chained subtract (bar with 2 holes punched out)
  const bar = { svg: '<rect x="0" y="0" width="400" height="100" />' };
  const hole1 = { svg: '<circle cx="100" cy="50" r="25" />' };
  const hole2 = { svg: '<circle cx="300" cy="50" r="25" />' };
  const punched = runBooleanPaths({ operation: 'subtract', inputs: [bar, hole1, hole2] });
  assert.equal(punched.isCompound, true);
  assert.equal(punched.pathCount, 3);
  assert.equal(punched.bbox.width, 400);
  assertNoNaN(punched.d, 'punched.d');

  // 1e. Transformed SVG group + <defs> ignored + transformOffset applied
  const transformedA = {
    svg: '<defs><linearGradient id="g"><stop offset="0%" stop-color="#fff"/></linearGradient></defs><g transform="translate(100 50) scale(2 1)"><rect x="0" y="0" width="50" height="80" /></g>',
  };
  const overlapB = {
    svg: '<rect x="150" y="50" width="100" height="80" />',
  };
  const txUnite = runBooleanPaths({ operation: 'unite', inputs: [transformedA, overlapB] });
  assert.ok(Math.abs(txUnite.bbox.x - 100) <= 1, `Expected x=100, got ${txUnite.bbox.x}`);
  assert.ok(Math.abs(txUnite.bbox.width - 150) <= 1, `Expected width=150, got ${txUnite.bbox.width}`);
  assertNoNaN(txUnite.d, 'txUnite.d');

  // 1f. Degenerate zero-length path / <2 inputs throw clear errors
  assert.throws(
    () => runBooleanPaths({ operation: 'unite', inputs: [{ d: 'M 100 100' }, left] }),
    /No vector path geometry/i
  );
  assert.throws(
    () => runBooleanPaths({ operation: 'unite', inputs: [left] }),
    /at least 2/i
  );
});

// =========================================================================
// SECTION 2: UNIT EDGE-CASE TESTS — round_and_offset
// =========================================================================

test('UNIT round_and_offset edge cases: acute 15deg triangle, concave L, extreme negative inset collapse, open polyline, compound hole', () => {
  // 2a. Razor-sharp acute triangle (~14 deg tip) with huge radius=500 -> clamped cleanly, zero NaN
  const razorTriangle = { svg: '<polygon points="0,200 1000,100 0,0" />' };
  const roundedRazor = runRoundAndOffset({ input: razorTriangle, cornerRadius: 500 });
  assert.ok(roundedRazor.d.length > 20);
  assertNoNaN(roundedRazor.d, 'roundedRazor.d');
  assertValidBBox(roundedRazor.bbox, 'roundedRazor');
  assert.ok(roundedRazor.bbox.width <= 1001 && roundedRazor.bbox.height <= 201);

  // 2b. Concave L-shape with both rounding AND positive/negative offsets across all join types
  const concaveL = { d: 'M 0 0 L 200 0 L 200 60 L 60 60 L 60 200 L 0 200 Z' };
  for (const join of ['round', 'miter', 'bevel'] as const) {
    const out = runRoundAndOffset({
      input: concaveL,
      cornerRadius: 12,
      offsetDistance: 10,
      join,
    });
    assertNoNaN(out.d, `concaveL_${join}`);
    assert.ok(out.bbox.width > 215 && out.bbox.height > 215, `Join ${join} should expand concave L`);
  }

  // 2c. Negative inset larger than half-width throws clean collapse error instead of empty/NaN
  const thinRect = { svg: '<rect x="0" y="0" width="40" height="100" />' };
  assert.throws(
    () => runRoundAndOffset({ input: thinRect, offsetDistance: -35 }),
    /collapsed/i
  );

  // 2d. Zero radius + zero offset acts as clean pass-through
  const noop = runRoundAndOffset({ input: thinRect, cornerRadius: 0, offsetDistance: 0 });
  assert.equal(noop.bbox.width, 40);
  assert.equal(noop.bbox.height, 100);

  // 2e. Open L-polyline with cornerRadius > 0 and offsetDistance === 0 remains OPEN (no forced closing Z)
  const openL = { d: 'M 100 100 L 300 100 L 300 300' };
  const roundedOpen = runRoundAndOffset({ input: openL, cornerRadius: 30, offsetDistance: 0 });
  assertNoNaN(roundedOpen.d, 'roundedOpen.d');
  assert.equal(/[Zz]\s*$/.test(roundedOpen.d), false, 'Open polyline rounded with offset=0 must remain open');
  assert.ok(roundedOpen.d.includes('c') || roundedOpen.d.includes('C'));

  // 2f. Compound path (frame with inner hole) rounded cleanly
  const frameWithHole = {
    d: 'M 0 0 L 300 0 L 300 300 L 0 300 Z M 80 80 L 220 80 L 220 220 L 80 220 Z',
  };
  const roundedFrame = runRoundAndOffset({ input: frameWithHole, cornerRadius: 20 });
  assert.equal(roundedFrame.isCompound, true);
  assert.match(roundedFrame.svg, /fill-rule="evenodd"/);
  assertNoNaN(roundedFrame.d, 'roundedFrame.d');
});

// =========================================================================
// SECTION 3: UNIT EDGE-CASE TESTS — project_shadow
// =========================================================================

test('UNIT project_shadow edge cases: extreme angles, reflection, up/down, ascending/descending & reversed sloped baselines, multi-element <g>', () => {
  const pillar = { svg: '<rect x="400" y="100" width="80" height="200" />' };

  // 3a. Extreme light angles -75, 0, +75
  const castLeft = runProjectShadow({ source: pillar, baselineY: 300, lightAngleDeg: -75, stretch: 0.4, surfaceColor: '#E2E8F0' });
  const castZero = runProjectShadow({ source: pillar, baselineY: 300, lightAngleDeg: 0, stretch: 0.4, surfaceColor: '#E2E8F0' });
  const castRight = runProjectShadow({ source: pillar, baselineY: 300, lightAngleDeg: 75, stretch: 0.4, surfaceColor: '#E2E8F0' });
  assertNoNaN(castLeft.d, 'castLeft');
  assertNoNaN(castZero.d, 'castZero');
  assertNoNaN(castRight.d, 'castRight');
  assert.ok(castLeft.bbox.x < 400, 'Negative lightAngle must cast shadow to the left');
  assert.ok(Math.abs(castZero.bbox.x - 400) <= 1 && Math.abs(castZero.bbox.width - 80) <= 1, '0deg lightAngle must have zero shear');
  assert.ok(castRight.bbox.x + castRight.bbox.width > 480, 'Positive lightAngle must cast shadow to the right');

  // 3b. Direction "up" casts above baselineY
  const castUp = runProjectShadow({ source: pillar, baselineY: 300, lightAngleDeg: 20, stretch: 0.5, direction: 'up', surfaceColor: '#E2E8F0' });
  assert.ok(castUp.bbox.y < 300, `direction="up" should project above baselineY=300, got y=${castUp.bbox.y}`);

  // 3c. Reflection mode has zero shear even when lightAngleDeg is passed
  const refl = runProjectShadow({ source: pillar, mode: 'reflection', baselineY: 300, lightAngleDeg: 60, stretch: 0.8, surfaceColor: '#E2E8F0' });
  assert.ok(Math.abs(refl.bbox.x - 400) <= 1);
  assert.ok(Math.abs(refl.bbox.width - 80) <= 1);
  assert.ok(Math.abs(refl.bbox.height - 160) <= 1.5);

  // 3d. Reversed right-to-left sloped baseline MUST produce identical bbox to left-to-right sloped baseline!
  const slopedLR = runProjectShadow({
    source: pillar,
    baseline: { x1: 200, y1: 260, x2: 700, y2: 360 },
    lightAngleDeg: 25,
    stretch: 0.5,
    surfaceColor: '#E2E8F0',
  });
  const slopedRL = runProjectShadow({
    source: pillar,
    baseline: { x1: 700, y1: 360, x2: 200, y2: 260 },
    lightAngleDeg: 25,
    stretch: 0.5,
    surfaceColor: '#E2E8F0',
  });
  assertNoNaN(slopedLR.d, 'slopedLR');
  assertNoNaN(slopedRL.d, 'slopedRL');
  assert.ok(Math.abs(slopedLR.bbox.x - slopedRL.bbox.x) <= 1, `L->R vs R->L x mismatch: ${slopedLR.bbox.x} vs ${slopedRL.bbox.x}`);
  assert.ok(Math.abs(slopedLR.bbox.y - slopedRL.bbox.y) <= 1, `L->R vs R->L y mismatch: ${slopedLR.bbox.y} vs ${slopedRL.bbox.y}`);
  assert.ok(Math.abs(slopedLR.bbox.width - slopedRL.bbox.width) <= 1);
  assert.ok(Math.abs(slopedLR.bbox.height - slopedRL.bbox.height) <= 1);

  // 3e. Zero-length degenerate baseline falls back cleanly without NaN
  const degBaseline = runProjectShadow({
    source: pillar,
    baseline: { x1: 440, y1: 300, x2: 440, y2: 300 },
    stretch: 0.5,
    surfaceColor: '#E2E8F0',
  });
  assertNoNaN(degBaseline.d, 'degBaseline');
  assertValidBBox(degBaseline.bbox, 'degBaseline');

  // 3f. Multi-element <g> source unites into one continuous shadow silhouette
  const lampGroup = {
    svg: '<g><rect x="420" y="200" width="40" height="100" /><circle cx="440" cy="180" r="55" /></g>',
  };
  const lampShadow = runProjectShadow({ source: lampGroup, baselineY: 300, lightAngleDeg: 20, stretch: 0.5, surfaceColor: '#E2E8F0' });
  assertNoNaN(lampShadow.d, 'lampShadow');
  assert.ok(lampShadow.bbox.height > 80);
});

// =========================================================================
// SECTION 4: UNIT EDGE-CASE TESTS — mirror_and_array
// =========================================================================

test('UNIT mirror_and_array edge cases: horizontal/vertical mirror_unite (touching & gap), compound mirror_copy, negative linear_array, perspective_array VP directions & degenerate VP', () => {
  // 4a. Horizontal mirror_unite (top half reflected across bottom seam)
  const topHalf = { d: 'M 100 100 L 220 100 L 200 160 L 120 160 Z' };
  const hMirror = runMirrorAndArray({
    input: topHalf,
    mode: 'mirror_unite',
    axis: 'horizontal',
    axisCoord: 160,
  });
  assert.equal(hMirror.paths.length, 1);
  assert.ok(Math.abs(hMirror.bbox.height - 120) <= 1);
  assertNoNaN(hMirror.svg, 'hMirror');

  // 4b. Disjoint vertical mirror_unite (gap between half and axis -> compound path)
  const disjointHalf = { svg: '<rect x="100" y="100" width="40" height="80" />' };
  const gapMirror = runMirrorAndArray({
    input: disjointHalf,
    mode: 'mirror_unite',
    axis: 'vertical',
    axisCoord: 200,
  });
  assert.match(gapMirror.svg, /fill-rule="evenodd"/);
  assert.ok(Math.abs(gapMirror.bbox.width - 200) <= 1);

  // 4c. Compound path in mirror_copy preserves fill-rule="evenodd" on BOTH copies
  const ringHalf = {
    d: 'M 0 0 L 100 0 L 100 100 L 0 100 Z M 25 25 L 75 25 L 75 75 L 25 75 Z',
  };
  const copyCompound = runMirrorAndArray({
    input: ringHalf,
    mode: 'mirror_copy',
    axis: 'vertical',
    axisCoord: 120,
  });
  assert.equal(copyCompound.paths.length, 2);
  assert.equal((copyCompound.svg.match(/fill-rule="evenodd"/g) || []).length, 2);

  // 4d. Linear array with negative dx/dy & count 10
  const tile = { svg: '<rect x="500" y="500" width="30" height="30" />' };
  const negLin = runMirrorAndArray({
    input: tile,
    mode: 'linear_array',
    count: 10,
    dx: -40,
    dy: -20,
  });
  assert.equal(negLin.instances.length, 10);
  assert.ok(negLin.instances[9].x < negLin.instances[0].x);
  assert.ok(negLin.instances[9].y < negLin.instances[0].y);

  // 4e. Perspective array toward VP on the LEFT (receding leftward)
  const perspLeft = runMirrorAndArray({
    input: { svg: '<rect x="0" y="0" width="40" height="120" />' },
    mode: 'perspective_array',
    count: 5,
    startAnchor: { x: 1600, y: 600 },
    endAnchor: { x: 700, y: 600 },
    vp: { x: 300, y: 600 },
  });
  assert.equal(perspLeft.instances.length, 5);
  for (let i = 1; i < perspLeft.instances.length; i++) {
    assert.ok(perspLeft.instances[i].scale < perspLeft.instances[i - 1].scale, 'Must shrink leftward toward VP');
    assert.ok(perspLeft.instances[i].scale > 0);
    assert.ok(perspLeft.instances[i].x < perspLeft.instances[i - 1].x);
  }
  assertNoNaN(perspLeft.svg, 'perspLeft');

  // 4f. Degenerate VP == endAnchor falls back cleanly without NaN/Infinity
  const degVp = runMirrorAndArray({
    input: tile,
    mode: 'perspective_array',
    count: 4,
    startAnchor: { x: 200, y: 500 },
    endAnchor: { x: 800, y: 500 },
    vp: { x: 800, y: 500 },
  });
  assert.equal(degVp.instances.length, 4);
  assertNoNaN(degVp.svg, 'degVp');
  for (const inst of degVp.instances) {
    assert.ok(Number.isFinite(inst.scale) && inst.scale > 0);
  }
});

// =========================================================================
// SECTION 5: UNIT EDGE-CASE TESTS — expand_stroke
// =========================================================================

test('UNIT expand_stroke edge cases: cubic/quadratic curves, closed loop, caps/joins, thin/thick widths, multi-subpath, invalid errors', () => {
  // 5a. Open cubic Bézier curve
  const cubic = { d: 'M 100 300 C 200 100 400 500 500 300' };
  const expCubic = runExpandStroke({ input: cubic, strokeWidth: 20, cap: 'round', join: 'round', fill: '#38BDF8' });
  assertNoNaN(expCubic.d, 'expCubic');
  assert.ok(expCubic.bbox.width > 400 && expCubic.bbox.height > 100);
  assert.match(expCubic.svg, /fill="#38BDF8"/);

  // 5b. Open quadratic curve + straight line with square cap & bevel join
  const quad = { d: 'M 100 100 Q 250 20 400 100 L 400 260' };
  const expQuad = runExpandStroke({ input: quad, strokeWidth: 16, cap: 'square', join: 'bevel' });
  assertNoNaN(expQuad.d, 'expQuad');
  assertValidBBox(expQuad.bbox, 'expQuad');

  // Straight 200px horizontal line with strokeWidth=20 & cap='square' must extend 10px on each end -> width 220px
  const sqLine = runExpandStroke({ input: { d: 'M 100 100 L 300 100' }, strokeWidth: 20, cap: 'square' });
  assertNoNaN(sqLine.d, 'sqLine');
  assert.ok(Math.abs(sqLine.bbox.width - 220) <= 1.5, `Expected square cap width 220, got ${sqLine.bbox.width}`);
  assert.ok(Math.abs(sqLine.bbox.height - 20) <= 1.5, `Expected square cap height 20, got ${sqLine.bbox.height}`);

  // 5c. Closed loop expands into compound ring (evenodd)
  const closedBox = { d: 'M 100 100 L 300 100 L 300 300 L 100 300 Z' };
  const expClosed = runExpandStroke({ input: closedBox, strokeWidth: 20, join: 'miter' });
  assert.equal(expClosed.isCompound, true);
  assert.match(expClosed.svg, /fill-rule="evenodd"/);
  assert.ok(Math.abs(expClosed.bbox.width - 220) <= 2);

  // 5d. Very thin (0.5px) & very thick (120px) strokes
  const thinExp = runExpandStroke({ input: { d: 'M 0 50 L 200 50' }, strokeWidth: 0.5, cap: 'butt' });
  assertNoNaN(thinExp.d, 'thinExp');
  assert.ok(thinExp.bbox.height >= 0.4 && thinExp.bbox.height <= 1.2);

  const thickExp = runExpandStroke({ input: { d: 'M 100 200 L 500 200' }, strokeWidth: 120, cap: 'butt' });
  assertNoNaN(thickExp.d, 'thickExp');
  assert.ok(Math.abs(thickExp.bbox.height - 120) <= 2);

  // 5e. Multi-subpath M...M... (two crossed lines) united cleanly
  const cross = { d: 'M 100 200 L 300 200 M 200 100 L 200 300' };
  const expCross = runExpandStroke({ input: cross, strokeWidth: 24, cap: 'round' });
  assertNoNaN(expCross.d, 'expCross');
  assert.ok(expCross.bbox.width >= 220 && expCross.bbox.height >= 220);

  // 5f. Invalid strokeWidth <= 0 or degenerate single-point path throws cleanly
  assert.throws(() => runExpandStroke({ input: cubic, strokeWidth: 0 }), /strokeWidth > 0/i);
  assert.throws(() => runExpandStroke({ input: cubic, strokeWidth: -10 }), /strokeWidth > 0/i);
  assert.throws(() => runExpandStroke({ input: { d: 'M 50 50' }, strokeWidth: 10 }), /No vector paths/i);
});

// =========================================================================
// SECTION 6: UNIT EDGE-CASE TESTS — create_perspective_box
// =========================================================================

test('UNIT create_perspective_box edge cases: all 4 quadrants, dead-center VP, boundary edges, depthPx, thickness, equation precision, invalid inputs', () => {
  const vp = { x: 2000, y: 1200 };

  // 6a. Dead-center head-on VP strictly inside frontFace -> ONLY front face visible!
  const deadCenter = createPerspectiveBox({
    vp,
    frontFace: { x: 1600, y: 900, width: 800, height: 600 },
    depthRatio: 0.3,
  });
  assert.ok(deadCenter.visibleFaces.front);
  assert.equal(deadCenter.visibleFaces.top, undefined);
  assert.equal(deadCenter.visibleFaces.bottom, undefined);
  assert.equal(deadCenter.visibleFaces.left, undefined);
  assert.equal(deadCenter.visibleFaces.right, undefined);
  assert.deepEqual(deadCenter.hiddenFaces.sort(), ['back', 'bottom', 'left', 'right', 'top']);

  // 6b. VP strictly aligned on top edge & left edge (boundary culling within 0.5px tolerance)
  const onEdge = createPerspectiveBox({
    vp: { x: 500, y: 400 },
    frontFace: { x: 500, y: 400, width: 300, height: 200 },
    depthRatio: 0.25,
  });
  assert.equal(onEdge.visibleFaces.top, undefined);
  assert.equal(onEdge.visibleFaces.left, undefined);
  assert.equal(onEdge.visibleFaces.bottom, undefined);
  assert.equal(onEdge.visibleFaces.right, undefined);

  // 6c. Upper-right & lower-left quadrants
  const upperRight = createPerspectiveBox({
    vp,
    frontFace: { x: 2600, y: 400, width: 400, height: 100 },
    depthPx: 250,
    thickness: 16,
    colors: { front: 'url(#wood_grad)', bottom: '#334155', left: '#475569', inner: '#0F172A' },
  });
  assert.equal(upperRight.aboveEye, true);
  assert.ok(upperRight.visibleFaces.bottom && upperRight.visibleFaces.left);
  assert.equal(upperRight.visibleFaces.top, undefined);
  assert.equal(upperRight.visibleFaces.right, undefined);
  assert.ok(upperRight.svg.includes('data-vm-face="inner"'));
  assert.ok(upperRight.svg.includes('fill="url(#wood_grad)"'));

  const lowerLeft = createPerspectiveBox({
    vp,
    frontFace: { x: 400, y: 1600, width: 500, height: 300 },
    depthRatio: 0.35,
    thickness: 9999, // Excessive thickness must be safely skipped rather than inverted
  });
  assert.equal(lowerLeft.aboveEye, false);
  assert.ok(lowerLeft.visibleFaces.top && lowerLeft.visibleFaces.right);
  assert.equal(lowerLeft.svg.includes('data-vm-face="inner"'), false);

  // 6d. Verify EVERY receding surface equation matches y = m*x + b at both endpoints within < 0.05px
  for (const box of [upperRight, lowerLeft]) {
    for (const eq of [
      box.surfaces.recedingTopLeft,
      box.surfaces.recedingTopRight,
      box.surfaces.recedingBottomLeft,
      box.surfaces.recedingBottomRight,
    ]) {
      assert.ok(Math.abs(eq.slopeM * eq.x1 + eq.interceptB - eq.y1) < 0.05);
      assert.ok(Math.abs(eq.slopeM * eq.x2 + eq.interceptB - eq.y2) < 0.05);
    }
    assertNoNaN(box.svg, 'perspectiveBox.svg');
  }

  // 6e. Invalid dimensions & NaN inputs throw clean errors
  assert.throws(
    () => createPerspectiveBox({ vp, frontFace: { x: 0, y: 0, width: 0, height: 100 } }),
    /positive/i
  );
  assert.throws(
    () => createPerspectiveBox({ vp: { x: Number.NaN, y: 500 }, frontFace: { x: 0, y: 0, width: 100, height: 100 } }),
    /finite/i
  );
});

// =========================================================================
// SECTION 7: UNIT EDGE-CASE TESTS — get_layer_anchors & mount_on_plane
// =========================================================================

test('UNIT mount_on_plane & anchors edge cases: positionT 0/0.5/1, all 4 anchorPoints, reversed plane, near-vertical clamping, vertical aboveEye clip, special-char IDs', () => {
  const plane = { x1: 1000, y1: 800, x2: 1800, y2: 600 }; // ascending left-to-right (slope -0.25)
  const reversedPlane = { x1: 1800, y1: 600, x2: 1000, y2: 800 };

  // 7a. positionT = 0, 0.5, 1 + reversed endpoints give identical results
  for (const t of [0, 0.5, 1]) {
    const m1 = computePlaneMount({
      layerId: `Item_${t}`,
      objectBBox: { x: 10, y: 20, width: 100, height: 150 },
      plane,
      positionT: t,
    });
    const m2 = computePlaneMount({
      layerId: `Item_${t}`,
      objectBBox: { x: 10, y: 20, width: 100, height: 150 },
      plane: reversedPlane,
      positionT: t,
    });
    assert.deepEqual(m1.placedCoords, m2.placedCoords);
    assert.equal(m1.skewDeg, m2.skewDeg);
  }

  // 7b. All 4 anchorPoint modes align their exact anchor onto the plane
  for (const anchorPoint of ['bottomCenter', 'bottomLeft', 'bottomRight', 'center'] as const) {
    const m = computePlaneMount({
      layerId: `Anchor_${anchorPoint}`,
      objectBBox: { x: 50, y: 50, width: 100, height: 200 },
      plane,
      anchorX: 1400, // y = 700
      anchorPoint,
    });
    assert.equal(m.placedCoords.x, 1400);
    assert.equal(m.placedCoords.y, 700);
    if (anchorPoint === 'bottomLeft') {
      assert.equal(m.mountedBBox.x, 1400);
      assert.equal(m.mountedBBox.y + m.mountedBBox.height, 700);
    } else if (anchorPoint === 'bottomRight') {
      assert.equal(m.mountedBBox.x + m.mountedBBox.width, 1400);
      assert.equal(m.mountedBBox.y + m.mountedBBox.height, 700);
    } else if (anchorPoint === 'center') {
      assert.equal(m.mountedBBox.x + m.mountedBBox.width / 2, 1400);
      assert.equal(m.mountedBBox.y + m.mountedBBox.height / 2, 700);
    }
  }

  // 7c. Near-vertical steep plane (~88deg) clamps skewY to <= 82deg to prevent infinite tan(90deg)
  const steepMount = computePlaneMount({
    layerId: 'Wall_Poster',
    objectBBox: { x: 0, y: 0, width: 100, height: 150 },
    plane: { x1: 500, y1: 100, x2: 510, y2: 400 },
    positionT: 0.5,
    applySkewY: true,
    aboveEye: true,
  });
  assert.ok(steepMount.skewTransformAttr?.includes('skewY(82)'), `Expected clamped skewY(82), got ${steepMount.skewTransformAttr}`);
  assertNoNaN(steepMount.clipBoundarySvg || '', 'steepMount.clipBoundarySvg');
  assert.equal(steepMount.clipPathId, undefined, 'Strict EPS-10: mount_on_plane must not emit clipPathId');
  assert.equal(steepMount.clipPathDefsSvg, undefined, 'Strict EPS-10: mount_on_plane must not emit clipPathDefsSvg');

  // 7d. Strictly vertical plane (dx = 0) with aboveEye: true produces horizontal safe geometric clipBoundarySvg with zero NaN & zero clipPath
  const vertMount = computePlaneMount({
    layerId: 'Vert_Mount',
    objectBBox: { x: 0, y: 0, width: 80, height: 120 },
    plane: { x1: 500, y1: 200, x2: 500, y2: 600 },
    aboveEye: true,
  });
  assertNoNaN(vertMount.clipBoundarySvg || '', 'vertMount.clipBoundarySvg');
  assert.ok(vertMount.clipBoundarySvg && vertMount.clipBoundarySvg.includes('<polygon'), 'Expected geometric clipBoundarySvg polygon');
  assert.equal(vertMount.clipPathId, undefined);

  // 7e. Special characters in layerId sanitize deterministically
  assert.equal(sanitizeClipIdSegment('  Shelf Item #1 (Top)! '), 'Shelf_Item_1_Top');
  assert.equal(sanitizeClipIdSegment('***'), 'layer');

  // 7f. computeLayerAnchors extracts all 9 anchors + multiple data-vm-plane equations
  const anchors = computeLayerAnchors(
    { x: 100, y: 200, width: 400, height: 200 },
    '<polygon data-vm-plane="100,200,500,200" /><polygon data-vm-plane="500,200,620,310" />'
  );
  assert.deepEqual(anchors.anchors.center, { x: 300, y: 300 });
  assert.deepEqual(anchors.anchors.bottomRight, { x: 500, y: 400 });
  assert.equal(anchors.planes.length, 2);
});

// =========================================================================
// SECTION 8: FULL MCP INTEGRATION TESTS (Edge Cases, Safety & Regressions)
// =========================================================================

test('INTEGRATION MCP: empty boolean preserves sources, expand_stroke/project_shadow honor style, mount_on_plane creates zero duplicate IDs', async () => {
  const { server, getDocument } = createStatefulMcpSession();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'integration-edge-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // Seed 2 disjoint layers + 1 transformed prop layer + 1 sloped shelf
    const seed = await callTool(client, 'batch_upsert_layers', {
      layers: [
        { id: 'Box_Left', innerSvg: '<rect x="100" y="100" width="120" height="120" fill="#3B82F6" />' },
        { id: 'Box_Right', innerSvg: '<rect x="900" y="100" width="120" height="120" fill="#EF4444" />' },
        {
          id: 'Transformed_Prop',
          innerSvg: '<rect x="0" y="0" width="90" height="160" fill="#38BDF8" />',
          transform: { x: 300, y: 250, scaleX: 1.2, scaleY: 1.2, rotation: 0 },
        },
        {
          id: 'Sloped_Shelf',
          innerSvg: '<polygon points="1200,700 2000,880 2000,930 1200,750" fill="#64748B" data-vm-plane="1200,700,2000,880" />',
        },
      ],
    });
    assert.equal(seed.ok, true);

    // REGRESSION 1: Disjoint boolean intersect with targetLayerId + replaceSource: true
    // MUST return empty: true, skip upsert, and NOT delete Box_Left or Box_Right!
    const emptyInt = await callTool<{ empty?: boolean; skippedUpsertReason?: string; d: string }>(
      client,
      'boolean_path',
      {
        operation: 'intersect',
        inputs: [{ layerId: 'Box_Left' }, { layerId: 'Box_Right' }],
        targetLayerId: 'Should_Not_Exist',
        replaceSource: true,
      }
    );
    assert.equal(emptyInt.ok, true);
    assert.equal(emptyInt.data?.empty, true);
    assert.equal(emptyInt.data?.d, '');
    assert.ok(emptyInt.data?.skippedUpsertReason);

    const checkLeft = await callTool(client, 'get_layer_svg', { layerId: 'Box_Left' });
    const checkRight = await callTool(client, 'get_layer_svg', { layerId: 'Box_Right' });
    const checkEmptyTarget = await callTool(client, 'get_layer_svg', { layerId: 'Should_Not_Exist' });
    assert.equal(checkLeft.ok, true, 'Box_Left must NOT be deleted when boolean result is empty');
    assert.equal(checkRight.ok, true, 'Box_Right must NOT be deleted when boolean result is empty');
    assert.equal(checkEmptyTarget.ok, false, 'Empty boolean target layer must not be created');

    // REGRESSION 2: expand_stroke & project_shadow honor `style: { fill, opacity }`
    const strokeWithStyle = await callTool<{ svg: string }>(client, 'expand_stroke', {
      input: { d: 'M 200 500 L 500 500' },
      strokeWidth: 20,
      style: { fill: '#D97706', opacity: 0.85 },
      targetLayerId: 'Styled_Bar',
    });
    assert.equal(strokeWithStyle.ok, true);
    assert.match(strokeWithStyle.data!.svg, /fill="#D97706"/);
    assert.equal(/\bopacity=/i.test(strokeWithStyle.data!.svg), false, 'Strict EPS-10: expand_stroke must remain 100% opaque');

    const shadowWithStyle = await callTool<{ svg: string; defsSvg?: string; blendMode?: string; orderedBelowSource?: boolean }>(client, 'project_shadow', {
      source: { layerId: 'Box_Left' },
      baselineY: 220,
      surfaceColor: '#FFFFFF',
      style: { fill: '#1E1B4B', opacity: 0.35 },
      targetLayerId: 'Box_Left_Shadow',
    });
    assert.equal(shadowWithStyle.ok, true);
    assert.equal(shadowWithStyle.data?.blendMode, 'opaque');
    assert.equal(shadowWithStyle.data?.orderedBelowSource, true);
    assert.match(shadowWithStyle.data!.svg, /fill="url\(#shd_Box_Left_Shadow_falloff\)"/);
    assert.equal(/mix-blend-mode/i.test(shadowWithStyle.data!.svg), false, 'Opaque shadow must emit zero mix-blend-mode');
    assert.equal(/stop-opacity/i.test(shadowWithStyle.data!.defsSvg || ''), false, 'Opaque shadow must emit zero stop-opacity');
    assert.match(shadowWithStyle.data!.defsSvg || '', /stop-color="#B0AFC0"/i);
    assert.match(shadowWithStyle.data!.defsSvg || '', /stop-color="#FFFFFF"/i);

    const surfaceShadow = await callTool<{ svg: string; defsSvg?: string; blendMode?: string }>(client, 'project_shadow', {
      source: { layerId: 'Box_Left' },
      baselineY: 220,
      surfaceColor: '#E2E8F0',
      style: { fill: '#1E1B4B', opacity: 0.35 },
    });
    assert.equal(surfaceShadow.ok, true);
    assert.equal(surfaceShadow.data?.blendMode, 'opaque');
    assert.equal(/stop-opacity/i.test(surfaceShadow.data!.defsSvg || ''), false, 'Opaque shadow must emit zero stop-opacity');
    assert.match(surfaceShadow.data!.defsSvg || '', /stop-color="#E2E8F0"/i);
    // Source layer must NEVER be deleted by project_shadow
    assert.equal((await callTool(client, 'get_layer_svg', { layerId: 'Box_Left' })).ok, true);

    // REGRESSION 3: mount_on_plane on an EXISTING transformed layer with aboveEye + contactShadow + defsSvg
    // MUST NOT create nested duplicate XML id="Transformed_Prop"!
    const mountExisting = await callTool<{ clipPathId?: string; appliedToCanvas: boolean }>(
      client,
      'mount_on_plane',
      {
        layerId: 'Transformed_Prop',
        plane: { x1: 1200, y1: 700, x2: 2000, y2: 880 },
        positionT: 0.3,
        aboveEye: true,
        applySkewY: true,
        contactShadow: { enabled: true, opacity: 0.3 },
        defsSvg: '<linearGradient id="mount_extra_grad"><stop offset="0%" stop-color="#fff"/><stop offset="100%" stop-color="#000"/></linearGradient>',
      }
    );
    assert.equal(mountExisting.ok, true, `mount_on_plane failed: ${mountExisting.error}`);
    assert.equal(mountExisting.data?.clipPathId, undefined, 'Strict EPS-10: mount_on_plane must emit zero clipPathId');
    assertUniqueDomIds(getDocument().svgString, 'after mount_on_plane on transformed layer');

    // Mount a SECOND aboveEye object on the SAME sloped shelf -> pure geometric clipping, zero <clipPath>, zero collision!
    const mountSecond = await callTool<{ clipPathId?: string }>(client, 'mount_on_plane', {
      innerSvg: '<rect x="0" y="0" width="70" height="140" fill="url(#mount_extra_grad)" />',
      plane: { x1: 1200, y1: 700, x2: 2000, y2: 880 },
      positionT: 0.72,
      aboveEye: true,
      contactShadow: { enabled: true, opacity: 0.25 },
      targetLayerId: 'Second_Shelf_Prop',
    });
    assert.equal(mountSecond.ok, true);
    assert.equal(mountSecond.data?.clipPathId, undefined);
    assert.equal(/<clipPath\b|clip-path=/i.test(getDocument().svgString), false, 'Strict EPS-10: zero <clipPath> allowed after aboveEye mounts');
    assert.ok(getDocument().svgString.includes('id="Transformed_Prop"'));
    assert.ok(getDocument().svgString.includes('id="Second_Shelf_Prop"'));
    assertUniqueDomIds(getDocument().svgString, 'after 2nd aboveEye mount');

    // Both rotated contact shadows on Sloped_Shelf must produce 0 SLOPED_SURFACE_FLAT_SHADOW defects
    const seamRes = await callTool<{ defects: Array<{ type: string }> }>(client, 'audit_seams', {});
    assert.equal(seamRes.ok, true);
    assert.equal(
      seamRes.data?.defects.filter((d) => d.type === 'SLOPED_SURFACE_FLAT_SHADOW').length,
      0,
      'Slope-rotated contact shadows from mount_on_plane must pass audit_seams'
    );

    // REGRESSION 4: Missing layers & bad inputs return clean isError without crashing server
    for (const [toolName, args] of [
      ['get_layer_svg', { layerId: 'NonExistent_XYZ' }],
      ['get_layer_anchors', { layerId: 'NonExistent_XYZ' }],
      ['delete_layer', { layerId: 'NonExistent_XYZ' }],
      ['audit_seams', { layerId: 'NonExistent_XYZ' }],
      ['boolean_path', { operation: 'unite', inputs: [{ layerId: 'NonExistent_XYZ' }, { layerId: 'Box_Left' }] }],
      ['round_and_offset', { input: { layerId: 'NonExistent_XYZ' }, cornerRadius: 10 }],
      ['project_shadow', { source: { layerId: 'NonExistent_XYZ' } }],
      ['mount_on_plane', { plane: { x1: 0, y1: 0, x2: 100, y2: 0 } }],
    ] as const) {
      const errRes = await callTool(client, toolName, args as Record<string, unknown>);
      assert.equal(errRes.ok, false, `Expected ${toolName} to return isError for invalid input`);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// =========================================================================
// SECTION 9: CORE MCP DOCUMENT, TABS, UNDO, XSS SANITIZATION & AUDIT TESTS
// =========================================================================

test('INTEGRATION MCP: multi-tab isolation, group/ungroup/undo, paint/recolor/align/flip/generator, XSS sanitization, and stock+seam audits', async () => {
  const { server, getDocument } = createStatefulMcpSession();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'core-tools-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 9a. Multi-tab isolation
    const tabsInit = await callTool<{ tabs: Array<{ tabId: string; active: boolean }> }>(client, 'list_document_tabs');
    assert.equal(tabsInit.ok, true);
    assert.equal(tabsInit.data?.tabs.length, 1);

    const newTab = await callTool<{ tab: { tabId: string; artboard: { width: number; height: number } } }>(
      client,
      'create_document_tab',
      { name: 'Tab Two' }
    );
    assert.equal(newTab.ok, true);
    assert.equal(newTab.data?.tab.artboard.width, 5334);
    assert.equal(newTab.data?.tab.artboard.height, 3000);

    await callTool(client, 'upsert_layer', {
      id: 'Tab2_Exclusive',
      innerSvg: '<rect x="100" y="100" width="200" height="200" fill="#10B981" />',
    });

    // Switch back to tab_1 -> Tab2_Exclusive must NOT exist on tab_1
    const sw = await callTool(client, 'switch_document_tab', { tabId: 'tab_1' });
    assert.equal(sw.ok, true);
    assert.equal((await callTool(client, 'get_layer_svg', { layerId: 'Tab2_Exclusive' })).ok, false);

    // 9b. XSS / script sanitization on upsert_layer
    const xssRes = await callTool(client, 'upsert_layer', {
      id: 'Sanitized_Card',
      innerSvg: '<script>alert(1)</script><rect x="200" y="200" width="200" height="120" fill="#3B82F6" onload="evil()" />',
    });
    assert.equal(xssRes.ok, true);
    const svgNow = getDocument().svgString;
    assert.equal(svgNow.includes('<script'), false, '<script> tags must be sanitized out');
    assert.equal(svgNow.includes('onload='), false, 'Event handler attributes must be sanitized out');

    // 9c. Group -> transform -> get_layer_svg(includeChildren) -> ungroup -> undo_last
    await callTool(client, 'upsert_layer', {
      id: 'Card_Badge',
      innerSvg: '<circle cx="300" cy="260" r="30" fill="#F59E0B" />',
    });
    const grp = await callTool(client, 'group_layers', {
      layerIds: ['Sanitized_Card', 'Card_Badge'],
      groupId: 'Hero_Card_Group',
      groupName: 'Hero Card Group',
    });
    assert.equal(grp.ok, true);

    await callTool(client, 'update_layer_transform', {
      layerId: 'Hero_Card_Group',
      transform: { x: 150, y: 80 },
    });

    const nestedRead = await callTool<{ children?: Array<{ id: string; inheritedTransformOffset?: { x: number; y: number } }> }>(
      client,
      'get_layer_svg',
      { layerId: 'Hero_Card_Group', includeChildren: true }
    );
    assert.equal(nestedRead.ok, true);
    assert.equal(nestedRead.data?.children?.length, 2);

    // Recolor, update_layer_paint (linear gradient), duplicate, flip, align, arrange, rename, visibility
    assert.equal(
      (await callTool(client, 'recolor_layer', { layerId: 'Card_Badge', fromColor: '#F59E0B', toColor: '#EC4899' })).ok,
      true
    );
    assert.equal(
      (
        await callTool(client, 'update_layer_paint', {
          layerId: 'Sanitized_Card',
          fill: {
            mode: 'linear',
            angle: 45,
            stops: [
              { offset: 0, color: '#2563EB' },
              { offset: 100, color: '#7C3AED' },
            ],
          },
          stroke: { enabled: true, color: '#E2E8F0', width: 4, linecap: 'round', linejoin: 'round' },
        })
      ).ok,
      true
    );
    assert.equal(
      (
        await callTool(client, 'duplicate_layer', {
          layerId: 'Card_Badge',
          newId: 'Card_Badge_Copy',
          offsetX: 120,
          offsetY: 0,
        })
      ).ok,
      true
    );
    assert.equal((await callTool(client, 'flip_layer', { layerId: 'Card_Badge_Copy', axis: 'horizontal' })).ok, true);
    assert.equal(
      (await callTool(client, 'align_layers', { layerIds: ['Sanitized_Card', 'Card_Badge'], alignment: 'centerX' })).ok,
      true
    );
    assert.equal((await callTool(client, 'set_layer_visibility', { layerId: 'Card_Badge_Copy', visible: false })).ok, true);
    assert.equal((await callTool(client, 'rename_layer', { layerId: 'Card_Badge_Copy', name: 'Renamed Badge' })).ok, true);

    // Ungroup and undo
    const ungrp = await callTool(client, 'ungroup_layer', { groupId: 'Hero_Card_Group' });
    assert.equal(ungrp.ok, true);
    const undone = await callTool<{ undone: boolean }>(client, 'undo_last');
    assert.equal(undone.ok, true);
    assert.equal(undone.data?.undone, true);
    assert.equal((await callTool(client, 'get_layer_svg', { layerId: 'Hero_Card_Group' })).ok, true);

    // 9d. inspect_scene strips motion metadata and returns image + audit + seamAudit
    const inspect = await callTool<{ layers?: Array<Record<string, unknown>>; audit?: unknown; seamAudit?: unknown }>(
      client,
      'inspect_scene',
      { includeImage: true, includeLayerTree: true }
    );
    assert.equal(inspect.ok, true);
    assert.ok(inspect.rawContent.some((c) => c.type === 'image'));
    assert.ok(inspect.data?.audit);
    assert.ok(inspect.data?.seamAudit);
    for (const l of inspect.data?.layers ?? []) {
      assert.equal('motion' in l, false, 'inspect_scene must strip motion metadata in Vector mode');
    }

    // 9e. apply_generator + set_artboard
    assert.equal(
      (await callTool(client, 'apply_generator', { generatorId: 'clean-gradient', seed: 7, angle: 135 })).ok,
      true
    );
    assert.equal(
      (await callTool(client, 'set_artboard', { preset: '3:2-stock', backgroundMode: 'solid' })).ok,
      true
    );
    assert.equal(getDocument().artboard.width, 5000);
    assert.equal(getDocument().artboard.height, 3334);

    // 9f. Stock Audit catches ALL strict FAIL hazards & inline style broken url(#...)
    const hazardSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">
        <defs><filter id="blur1"><feGaussianBlur stdDeviation="4" /></filter></defs>
        <g id="Hazards">
          <image href="data:image/png;base64,AAA" x="0" y="0" width="50" height="50" />
          <text x="10" y="20">Hello</text>
          <rect x="10" y="10" width="100" height="100" filter="url(#blur1)" style="fill:url(#inline_missing_grad)" />
          <path d="" fill="#FFF" />
          <path d="M 10 10 L 100 10 L 100 100" fill="#FF0000" />
        </g>
      </svg>`;
    const hazardAudit = runStockAudit(hazardSvg, { width: 1000, height: 1000 });
    assert.equal(hazardAudit.status, 'FAIL');
    const codes = new Set(hazardAudit.issues.map((i) => i.code));
    for (const expected of [
      'EMBEDDED_RASTER_IMAGE',
      'LIVE_TEXT_ELEMENT',
      'SVG_FILTER_EFFECT',
      'EMPTY_PATH_GEOMETRY',
      'OPEN_FILLED_PATH',
      'BROKEN_URL_REF',
    ]) {
      assert.ok(codes.has(expected as never), `Expected stock audit to detect ${expected}`);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// =========================================================================
// SECTION 10: FULL ARCHITECTURAL E2E STRESS TEST (All Tools + Clean Export)
// =========================================================================

test('E2E STRESS: full multi-room architectural scene with nested groups, shared defs, all 8 toolkit tools, undo, audits & clean export', async () => {
  const { server, getDocument } = createStatefulMcpSession();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'stress-e2e-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Seed backdrop + shared palette defs (including an unused temp gradient) + sloped lighting beam
    const init = await callTool(client, 'batch_upsert_layers', {
      layers: [
        {
          id: 'Studio_Backdrop',
          role: 'backdrop',
          defsSvg: `
            <linearGradient id="oak_grad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stop-color="#A16207" />
              <stop offset="100%" stop-color="#713F12" />
            </linearGradient>
            <linearGradient id="copper_grad" x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stop-color="#FDBA74" />
              <stop offset="100%" stop-color="#C2410C" />
            </linearGradient>
            <linearGradient id="orphan_unused_grad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stop-color="#000000" />
              <stop offset="100%" stop-color="#111111" />
            </linearGradient>
          `,
          innerSvg: '<rect x="0" y="0" width="5334" height="3000" fill="#0F172A" /><polygon points="0,300 2667,1100 2667,2200 0,2700" fill="#1E293B" />',
        },
        {
          id: 'Ambient_Light_Beam',
          role: 'lighting',
          innerSvg: '<polygon points="400,200 2400,900 2400,1500 400,800" fill="#2B343D" />',
        },
        {
          id: 'Wall_Display_Group',
          innerSvg: '',
        },
      ],
    });
    assert.equal(init.ok, true);

    // 2. Create 2 perspective shelves (1 above eye, 1 below eye) nested inside Wall_Display_Group
    const upperShelf = await callTool<{
      aboveEye: boolean;
      surfaces: { frontTopEdge: { x1: number; y1: number; x2: number; y2: number }; recedingTopRight: { x1: number; y1: number; x2: number; y2: number } };
    }>(client, 'create_perspective_box', {
      vp: { x: 2667, y: 1500 },
      frontFace: { x: 500, y: 720, width: 1000, height: 70 },
      depthRatio: 0.25,
      colors: { front: 'url(#oak_grad)', bottom: '#451A03', right: '#78350F' },
      targetLayerId: 'Upper_Shelf',
      parentId: 'Wall_Display_Group',
    });
    assert.equal(upperShelf.ok, true);
    assert.equal(upperShelf.data?.aboveEye, true);

    const lowerDesk = await callTool<{
      aboveEye: boolean;
      surfaces: { frontTopEdge: { x1: number; y1: number; x2: number; y2: number } };
    }>(client, 'create_perspective_box', {
      vp: { x: 2667, y: 1500 },
      frontFace: { x: 3200, y: 1850, width: 1400, height: 110 },
      depthRatio: 0.28,
      colors: { front: 'url(#oak_grad)', top: '#CA8A04', left: '#78350F' },
      targetLayerId: 'Lower_Desk',
    });
    assert.equal(lowerDesk.ok, true);
    assert.equal(lowerDesk.data?.aboveEye, false);

    // 3. Query anchors on Upper_Shelf
    const shelfAnchors = await callTool<{ planes: Array<{ x1: number; y1: number; x2: number; y2: number }> }>(
      client,
      'get_layer_anchors',
      { layerId: 'Upper_Shelf' }
    );
    assert.equal(shelfAnchors.ok, true);
    assert.ok((shelfAnchors.data?.planes.length ?? 0) >= 2);

    // 4. Mirror-unite 2 symmetric ceramic props & mount BOTH onto Upper_Shelf (aboveEye: true)
    const amphora = await callTool<{ svg: string }>(client, 'mirror_and_array', {
      input: { d: 'M 80 0 L 55 30 C 20 80 25 150 50 200 L 80 200 Z' },
      mode: 'mirror_unite',
      axis: 'vertical',
      axisCoord: 80,
      style: { fill: 'url(#copper_grad)' },
    });
    assert.equal(amphora.ok, true);

    const goblet = await callTool<{ svg: string }>(client, 'mirror_and_array', {
      input: { d: 'M 60 0 L 25 0 L 35 70 L 52 95 L 52 150 L 30 165 L 60 165 Z' },
      mode: 'mirror_unite',
      axis: 'vertical',
      axisCoord: 60,
      style: { fill: 'url(#teal_glaze_grad)' },
    });
    assert.equal(goblet.ok, true);

    const shelfTop = upperShelf.data!.surfaces.frontTopEdge;
    const m1 = await callTool<{ clipPathId?: string }>(client, 'mount_on_plane', {
      innerSvg: amphora.data!.svg,
      plane: shelfTop,
      positionT: 0.3,
      aboveEye: true,
      contactShadow: { enabled: true, opacity: 0.25 },
      targetLayerId: 'Shelf_Amphora',
      parentId: 'Wall_Display_Group',
    });
    const m2 = await callTool<{ clipPathId?: string }>(client, 'mount_on_plane', {
      innerSvg: goblet.data!.svg,
      defsSvg: '<linearGradient id="teal_glaze_grad" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="#2DD4BF"/><stop offset="100%" stop-color="#0F766E"/></linearGradient>',
      plane: shelfTop,
      positionT: 0.72,
      aboveEye: true,
      contactShadow: { enabled: true, opacity: 0.25 },
      targetLayerId: 'Shelf_Goblet',
      parentId: 'Wall_Display_Group',
    });
    assert.equal(m1.ok, true);
    assert.equal(m2.ok, true);
    assert.equal(m1.data?.clipPathId, undefined);
    assert.equal(m2.data?.clipPathId, undefined);

    // 5. Rounded plaque + boolean inner cutout (replaceSource: true cleans helper)
    const outerPlaque = await callTool(client, 'round_and_offset', {
      input: { svg: '<rect x="1900" y="600" width="520" height="340" />' },
      cornerRadius: 32,
      offsetDistance: 14,
      style: { fill: 'url(#copper_grad)' },
      targetLayerId: 'Plaque_Helper',
    });
    assert.equal(outerPlaque.ok, true);

    const frameCut = await callTool<{ deletedSourceLayerIds?: string[] }>(client, 'boolean_path', {
      operation: 'subtract',
      inputs: [
        { layerId: 'Plaque_Helper' },
        { svg: '<rect x="1970" y="670" width="380" height="200" />' },
      ],
      style: { fill: 'url(#copper_grad)' },
      targetLayerId: 'Wall_Plaque_Frame',
      replaceSource: true,
    });
    assert.equal(frameCut.ok, true);
    assert.deepEqual(frameCut.data?.deletedSourceLayerIds, ['Plaque_Helper']);

    // 6. Expand stroke shelf brackets + perspective array ceiling ribs
    const bracket = await callTool(client, 'expand_stroke', {
      input: { d: 'M 650 790 L 650 980 L 820 790' },
      strokeWidth: 22,
      cap: 'round',
      join: 'round',
      style: { fill: '#475569' },
      targetLayerId: 'Shelf_Support_Bracket',
      parentId: 'Wall_Display_Group',
    });
    assert.equal(bracket.ok, true);

    const ribs = await callTool<{ instances: unknown[] }>(client, 'mirror_and_array', {
      input: { svg: '<rect x="0" y="0" width="44" height="260" />' },
      mode: 'perspective_array',
      count: 6,
      startAnchor: { x: 3300, y: 760 },
      endAnchor: { x: 4600, y: 760 },
      vp: { x: 5100, y: 760 },
      style: { fill: '#334155' },
      targetLayerId: 'Wall_Ribs',
    });
    assert.equal(ribs.ok, true);
    assert.equal(ribs.data?.instances.length, 6);

    // 7. Cast shadow AND vertical reflection from a desk monitor onto Lower_Desk
    await callTool(client, 'upsert_layer', {
      id: 'Desk_Monitor',
      innerSvg: '<rect x="3700" y="1480" width="360" height="260" rx="14" fill="#1E293B" /><rect x="3850" y="1740" width="60" height="110" fill="#64748B" />',
    });

    const cast = await callTool<{ orderedBelowSource?: boolean }>(client, 'project_shadow', {
      source: { layerId: 'Desk_Monitor' },
      mode: 'cast',
      baselineY: 1850,
      lightAngleDeg: 28,
      stretch: 0.38,
      surfaceColor: '#E2E8F0',
      style: { fill: '#020617', opacity: 0.3 },
      targetLayerId: 'Monitor_Cast_Shadow',
    });
    assert.equal(cast.ok, true);
    assert.equal(cast.data?.orderedBelowSource, true);

    const refl = await callTool(client, 'project_shadow', {
      source: { layerId: 'Desk_Monitor' },
      mode: 'reflection',
      baselineY: 1850,
      stretch: 0.32,
      surfaceColor: '#E2E8F0',
      fill: '#38BDF8',
      opacity: 0.14,
      targetLayerId: 'Monitor_Desk_Reflection',
    });
    assert.equal(refl.ok, true);

    // 8. Verify live <defs> STILL hold orphan_unused_grad (never pruned during live edits)
    const liveSvg = getDocument().svgString;
    assert.ok(liveSvg.includes('id="orphan_unused_grad"'), 'Unused defs must survive live edits');
    assertUniqueDomIds(liveSvg, 'stress E2E live SVG');

    // 9. Run both audits via MCP tools
    const stockRes = await callTool<{ status: string; hazardCount: { fail: number }; issues: Array<{ code: string; severity: string; message: string }> }>(
      client,
      'run_stock_audit'
    );
    assert.equal(stockRes.ok, true);
    assert.equal(
      stockRes.data?.hazardCount.fail,
      0,
      `Expected 0 FAIL stock blockers, got: ${JSON.stringify(stockRes.data?.issues.filter((i) => i.severity === 'FAIL'))}`
    );

    const seamRes = await callTool<{ defects: Array<{ type: string; detail: string }> }>(client, 'audit_seams');
    assert.equal(seamRes.ok, true);
    assert.equal(
      seamRes.data?.defects.filter((d) => d.type === 'SLOPED_SURFACE_FLAT_SHADOW').length,
      0
    );

    // 10. Export clean SVG via MCP tool & verify strict invariants
    const exportRes = await callTool<{ svg: string }>(client, 'export_clean_svg', {
      backgroundMode: 'solid',
      flattenOpacity: false,
      clipToArtboard: false,
    });
    assert.equal(exportRes.ok, true);
    const cleanSvg = exportRes.data!.svg;
    assertNoNaN(cleanSvg, 'exported clean SVG');
    assertUniqueDomIds(cleanSvg, 'exported clean SVG');
    assert.ok(cleanSvg.includes('id="oak_grad"'));
    assert.ok(cleanSvg.includes('id="copper_grad"'));
    assert.ok(cleanSvg.includes('id="teal_glaze_grad"'));
    assert.equal(/<clipPath\b|clip-path=/i.test(cleanSvg), false, 'Strict EPS-10: exported clean SVG must have zero <clipPath>');
    assert.equal(cleanSvg.includes('id="orphan_unused_grad"'), false, 'Orphan gradient must be pruned ONLY at export');

    const exportedAudit = runStockAudit(cleanSvg, getDocument().artboard);
    assert.equal(exportedAudit.hazardCount.fail, 0, 'Exported SVG must have 0 FAIL blockers');
    assert.equal(
      exportedAudit.issues.filter((i) => i.code === 'BROKEN_URL_REF').length,
      0,
      'Exported SVG must have 0 broken url(#...) refs'
    );
  } finally {
    await client.close();
    await server.close();
  }
});

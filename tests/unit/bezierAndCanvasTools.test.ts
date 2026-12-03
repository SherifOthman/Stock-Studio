import assert from 'node:assert/strict';
import test from 'node:test';
import '../helpers/domEnv';
import {
  constrainAnchorDrag45,
  deleteBezierAnchor,
  hasHandleOffset,
  moveBezierAnchor,
  moveBezierHandle,
  parsePolygonPointsToBezier,
  parseSvgPathToBezier,
  serializeBezierToSvgPath,
  toggleBezierAnchorSmooth,
} from '../../src/features/canvas/tools/bezierPath';
import { fitFreehandToBezierPath, simplifyRdp } from '../../src/features/canvas/tools/pencilTool';
import { computeSmartGuidesSnap } from '../../src/features/canvas/tools/smartGuides';
import { formatShortcut, STUDIO_SHORTCUTS } from '../../src/core/utils/shortcuts';

// =========================================================================
// 1. Bezier Path Parser, Serializer & Anchor Editing (Edge Cases Included)
// =========================================================================

test('bezierPath: parses M/L/H/V/C/S/Q/T/A/Z (absolute & relative) and round-trips cleanly', () => {
  const pathStr = 'M 10 20 L 60 20 H 110 V 80 c 10 20 30 20 40 0 s 30 -20 40 0 Q 210 20 240 80 T 300 80 Z';
  const parsed = parseSvgPathToBezier(pathStr);
  assert.ok(parsed);
  assert.equal(parsed.closed, true);
  assert.ok(parsed.anchors.length >= 7);
  assert.equal(parsed.anchors[0].x, 10);
  assert.equal(parsed.anchors[0].y, 20);
  assert.equal(parsed.anchors[2].x, 110);
  assert.equal(parsed.anchors[3].y, 80);

  const serialized = serializeBezierToSvgPath(parsed);
  assert.ok(serialized.startsWith('M 10 20'));
  assert.ok(serialized.endsWith('Z'));
  const reparsed = parseSvgPathToBezier(serialized);
  assert.ok(reparsed);
  assert.equal(reparsed.closed, true);
  assert.equal(reparsed.anchors.length, parsed.anchors.length);
});

test('bezierPath: handles compact SVG 1.1 arc flags without whitespace (e.g., A 50 50 0 01100 50)', () => {
  // Real-world SVGO / Illustrator / Paper.js output frequently omits spaces after arc flags: "0 01100 50" = rot=0, largeArc=0, sweep=1, x=100, y=50
  const compactArc = 'M 0 50 A 50 50 0 01100 50';
  const parsed = parseSvgPathToBezier(compactArc);
  assert.ok(parsed, 'Compact arc must parse cleanly');
  const last = parsed.anchors[parsed.anchors.length - 1];
  assert.ok(
    Math.abs(last.x - 100) < 0.5 && Math.abs(last.y - 50) < 0.5,
    `Expected compact arc endpoint (100, 50), got (${last.x}, ${last.y})`
  );

  // Also test negative endpoint right after flags: "0 10-50 0" (relative arc)
  const relCompactArc = 'M 100 50 a 50 50 0 10-100 0';
  const parsedRel = parseSvgPathToBezier(relCompactArc);
  assert.ok(parsedRel);
  const lastRel = parsedRel.anchors[parsedRel.anchors.length - 1];
  assert.ok(
    Math.abs(lastRel.x - 0) < 0.5 && Math.abs(lastRel.y - 50) < 0.5,
    `Expected relative compact arc endpoint (0, 50), got (${lastRel.x}, ${lastRel.y})`
  );
});

test('bezierPath: handles empty, malformed, single-point, compound subpath, and closed duplicate-endpoint merge', () => {
  assert.equal(parseSvgPathToBezier(''), null);
  assert.equal(parseSvgPathToBezier('   '), null);
  assert.equal(parseSvgPathToBezier('M 10 10'), null);
  assert.equal(parseSvgPathToBezier('M 10 10 Z'), null);
  assert.equal(parseSvgPathToBezier('10 20 30'), null);

  // Compound multi-subpath parses first subpath only without merging disjoint shapes
  const compound = 'M 0 0 L 100 0 L 100 100 Z M 500 500 L 600 500 L 600 600 Z';
  const parsed = parseSvgPathToBezier(compound);
  assert.ok(parsed);
  assert.equal(parsed.anchors.length, 3);
  assert.equal(parsed.anchors.every((a) => a.x <= 100), true);

  // Closed path whose last curve returns to anchor[0] merges its incoming handle into anchor[0]
  const closedLoop = 'M 0 50 C 0 20 30 0 50 0 C 80 0 100 20 100 50 C 100 80 80 100 50 100 C 20 100 0 80 0 50 Z';
  const loop = parseSvgPathToBezier(closedLoop);
  assert.ok(loop);
  assert.equal(loop.anchors.length, 4, 'Duplicate closing vertex must be merged into anchor[0]');
  assert.equal(loop.anchors[0].inX, 0);
  assert.equal(loop.anchors[0].inY, 80);
  assert.equal(loop.anchors[0].smooth, true);
});

test('bezierPath: polygon parsing, anchor movement, smooth vs broken handle drag, toggle smooth, delete, and 45-deg constrain', () => {
  assert.equal(parsePolygonPointsToBezier('10 20', true), null);
  const poly = parsePolygonPointsToBezier('0,0 100,0 100,100 0,100', true);
  assert.ok(poly);
  assert.equal(poly.anchors.length, 4);
  assert.equal(poly.closed, true);

  // Move anchor carries both handles
  const moved = moveBezierAnchor(poly.anchors, 1, 25, -15);
  assert.equal(moved[1].x, 125);
  assert.equal(moved[1].y, -15);
  assert.equal(moved[1].inX, 125);
  assert.equal(moved[1].outY, -15);

  // Toggle sharp corner -> smooth symmetric handles
  const smoothed = toggleBezierAnchorSmooth(poly.anchors, 1, true);
  assert.equal(smoothed[1].smooth, true);
  assert.equal(hasHandleOffset(smoothed[1], 'in'), true);
  assert.equal(hasHandleOffset(smoothed[1], 'out'), true);

  // Smooth handle drag mirrors opposite handle colinearly
  const draggedSmooth = moveBezierHandle(smoothed, 1, 'out', 150, 0, false);
  assert.equal(draggedSmooth[1].smooth, true);
  assert.ok(draggedSmooth[1].inX < draggedSmooth[1].x, 'Opposite handle must mirror across anchor');

  // Alt+Drag (breakSymmetry) moves only dragged handle and clears smooth flag
  const broken = moveBezierHandle(draggedSmooth, 1, 'out', 140, 60, true);
  assert.equal(broken[1].smooth, false);
  assert.equal(broken[1].outX, 140);
  assert.equal(broken[1].outY, 60);
  assert.equal(broken[1].inX, draggedSmooth[1].inX);

  // Toggle curved point back -> sharp corner
  const sharpened = toggleBezierAnchorSmooth(broken, 1, true);
  assert.equal(sharpened[1].smooth, false);
  assert.equal(hasHandleOffset(sharpened[1], 'in'), false);
  assert.equal(hasHandleOffset(sharpened[1], 'out'), false);

  // Delete anchors down to 2 auto-opens closed shape, and refuses to delete below 2
  const d3 = deleteBezierAnchor(poly, 0);
  assert.ok(d3 && d3.anchors.length === 3 && d3.closed === true);
  const d2 = deleteBezierAnchor(d3, 0);
  assert.ok(d2 && d2.anchors.length === 2 && d2.closed === false);
  assert.equal(deleteBezierAnchor(d2, 0), null);

  // 45-degree constraint
  const c45 = constrainAnchorDrag45(100, 100, 200, 110);
  assert.ok(Math.abs(c45.y - 100) < 0.01, 'Near-horizontal drag must snap to 0°');
  const diag = constrainAnchorDrag45(0, 0, 95, 105);
  assert.ok(Math.abs(diag.x - diag.y) < 0.01, 'Near-45° drag must snap to exact diagonal');
});

// =========================================================================
// 2. Pencil Tool (RDP Simplification & Catmull-Rom Curve Fitting)
// =========================================================================

test('pencilTool: simplifyRdp & fitFreehandToBezierPath handle tiny strokes, open curves, and closed loops', () => {
  // Collinear points collapse to endpoints
  const collinear = Array.from({ length: 10 }, (_, i) => ({ x: i * 10, y: 50 }));
  assert.equal(simplifyRdp(collinear, 1).length, 2);

  // Sharp L-corner preserved
  const corner = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }];
  assert.equal(simplifyRdp(corner, 2).length, 3);

  // Tiny accidental click (< 4px length) returns null
  assert.equal(
    fitFreehandToBezierPath([{ x: 10, y: 10 }, { x: 11, y: 11 }], { epsilon: 2, closeThreshold: 20 }),
    null
  );

  // Open freehand curve stays open
  const wave = Array.from({ length: 20 }, (_, i) => ({
    x: i * 25,
    y: 200 + Math.sin(i * 0.6) * 80,
  }));
  const openFit = fitFreehandToBezierPath(wave, { epsilon: 4, closeThreshold: 24 });
  assert.ok(openFit);
  assert.equal(openFit.closed, false);
  assert.ok(openFit.d.includes('C '), 'Open freehand fit should emit smooth cubic curves');
  assert.equal(openFit.anchors[0].smooth, false);

  // Closed freehand circle auto-closes cleanly with Z
  const circle = Array.from({ length: 25 }, (_, i) => {
    const a = (i / 24) * Math.PI * 2;
    return { x: 300 + Math.cos(a) * 120, y: 300 + Math.sin(a) * 120 };
  });
  const closedFit = fitFreehandToBezierPath(circle, { epsilon: 4, closeThreshold: 30 });
  assert.ok(closedFit);
  assert.equal(closedFit.closed, true);
  assert.ok(closedFit.d.endsWith('Z'));
  assert.ok(Math.abs(closedFit.originX - 300) < 15);
  assert.ok(Math.abs(closedFit.originY - 300) < 15);
});

// =========================================================================
// 3. Smart Guides Snapping
// =========================================================================

test('smartGuides: snaps to artboard center/edges and sibling edges within tolerance, deduplicates and caps guides', () => {
  const artboard = { width: 1000, height: 800 };
  const siblings = [
    { id: 'A', x: 200, y: 100, width: 100, height: 200 },
    { id: 'B', x: 200, y: 400, width: 100, height: 100 }, // duplicate x=200/250/300 guides
  ];

  // Moving box near artboard center (500, 400) by 3px -> snaps cleanly
  const snapCenter = computeSmartGuidesSnap(
    { svgCx: 400, svgCy: 300, svgW: 100, svgH: 100 },
    103,
    97,
    artboard,
    siblings,
    8
  );
  assert.equal(snapCenter.dx, 100);
  assert.equal(snapCenter.dy, 100);
  assert.deepEqual(snapCenter.vLines, [500]);
  assert.deepEqual(snapCenter.hLines, [400, 450]);

  // Outside tolerance -> zero snapping and empty guide arrays
  const noSnap = computeSmartGuidesSnap(
    { svgCx: 100, svgCy: 100, svgW: 60, svgH: 60 },
    33,
    47,
    artboard,
    [],
    5
  );
  assert.equal(noSnap.dx, 33);
  assert.equal(noSnap.dy, 47);
  assert.deepEqual(noSnap.vLines, []);
  assert.deepEqual(noSnap.hLines, []);

  // Sibling left-edge alignment deduplicates overlapping sibling reference lines
  const snapSib = computeSmartGuidesSnap(
    { svgCx: 150, svgCy: 200, svgW: 100, svgH: 100 },
    98, // candLeft = 100 + 98 = 198 -> snaps to sibling left=200 (diff +2)
    0,
    artboard,
    siblings,
    6
  );
  assert.equal(snapSib.dx, 100);
  assert.ok(snapSib.vLines.includes(200));
  assert.equal(snapSib.vLines.filter((x) => x === 200).length, 1, 'Duplicate guide lines must be deduplicated');
});

// =========================================================================
// 4. OS-Aware Keyboard Shortcuts
// =========================================================================

test('shortcuts: formats Mac vs Windows/Linux labels accurately', () => {
  const origNavigator = globalThis.navigator;
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'Win32', userAgent: 'Windows NT 10.0' },
    });
    assert.equal(STUDIO_SHORTCUTS.undo(), 'Ctrl+Z');
    assert.equal(STUDIO_SHORTCUTS.redo(), 'Ctrl+Shift+Z');
    assert.equal(STUDIO_SHORTCUTS.delete(), 'Del');
    assert.equal(formatShortcut({ mod: true, alt: true, shift: true, key: 'K' }), 'Ctrl+Alt+Shift+K');

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'MacIntel', userAgent: 'Macintosh' },
    });
    assert.equal(STUDIO_SHORTCUTS.undo(), '⌘Z');
    assert.equal(STUDIO_SHORTCUTS.redo(), '⇧⌘Z');
    assert.equal(STUDIO_SHORTCUTS.delete(), '⌫');
    assert.equal(formatShortcut({ mod: true, alt: true, shift: true, key: 'K' }), '⌥⇧⌘K');
  } finally {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: origNavigator,
    });
  }
});

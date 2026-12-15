import { Delaunay } from 'd3-delaunay';
import * as THREE from 'three';
import { seededRandom } from './mathAndMotion';
import type { ThreeResourceTracker } from './threeHelpers';

export interface VoronoiCell {
  index: number;
  cx: number;
  cy: number;
  /** Ordered 2D polygon vertices in `[x, y]` pairs inside `[0..width, 0..height]`. */
  polygon: Array<[number, number]>;
  area: number;
}

export interface VoronoiDiagramData {
  width: number;
  height: number;
  sites: Array<[number, number]>;
  cells: VoronoiCell[];
  triangles: Array<[[number, number], [number, number], [number, number]]>;
}

function polygonAreaAndCentroid(pts: Array<[number, number]>): { area: number; cx: number; cy: number } {
  if (pts.length < 3) return { area: 0, cx: 0, cy: 0 };
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % pts.length];
    const cross = x0 * y1 - x1 * y0;
    area2 += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  const area = Math.abs(area2) * 0.5;
  if (Math.abs(area2) < 1e-6) {
    let sx = 0;
    let sy = 0;
    for (const [x, y] of pts) {
      sx += x;
      sy += y;
    }
    return { area: 0, cx: sx / pts.length, cy: sy / pts.length };
  }
  return { area, cx: cx / (3 * area2), cy: cy / (3 * area2) };
}

/**
 * Deterministically generates Lloyd-relaxed Voronoi cells and Delaunay triangles using `d3-delaunay`.
 */
export function generateVoronoiCells(opts: {
  count?: number;
  width?: number;
  height?: number;
  seed?: number;
  relaxIterations?: number;
  margin?: number;
} = {}): VoronoiDiagramData {
  const count = Math.max(4, Math.min(800, Math.round(opts.count ?? 48)));
  const width = Math.max(1, opts.width ?? 1920);
  const height = Math.max(1, opts.height ?? 1080);
  const margin = Math.max(0, Math.min(Math.min(width, height) * 0.3, opts.margin ?? 0));
  const relaxIterations = Math.max(0, Math.min(6, Math.round(opts.relaxIterations ?? 2)));
  const rand = seededRandom(opts.seed ?? 4201);

  const sites: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) {
    sites.push([
      margin + rand() * (width - margin * 2),
      margin + rand() * (height - margin * 2),
    ]);
  }

  let delaunay = Delaunay.from(sites);
  let voronoi = delaunay.voronoi([margin, margin, width - margin, height - margin]);

  for (let iter = 0; iter < relaxIterations; iter++) {
    for (let i = 0; i < sites.length; i++) {
      const poly = voronoi.cellPolygon(i);
      if (!poly || poly.length < 4) continue;
      const openPts: Array<[number, number]> = [];
      for (let k = 0; k < poly.length - 1; k++) {
        openPts.push([poly[k][0], poly[k][1]]);
      }
      const { cx, cy } = polygonAreaAndCentroid(openPts);
      sites[i] = [
        Math.max(margin, Math.min(width - margin, cx)),
        Math.max(margin, Math.min(height - margin, cy)),
      ];
    }
    delaunay = Delaunay.from(sites);
    voronoi = delaunay.voronoi([margin, margin, width - margin, height - margin]);
  }

  const cells: VoronoiCell[] = [];
  for (let i = 0; i < sites.length; i++) {
    const poly = voronoi.cellPolygon(i);
    if (!poly || poly.length < 4) continue;
    const polygon: Array<[number, number]> = [];
    for (let k = 0; k < poly.length - 1; k++) {
      polygon.push([poly[k][0], poly[k][1]]);
    }
    const { area, cx, cy } = polygonAreaAndCentroid(polygon);
    if (area > 1e-3) {
      cells.push({ index: i, cx, cy, polygon, area });
    }
  }

  const triangles: VoronoiDiagramData['triangles'] = [];
  const tArr = delaunay.triangles;
  for (let i = 0; i < tArr.length; i += 3) {
    triangles.push([sites[tArr[i]], sites[tArr[i + 1]], sites[tArr[i + 2]]]);
  }

  return { width, height, sites, cells, triangles };
}

/**
 * Renders crisp 2D Voronoi mosaic, cracked ceramic, or stained-glass cells onto a Canvas2D context.
 */
export function drawVoronoi2D(
  ctx: CanvasRenderingContext2D,
  diagram: VoronoiDiagramData,
  opts: {
    inset?: number;
    fillFn?: (cell: VoronoiCell) => string | CanvasGradient | null;
    strokeStyle?: string;
    lineWidth?: number;
  } = {}
): void {
  const inset = Math.max(0, Math.min(0.45, opts.inset ?? 0.04));
  const strokeStyle = opts.strokeStyle ?? 'rgba(255,255,255,0.22)';
  const lineWidth = opts.lineWidth ?? 1.5;

  ctx.save();
  ctx.lineJoin = 'round';
  for (const cell of diagram.cells) {
    if (cell.polygon.length < 3) continue;
    ctx.beginPath();
    for (let i = 0; i < cell.polygon.length; i++) {
      const [px, py] = cell.polygon[i];
      const ix = cell.cx + (px - cell.cx) * (1 - inset);
      const iy = cell.cy + (py - cell.cy) * (1 - inset);
      if (i === 0) ctx.moveTo(ix, iy);
      else ctx.lineTo(ix, iy);
    }
    ctx.closePath();
    const fill = opts.fillFn ? opts.fillFn(cell) : null;
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (lineWidth > 0 && strokeStyle) {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  }
  ctx.restore();
}

/**
 * Extrudes Voronoi cells into beveled 3D shard/tile meshes grouped at world origin.
 */
export function createVoronoiExtrudedGroup(
  diagram: VoronoiDiagramData,
  opts: {
    worldWidth?: number;
    depth?: number;
    bevelThickness?: number;
    bevelSize?: number;
    inset?: number;
    depthFn?: (cell: VoronoiCell) => number;
    materialFactory?: (cell: VoronoiCell) => THREE.Material;
  } = {},
  tracker?: ThreeResourceTracker
): THREE.Group {
  const worldWidth = opts.worldWidth ?? 8;
  const scale = worldWidth / Math.max(1, diagram.width);
  const worldHeight = diagram.height * scale;
  const inset = Math.max(0.01, Math.min(0.4, opts.inset ?? 0.05));
  const baseDepth = opts.depth ?? 0.25;
  const bevelThickness = opts.bevelThickness ?? 0.03;
  const bevelSize = opts.bevelSize ?? 0.025;

  const defaultMat =
    opts.materialFactory
      ? null
      : new THREE.MeshStandardMaterial({ color: 0xdbeafe, roughness: 0.32, metalness: 0.25 });
  if (defaultMat && tracker) tracker.track(defaultMat);

  const group = new THREE.Group();
  for (const cell of diagram.cells) {
    if (cell.polygon.length < 3) continue;
    const pts: THREE.Vector2[] = [];
    let maxExtent = 0;
    for (let i = 0; i < cell.polygon.length; i++) {
      const [px, py] = cell.polygon[i];
      const localX = (px - cell.cx) * (1 - inset) * scale;
      const localY = -(py - cell.cy) * (1 - inset) * scale;
      if (
        pts.length > 0 &&
        Math.hypot(localX - pts[pts.length - 1].x, localY - pts[pts.length - 1].y) < 1e-6
      ) {
        continue;
      }
      maxExtent = Math.max(maxExtent, Math.hypot(localX, localY));
      pts.push(new THREE.Vector2(localX, localY));
    }
    if (
      pts.length > 2 &&
      Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 1e-6
    ) {
      pts.pop();
    }
    if (pts.length < 3 || Math.abs(THREE.ShapeUtils.area(pts)) < 1e-8) continue;

    // Three.js ExtrudeGeometry expects counter-clockwise outer contours for outward-facing +Z normals
    if (THREE.ShapeUtils.isClockWise(pts)) {
      pts.reverse();
    }
    const shape = new THREE.Shape(pts);

    let minEdgeLen = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      minEdgeLen = Math.min(minEdgeLen, Math.hypot(b.x - a.x, b.y - a.y));
    }

    const cellDepth = Math.max(0.02, opts.depthFn ? opts.depthFn(cell) : baseDepth);
    const safeBevelSize = Math.min(
      bevelSize,
      Math.max(0.001, Math.min(maxExtent * 0.18, minEdgeLen * 0.25))
    );
    const safeBevelThickness = Math.min(bevelThickness, cellDepth * 0.35);
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: cellDepth,
      bevelEnabled: safeBevelThickness > 0.001 && safeBevelSize > 0.001,
      bevelThickness: safeBevelThickness,
      bevelSize: safeBevelSize,
      bevelSegments: 2,
      curveSegments: 1,
    });
    geo.translate(0, 0, -cellDepth * 0.5);
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    if (tracker) tracker.track(geo);

    const mat = opts.materialFactory ? opts.materialFactory(cell) : defaultMat!;
    if (opts.materialFactory && tracker) tracker.track(mat);

    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(
      cell.cx * scale - worldWidth * 0.5,
      worldHeight * 0.5 - cell.cy * scale,
      0
    );
    mesh.userData.voronoiCell = cell;
    group.add(mesh);
  }
  return tracker ? tracker.track(group) : group;
}

export const voronoi = {
  Delaunay,
  generate: generateVoronoiCells,
  draw2D: drawVoronoi2D,
  createExtrudedGroup: createVoronoiExtrudedGroup,
};

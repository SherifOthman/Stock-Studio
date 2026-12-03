import { LayerTransform, VectorLayerMeta } from '../types';

/**
 * Converts a LayerTransform into the exact 2D affine DOMMatrix matching formatSvgTransform:
 * T(x + originX, y + originY) * R(rotation) * S(scaleX, scaleY) * T(-originX, -originY)
 */
export function layerTransformToMatrix(t: LayerTransform): DOMMatrix {
  return new DOMMatrix()
    .translate(t.x + t.originX, t.y + t.originY)
    .rotate(t.rotation)
    .scale(t.scaleX, t.scaleY)
    .translate(-t.originX, -t.originY);
}

/**
 * Decomposes a 2D affine DOMMatrix back into a LayerTransform anchored at (originX, originY).
 * Preserves reflection sign cleanly when preferredSignX is supplied.
 */
export function decomposeMatrixToLayerTransform(
  m: DOMMatrix,
  originX: number,
  originY: number,
  preferredSignX = 1
): LayerTransform {
  const { a, b, c, d, e, f } = m;
  const det = a * d - b * c;
  const magX = Math.hypot(a, b);
  const magY = Math.hypot(c, d);

  let scaleX = magX > 1e-6 ? magX : 1;
  let scaleY = magY > 1e-6 ? magY : 1;
  let rotationRad = Math.atan2(b, a);

  if (det < 0) {
    if (preferredSignX < 0) {
      scaleX = -scaleX;
      rotationRad = Math.atan2(-b, -a);
    } else {
      scaleY = -scaleY;
    }
  } else if (preferredSignX < 0) {
    // Both axes flipped: keep scaleX negative & scaleY negative instead of +180deg spin if preferred
    scaleX = -scaleX;
    scaleY = -scaleY;
    rotationRad = Math.atan2(-b, -a);
  }

  let rotationDeg = (rotationRad * 180) / Math.PI;
  if (Math.abs(rotationDeg) < 0.005) rotationDeg = 0;

  // Exact origin mapping: M * (originX, originY) = (x + originX, y + originY)
  const mappedOriginX = a * originX + c * originY + e;
  const mappedOriginY = b * originX + d * originY + f;
  const x = mappedOriginX - originX;
  const y = mappedOriginY - originY;

  return {
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
    scaleX: Math.round(scaleX * 10000) / 10000,
    scaleY: Math.round(scaleY * 10000) / 10000,
    rotation: Math.round(rotationDeg * 100) / 100,
    originX: Math.round(originX * 100) / 100,
    originY: Math.round(originY * 100) / 100,
  };
}

/**
 * Computes the cumulative world-space DOMMatrix of all ancestor groups ABOVE `layerId`.
 * Returns identity DOMMatrix for root-level layers.
 */
export function getAncestorWorldMatrix(
  layerId: string,
  layers: Array<Pick<VectorLayerMeta, 'id' | 'parentId' | 'transform'>>
): DOMMatrix {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const chain: Array<Pick<VectorLayerMeta, 'id' | 'parentId' | 'transform'>> = [];
  const visited = new Set<string>([layerId]);
  let curr = byId.get(layerId)?.parentId ?? null;
  while (curr && !visited.has(curr)) {
    visited.add(curr);
    const ancestor = byId.get(curr);
    if (!ancestor) break;
    chain.unshift(ancestor);
    curr = ancestor.parentId;
  }

  let mat = new DOMMatrix();
  for (const anc of chain) {
    mat = mat.multiply(layerTransformToMatrix(anc.transform));
  }
  return mat;
}

/**
 * Computes the cumulative world-space DOMMatrix INCLUDING `layerId` itself.
 */
export function getLayerWorldMatrix(
  layerId: string,
  layers: Array<Pick<VectorLayerMeta, 'id' | 'parentId' | 'transform'>>
): DOMMatrix {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const self = byId.get(layerId);
  const parentMat = getAncestorWorldMatrix(layerId, layers);
  if (!self) return parentMat;
  return parentMat.multiply(layerTransformToMatrix(self.transform));
}

/**
 * Converts a world-space translation delta (worldDx, worldDy) into the exact local translation delta
 * inside a parent group whose world matrix is `parentWorldMatrix`.
 */
export function worldDeltaToLocalDelta(
  worldDx: number,
  worldDy: number,
  parentWorldMatrix: DOMMatrix
): { dx: number; dy: number } {
  const det =
    parentWorldMatrix.a * parentWorldMatrix.d - parentWorldMatrix.b * parentWorldMatrix.c;
  if (Math.abs(det) < 1e-8) {
    return { dx: worldDx, dy: worldDy };
  }
  const inv = parentWorldMatrix.inverse();
  return {
    dx: inv.a * worldDx + inv.c * worldDy,
    dy: inv.b * worldDx + inv.d * worldDy,
  };
}

/**
 * Maps a point in artboard/world space into the local coordinate space of a target matrix.
 */
export function worldPointToLocalPoint(
  worldX: number,
  worldY: number,
  worldMatrix: DOMMatrix
): { x: number; y: number } {
  const det = worldMatrix.a * worldMatrix.d - worldMatrix.b * worldMatrix.c;
  if (Math.abs(det) < 1e-8) {
    return { x: worldX, y: worldY };
  }
  const pt = new DOMPoint(worldX, worldY).matrixTransform(worldMatrix.inverse());
  return {
    x: Math.round(pt.x * 10) / 10,
    y: Math.round(pt.y * 10) / 10,
  };
}

/**
 * Parses an SVG `transform="..."` attribute string into a DOMMatrix cleanly via SVG matrix semantics.
 */
export function parseSvgTransformAttrToMatrix(transformAttr: string | null): DOMMatrix {
  if (!transformAttr || !transformAttr.trim()) return new DOMMatrix();
  try {
    return new DOMMatrix(transformAttr.trim());
  } catch {
    // Fallback parser for space-separated SVG transform functions like translate(x y) scale(s)
    const mat = new DOMMatrix();
    const regex = /([a-zA-Z]+)\s*\(([^)]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(transformAttr)) !== null) {
      const fn = m[1].toLowerCase();
      const nums = m[2]
        .trim()
        .split(/[\s,]+/)
        .map(Number)
        .filter((n) => Number.isFinite(n));
      if (fn === 'translate' && nums.length >= 1) {
        mat.translateSelf(nums[0], nums[1] ?? 0);
      } else if (fn === 'scale' && nums.length >= 1) {
        mat.scaleSelf(nums[0], nums[1] ?? nums[0]);
      } else if (fn === 'rotate' && nums.length >= 1) {
        if (nums.length >= 3) {
          mat.translateSelf(nums[1], nums[2]);
          mat.rotateSelf(nums[0]);
          mat.translateSelf(-nums[1], -nums[2]);
        } else {
          mat.rotateSelf(nums[0]);
        }
      } else if (fn === 'skewx' && nums.length >= 1) {
        mat.skewXSelf(nums[0]);
      } else if (fn === 'skewy' && nums.length >= 1) {
        mat.skewYSelf(nums[0]);
      } else if (fn === 'matrix' && nums.length === 6) {
        mat.multiplySelf(new DOMMatrix(nums));
      }
    }
    return mat;
  }
}

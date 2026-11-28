export interface SnapBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SmartGuideResult {
  dx: number;
  dy: number;
  vLines: number[];
  hLines: number[];
}

/**
 * Computes Adobe Illustrator-style Smart Guides snapping against:
 * 1. Artboard center X/Y and artboard outer edges
 * 2. All visible sibling layer left / center / right and top / center / bottom edges
 */
export function computeSmartGuidesSnap(
  movingBox: { svgCx: number; svgCy: number; svgW: number; svgH: number },
  rawDx: number,
  rawDy: number,
  artboard: { width: number; height: number },
  siblingBoxes: SnapBox[],
  tolerance: number
): SmartGuideResult {
  const halfW = movingBox.svgW / 2;
  const halfH = movingBox.svgH / 2;

  const candLeft = movingBox.svgCx - halfW + rawDx;
  const candCx = movingBox.svgCx + rawDx;
  const candRight = movingBox.svgCx + halfW + rawDx;

  const candTop = movingBox.svgCy - halfH + rawDy;
  const candCy = movingBox.svgCy + rawDy;
  const candBottom = movingBox.svgCy + halfH + rawDy;

  // Candidate reference X lines (artboard center + edges + all sibling edges/centers)
  const refX: number[] = [0, artboard.width / 2, artboard.width];
  const refY: number[] = [0, artboard.height / 2, artboard.height];

  for (const b of siblingBoxes) {
    refX.push(b.x, b.x + b.width / 2, b.x + b.width);
    refY.push(b.y, b.y + b.height / 2, b.y + b.height);
  }

  let bestShiftX = 0;
  let bestDistX = tolerance + 1;
  const movingXAnchors = [candLeft, candCx, candRight];

  for (const targetX of refX) {
    for (const anchorX of movingXAnchors) {
      const diff = targetX - anchorX;
      const absDiff = Math.abs(diff);
      if (absDiff <= tolerance && absDiff < bestDistX) {
        bestDistX = absDiff;
        bestShiftX = diff;
      }
    }
  }

  let bestShiftY = 0;
  let bestDistY = tolerance + 1;
  const movingYAnchors = [candTop, candCy, candBottom];

  for (const targetY of refY) {
    for (const anchorY of movingYAnchors) {
      const diff = targetY - anchorY;
      const absDiff = Math.abs(diff);
      if (absDiff <= tolerance && absDiff < bestDistY) {
        bestDistY = absDiff;
        bestShiftY = diff;
      }
    }
  }

  const finalDx = rawDx + (bestDistX <= tolerance ? bestShiftX : 0);
  const finalDy = rawDy + (bestDistY <= tolerance ? bestShiftY : 0);

  // Collect all aligned guide lines at the snapped position (deduplicated within 0.5px)
  const vLines: number[] = [];
  if (bestDistX <= tolerance) {
    const snappedX = [
      movingBox.svgCx - halfW + finalDx,
      movingBox.svgCx + finalDx,
      movingBox.svgCx + halfW + finalDx,
    ];
    for (const targetX of refX) {
      if (
        snappedX.some((ax) => Math.abs(ax - targetX) < 0.75) &&
        !vLines.some((v) => Math.abs(v - targetX) < 0.75)
      ) {
        vLines.push(targetX);
      }
    }
  }

  const hLines: number[] = [];
  if (bestDistY <= tolerance) {
    const snappedY = [
      movingBox.svgCy - halfH + finalDy,
      movingBox.svgCy + finalDy,
      movingBox.svgCy + halfH + finalDy,
    ];
    for (const targetY of refY) {
      if (
        snappedY.some((ay) => Math.abs(ay - targetY) < 0.75) &&
        !hLines.some((h) => Math.abs(h - targetY) < 0.75)
      ) {
        hLines.push(targetY);
      }
    }
  }

  return {
    dx: finalDx,
    dy: finalDy,
    vLines: vLines.slice(0, 3),
    hLines: hLines.slice(0, 3),
  };
}

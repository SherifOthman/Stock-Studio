import { LayerBoundingBox, SeamAuditReport, SeamDefect, VectorLayerMeta } from '../types';
import {
  computeWcagContrastRatio,
  extractDominantLayerFill,
  RgbColor,
} from './stockAudit';

interface MeasurableNode {
  meta: VectorLayerMeta;
  box: LayerBoundingBox;
  right: number;
  bottom: number;
  area: number;
  cx: number;
  cy: number;
  zIndex: number;
  isBackdrop: boolean;
  isLighting: boolean;
  dominantFill: { rgb: RgbColor; hex: string } | null;
}

function isBackdropLayer(meta: VectorLayerMeta, area: number, artboardArea: number): boolean {
  if (meta.role === 'backdrop') return true;
  return (
    /^(?:(?:Layer|Asset)(?:_\d+)?_+)?(?:\d+_)?(?:BG|Background)(?:_|\s|$)/i.test(meta.id) ||
    /^(?:BG|Background)(?:_|\s|$)/i.test(meta.name.trim()) ||
    area >= artboardArea * 0.88
  );
}

function isLightingLayer(meta: VectorLayerMeta): boolean {
  if (meta.role === 'lighting') return true;
  return (
    /^(?:(?:Layer|Asset)(?:_\d+)?_+)?(?:\d+_)?(?:Light|Glow|Shadow|Atmosphere)(?:_|\s|$)/i.test(
      meta.id
    ) ||
    /^(?:Light|Glow|Shadow|Atmosphere)(?:_|\s|$)/i.test(meta.name.trim())
  );
}

function edgeGapBetweenBoxes(a: MeasurableNode, b: MeasurableNode): { dx: number; dy: number; dist: number } {
  const dx = Math.max(0, a.box.x - b.right, b.box.x - a.right);
  const dy = Math.max(0, a.box.y - b.bottom, b.box.y - a.bottom);
  return { dx, dy, dist: Math.hypot(dx, dy) };
}

function fmtCoords(x: number, y: number): string {
  return `(${Math.round(x)}, ${Math.round(y)})`;
}

function roundBox(b: LayerBoundingBox) {
  return {
    x: Math.round(b.x),
    y: Math.round(b.y),
    width: Math.round(b.width),
    height: Math.round(b.height),
  };
}

/**
 * Zero-cost deterministic geometric seam & defect auditor (0ms, zero external APIs).
 * Inspects either the entire active scene or a specific `layerId` semantic group for:
 *  1. Protrusions / stray corners & misaligned sibling edges inside semantic groups
 *  2. Unintended small gaps (2px–45px) / floating parts between sibling sub-layers
 *  3. Out-of-bounds geometry outside [0, width] x [0, height]
 *  4. Low WCAG 2.1 figure-ground luminance contrast (< 1.8:1)
 */
export function runSeamAudit(
  svgString: string,
  artboard: { width: number; height: number },
  layers: VectorLayerMeta[],
  boundingBoxes: LayerBoundingBox[],
  targetLayerId?: string
): SeamAuditReport {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;
  const artboardArea = Math.max(1, artboard.width * artboard.height);

  const boxById = new Map<string, LayerBoundingBox>();
  for (const b of boundingBoxes) {
    boxById.set(b.layerId, b);
  }

  const groupElById = new Map<string, Element>();
  if (svg && svg.tagName.toLowerCase() === 'svg') {
    for (const g of Array.from(svg.querySelectorAll('g[id]'))) {
      const gid = g.getAttribute('id');
      if (gid) groupElById.set(gid, g);
    }
  }

  // Build measurable nodes for every visible layer with non-zero bbox
  const allNodes: MeasurableNode[] = [];
  const nodeById = new Map<string, MeasurableNode>();
  layers.forEach((meta, zIndex) => {
    if (!meta.visible) return;
    const box = boxById.get(meta.id);
    if (!box || box.width <= 0 || box.height <= 0) return;
    const area = box.width * box.height;
    const el = groupElById.get(meta.id);
    const dominantFill = svg && el ? extractDominantLayerFill(svg, el) : null;
    const node: MeasurableNode = {
      meta,
      box,
      right: box.x + box.width,
      bottom: box.y + box.height,
      area,
      cx: box.x + box.width / 2,
      cy: box.y + box.height / 2,
      zIndex,
      isBackdrop: isBackdropLayer(meta, area, artboardArea),
      isLighting: isLightingLayer(meta),
      dominantFill,
    };
    allNodes.push(node);
    nodeById.set(meta.id, node);
  });

  // Resolve target scope (either full scene or subtree rooted at targetLayerId)
  let scopedIds: Set<string> | null = null;
  if (targetLayerId) {
    const byId = new Map(layers.map((l) => [l.id, l]));
    if (!byId.has(targetLayerId)) {
      throw new Error(`Layer "${targetLayerId}" not found for seam audit`);
    }
    scopedIds = new Set<string>();
    const stack = [targetLayerId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (scopedIds.has(id)) continue;
      scopedIds.add(id);
      const item = byId.get(id);
      if (item) {
        for (const cid of item.childIds) stack.push(cid);
      }
    }
  }

  const scopedNodes = scopedIds
    ? allNodes.filter((n) => scopedIds!.has(n.meta.id))
    : allNodes;

  const defects: SeamDefect[] = [];
  const reportedKeys = new Set<string>();

  const pushDefect = (dedupeKey: string, defect: SeamDefect) => {
    if (reportedKeys.has(dedupeKey)) return;
    reportedKeys.add(dedupeKey);
    defects.push(defect);
  };

  // Group direct children by parentId for semantic seam analysis
  const childrenByParent = new Map<string, MeasurableNode[]>();
  for (const node of scopedNodes) {
    const pid = node.meta.parentId;
    if (!pid) continue;
    const parentNode = nodeById.get(pid);
    if (parentNode && (parentNode.isBackdrop || parentNode.isLighting)) continue;
    const list = childrenByParent.get(pid) ?? [];
    list.push(node);
    childrenByParent.set(pid, list);
  }

  let checkedGroupCount = 0;

  for (const [groupId, children] of childrenByParent.entries()) {
    const activeChildren = children.filter((c) => !c.isBackdrop && !c.isLighting);
    if (activeChildren.length < 2) continue;
    checkedGroupCount++;

    // Sort descending by area so primary body silhouette is first
    const byArea = [...activeChildren].sort((a, b) => b.area - a.area);
    const primaryBody = byArea[0];

    // 1. Protrusions / Stray Corners & Misaligned Sibling Seams
    for (let i = 0; i < activeChildren.length; i++) {
      const child = activeChildren[i];
      if (child.meta.id !== primaryBody.meta.id && child.area < primaryBody.area * 0.48) {
        // Check if child overlaps primary body along one axis and juts thinly past an edge
        const overlapX = Math.max(
          0,
          Math.min(child.right, primaryBody.right) - Math.max(child.box.x, primaryBody.box.x)
        );
        const overlapY = Math.max(
          0,
          Math.min(child.bottom, primaryBody.bottom) - Math.max(child.box.y, primaryBody.box.y)
        );

        const leftJut = primaryBody.box.x - child.box.x;
        const rightJut = child.right - primaryBody.right;
        const topJut = primaryBody.box.y - child.box.y;
        const bottomJut = child.bottom - primaryBody.bottom;

        // Horizontal protrusion past left/right edge of primary silhouette
        if (overlapY > 0 && overlapX > 0) {
          if (leftJut >= 6 && leftJut <= 140 && child.box.height <= primaryBody.box.height * 0.42) {
            pushDefect(`protrusion:${groupId}:${child.meta.id}:left`, {
              type: 'PROTRUSION_OR_STRAY_CORNER',
              severity: leftJut >= 18 ? 'high' : 'medium',
              groupId,
              layerId: child.meta.id,
              relatedLayerId: primaryBody.meta.id,
              approxCoords: fmtCoords(child.box.x, child.cy),
              bbox: roundBox(child.box),
              detail: `"${child.meta.id}" protrudes +${Math.round(leftJut)}px past the left edge of "${primaryBody.meta.id}" inside group "${groupId}".`,
              suggestedFix: `Pull left-side anchor(s) of "${child.meta.id}" inward by ~${Math.round(leftJut)}px (towards x=${Math.round(primaryBody.box.x)}) to align cleanly with "${primaryBody.meta.id}".`,
              metrics: { overhangPx: Math.round(leftJut), edge: 'left' },
            });
          } else if (
            rightJut >= 6 &&
            rightJut <= 140 &&
            child.box.height <= primaryBody.box.height * 0.42
          ) {
            pushDefect(`protrusion:${groupId}:${child.meta.id}:right`, {
              type: 'PROTRUSION_OR_STRAY_CORNER',
              severity: rightJut >= 18 ? 'high' : 'medium',
              groupId,
              layerId: child.meta.id,
              relatedLayerId: primaryBody.meta.id,
              approxCoords: fmtCoords(child.right, child.cy),
              bbox: roundBox(child.box),
              detail: `"${child.meta.id}" protrudes +${Math.round(rightJut)}px past the right edge of "${primaryBody.meta.id}" inside group "${groupId}".`,
              suggestedFix: `Pull right-side anchor(s) of "${child.meta.id}" inward by ~${Math.round(rightJut)}px (towards x=${Math.round(primaryBody.right)}) to match "${primaryBody.meta.id}".`,
              metrics: { overhangPx: Math.round(rightJut), edge: 'right' },
            });
          }
        }

        // Vertical protrusion past top/bottom edge of primary silhouette
        if (overlapX > 0 && overlapY > 0) {
          if (topJut >= 6 && topJut <= 140 && child.box.width <= primaryBody.box.width * 0.42) {
            pushDefect(`protrusion:${groupId}:${child.meta.id}:top`, {
              type: 'PROTRUSION_OR_STRAY_CORNER',
              severity: topJut >= 18 ? 'high' : 'medium',
              groupId,
              layerId: child.meta.id,
              relatedLayerId: primaryBody.meta.id,
              approxCoords: fmtCoords(child.cx, child.box.y),
              bbox: roundBox(child.box),
              detail: `"${child.meta.id}" protrudes +${Math.round(topJut)}px above the top edge of "${primaryBody.meta.id}" inside group "${groupId}".`,
              suggestedFix: `Lower top anchor(s) of "${child.meta.id}" by ~${Math.round(topJut)}px (towards y=${Math.round(primaryBody.box.y)}) so it sits flush with "${primaryBody.meta.id}".`,
              metrics: { overhangPx: Math.round(topJut), edge: 'top' },
            });
          } else if (
            bottomJut >= 6 &&
            bottomJut <= 140 &&
            child.box.width <= primaryBody.box.width * 0.42
          ) {
            pushDefect(`protrusion:${groupId}:${child.meta.id}:bottom`, {
              type: 'PROTRUSION_OR_STRAY_CORNER',
              severity: bottomJut >= 18 ? 'high' : 'medium',
              groupId,
              layerId: child.meta.id,
              relatedLayerId: primaryBody.meta.id,
              approxCoords: fmtCoords(child.cx, child.bottom),
              bbox: roundBox(child.box),
              detail: `"${child.meta.id}" protrudes +${Math.round(bottomJut)}px below the bottom edge of "${primaryBody.meta.id}" inside group "${groupId}".`,
              suggestedFix: `Raise bottom anchor(s) of "${child.meta.id}" by ~${Math.round(bottomJut)}px (towards y=${Math.round(primaryBody.bottom)}) to eliminate the stray corner.`,
              metrics: { overhangPx: Math.round(bottomJut), edge: 'bottom' },
            });
          }
        }
      }

      // Check subtle misaligned sibling edge overhang (3px–35px bevel/seam overhang between stacked siblings)
      for (let j = i + 1; j < activeChildren.length; j++) {
        const a = activeChildren[i];
        const b = activeChildren[j];
        const interX = Math.max(0, Math.min(a.right, b.right) - Math.max(a.box.x, b.box.x));
        const interY = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.box.y, b.box.y));
        if (interX <= 0 || interY <= 0) continue;

        const minW = Math.min(a.box.width, b.box.width);
        const minH = Math.min(a.box.height, b.box.height);
        const xCover = interX / Math.max(1, minW);
        const yCover = interY / Math.max(1, minH);

        if (xCover >= 0.78 && yCover >= 0.78) {
          const leftDiff = Math.abs(a.box.x - b.box.x);
          const rightDiff = Math.abs(a.right - b.right);
          // Only flag asymmetric slight clip (one edge aligned within 2px, opposite overhangs by 4..35px)
          if (leftDiff <= 2 && rightDiff >= 4 && rightDiff <= 35) {
            const wider = a.right > b.right ? a : b;
            const narrower = wider === a ? b : a;
            pushDefect(`seam:${groupId}:${wider.meta.id}:${narrower.meta.id}:right`, {
              type: 'PROTRUSION_OR_STRAY_CORNER',
              severity: 'medium',
              groupId,
              layerId: wider.meta.id,
              relatedLayerId: narrower.meta.id,
              approxCoords: fmtCoords(wider.right, wider.cy),
              bbox: roundBox(wider.box),
              detail: `Right edge of "${wider.meta.id}" overhangs aligned sibling "${narrower.meta.id}" by ${Math.round(rightDiff)}px.`,
              suggestedFix: `Trim or align right edge of "${wider.meta.id}" to x=${Math.round(narrower.right)}.`,
              metrics: { overhangPx: Math.round(rightDiff), edge: 'right' },
            });
          } else if (rightDiff <= 2 && leftDiff >= 4 && leftDiff <= 35) {
            const wider = a.box.x < b.box.x ? a : b;
            const narrower = wider === a ? b : a;
            pushDefect(`seam:${groupId}:${wider.meta.id}:${narrower.meta.id}:left`, {
              type: 'PROTRUSION_OR_STRAY_CORNER',
              severity: 'medium',
              groupId,
              layerId: wider.meta.id,
              relatedLayerId: narrower.meta.id,
              approxCoords: fmtCoords(wider.box.x, wider.cy),
              bbox: roundBox(wider.box),
              detail: `Left edge of "${wider.meta.id}" overhangs aligned sibling "${narrower.meta.id}" by ${Math.round(leftDiff)}px.`,
              suggestedFix: `Trim or align left edge of "${wider.meta.id}" to x=${Math.round(narrower.box.x)}.`,
              metrics: { overhangPx: Math.round(leftDiff), edge: 'left' },
            });
          }
        }
      }
    }

    // 2. Unintended Gaps / Floating Parts (2px–45px to nearest sibling)
    for (const child of activeChildren) {
      let nearest: MeasurableNode | null = null;
      let nearestGap = Infinity;
      let nearestDx = 0;
      let nearestDy = 0;

      for (const sibling of activeChildren) {
        if (sibling.meta.id === child.meta.id) continue;
        const { dx, dy, dist } = edgeGapBetweenBoxes(child, sibling);
        if (dist < nearestGap) {
          nearestGap = dist;
          nearest = sibling;
          nearestDx = dx;
          nearestDy = dy;
        }
      }

      if (nearest && nearestGap >= 2 && nearestGap <= 45) {
        const pairKey = [child.meta.id, nearest.meta.id].sort().join('::');
        const midX = (child.cx + nearest.cx) / 2;
        const midY = (child.cy + nearest.cy) / 2;
        const gapRounded = Math.round(nearestGap * 10) / 10;
        const axisHint =
          nearestDx > nearestDy
            ? `horizontally by ~${Math.round(nearestDx)}px`
            : `vertically by ~${Math.round(nearestDy)}px`;

        pushDefect(`gap:${groupId}:${pairKey}`, {
          type: 'DISCONNECTED_GAP',
          severity: nearestGap >= 10 ? 'high' : 'medium',
          groupId,
          layerId: child.meta.id,
          relatedLayerId: nearest.meta.id,
          approxCoords: fmtCoords(midX, midY),
          bbox: roundBox(child.box),
          detail: `Unintended ${gapRounded}px gap between "${child.meta.id}" and nearest sibling "${nearest.meta.id}" inside group "${groupId}" (floating/disconnected part).`,
          suggestedFix: `Nudge or extend "${child.meta.id}" ${axisHint} so it overlaps "${nearest.meta.id}" cleanly by 2–4px with no seam gap.`,
          metrics: {
            gapPx: gapRounded,
            dx: Math.round(nearestDx),
            dy: Math.round(nearestDy),
          },
        });
      }
    }
  }

  // 3. Out-of-Bounds Geometry Check ([0, width] x [0, height])
  const OOB_TOLERANCE_PX = 1;
  for (const node of scopedNodes) {
    if (node.isBackdrop) continue;
    const overLeft = node.box.x < -OOB_TOLERANCE_PX ? Math.round(-node.box.x) : 0;
    const overTop = node.box.y < -OOB_TOLERANCE_PX ? Math.round(-node.box.y) : 0;
    const overRight =
      node.right > artboard.width + OOB_TOLERANCE_PX
        ? Math.round(node.right - artboard.width)
        : 0;
    const overBottom =
      node.bottom > artboard.height + OOB_TOLERANCE_PX
        ? Math.round(node.bottom - artboard.height)
        : 0;

    if (overLeft || overTop || overRight || overBottom) {
      const edges: string[] = [];
      if (overLeft) edges.push(`left by ${overLeft}px`);
      if (overTop) edges.push(`top by ${overTop}px`);
      if (overRight) edges.push(`right by ${overRight}px`);
      if (overBottom) edges.push(`bottom by ${overBottom}px`);
      const maxOver = Math.max(overLeft, overTop, overRight, overBottom);

      pushDefect(`oob:${node.meta.id}`, {
        type: 'OUT_OF_BOUNDS',
        severity: maxOver >= 20 ? 'high' : 'medium',
        groupId: node.meta.parentId ?? undefined,
        layerId: node.meta.id,
        approxCoords: fmtCoords(
          Math.max(0, Math.min(artboard.width, node.cx)),
          Math.max(0, Math.min(artboard.height, node.cy))
        ),
        bbox: roundBox(node.box),
        detail: `"${node.meta.id}" extends outside the ${artboard.width}×${artboard.height} artboard (${edges.join(', ')}).`,
        suggestedFix: `Move or trim "${node.meta.id}" back inside [0..${artboard.width}, 0..${artboard.height}] so clean EPS-10 export requires no artboard clipPath.`,
        metrics: { overLeft, overTop, overRight, overBottom },
      });
    }
  }

  // 4. WCAG 2.1 Relative Luminance Contrast Check (< 1.8:1)
  const MIN_CONTRAST_RATIO = 1.8;
  const primaryBackdrop =
    allNodes.find((n) => n.isBackdrop && n.dominantFill) ??
    allNodes.find((n) => n.meta.parentId === null && n.dominantFill);

  for (const fg of scopedNodes) {
    if (fg.isBackdrop || fg.isLighting || !fg.dominantFill) continue;
    // Only evaluate top-level subjects or leaf/sub-layers when explicitly scoping a group
    if (!targetLayerId && fg.meta.parentId !== null) continue;

    let underlying = primaryBackdrop;
    for (let i = fg.zIndex - 1; i >= 0; i--) {
      const lower = allNodes[i];
      if (!lower || !lower.dominantFill || lower.isLighting) continue;
      if (lower.meta.id === fg.meta.id || lower.meta.parentId === fg.meta.id) continue;
      // Avoid comparing a child directly against its own parent container
      if (fg.meta.parentId === lower.meta.id) continue;

      const ix = Math.max(fg.box.x, lower.box.x);
      const iy = Math.max(fg.box.y, lower.box.y);
      const ir = Math.min(fg.right, lower.right);
      const ib = Math.min(fg.bottom, lower.bottom);
      if (ir > ix && ib > iy) {
        const overlapRatio = ((ir - ix) * (ib - iy)) / Math.max(1, fg.area);
        if (overlapRatio >= 0.45) {
          underlying = lower;
          break;
        }
      }
    }

    if (!underlying || !underlying.dominantFill || underlying.meta.id === fg.meta.id) continue;
    const ratio = computeWcagContrastRatio(fg.dominantFill.rgb, underlying.dominantFill.rgb);
    if (ratio < MIN_CONTRAST_RATIO) {
      const roundedRatio = Math.round(ratio * 100) / 100;
      pushDefect(`contrast:${fg.meta.id}:${underlying.meta.id}`, {
        type: 'LOW_CONTRAST',
        severity: ratio < 1.35 ? 'high' : 'medium',
        groupId: fg.meta.parentId ?? undefined,
        layerId: fg.meta.id,
        relatedLayerId: underlying.meta.id,
        approxCoords: fmtCoords(fg.cx, fg.cy),
        bbox: roundBox(fg.box),
        detail: `Low WCAG contrast (${roundedRatio}:1 < ${MIN_CONTRAST_RATIO}:1): "${fg.meta.id}" (${fg.dominantFill.hex}) blends into underlying "${underlying.meta.id}" (${underlying.dominantFill.hex}).`,
        suggestedFix: `Increase luminance separation on "${fg.meta.id}" (lighten/darken fill or add a crisp rim highlight edge) so contrast against ${underlying.dominantFill.hex} exceeds 2.0:1.`,
        metrics: {
          contrastRatio: roundedRatio,
          foregroundHex: fg.dominantFill.hex,
          backgroundHex: underlying.dominantFill.hex,
        },
      });
    }
  }

  // Sort high -> medium -> low
  const rank: Record<SeamDefect['severity'], number> = { high: 0, medium: 1, low: 2 };
  defects.sort((a, b) => rank[a.severity] - rank[b.severity]);

  const highCount = defects.filter((d) => d.severity === 'high').length;
  const mediumCount = defects.filter((d) => d.severity === 'medium').length;
  const lowCount = defects.filter((d) => d.severity === 'low').length;

  const summary =
    defects.length === 0
      ? `Clean geometry — 0 seam, gap, OOB, or contrast defects across ${scopedNodes.length} checked layer(s).`
      : `Found ${defects.length} geometric defect(s) (${highCount} high, ${mediumCount} medium, ${lowCount} low).`;

  return {
    scope: targetLayerId ? 'layer' : 'scene',
    ...(targetLayerId ? { targetLayerId } : {}),
    artboard: { width: artboard.width, height: artboard.height },
    checkedGroupCount,
    checkedLayerCount: scopedNodes.length,
    defectCount: defects.length,
    highCount,
    mediumCount,
    lowCount,
    defects,
    summary,
  };
}

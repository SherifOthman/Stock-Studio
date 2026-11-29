import { LayerBoundingBox, SeamAuditReport, SeamDefect, VectorLayerMeta } from '../types';

function isBackdropLayer(meta: VectorLayerMeta, area: number, artboardArea: number): boolean {
  if (meta.role === 'backdrop') return true;
  return (
    /^(?:(?:Layer|Asset)(?:_\d+)?_+)?(?:\d+_)?(?:BG|Background)(?:_|\s|$)/i.test(meta.id) ||
    /^(?:BG|Background)(?:_|\s|$)/i.test(meta.name.trim()) ||
    area >= artboardArea * 0.88
  );
}

function isLightingOrShadowLayer(meta: VectorLayerMeta): boolean {
  if (meta.role === 'lighting') return true;
  return (
    /^(?:(?:Layer|Asset)(?:_\d+)?_+)?(?:\d+_)?(?:Light|Glow|Shadow|Atmosphere|Beam|Cone)(?:_|\s|$)/i.test(
      meta.id
    ) ||
    /^(?:Light|Glow|Shadow|Atmosphere|Beam|Cone)(?:_|\s|$)/i.test(meta.name.trim())
  );
}

function fmtCoords(x: number, y: number): string {
  return `(${Math.round(x)}, ${Math.round(y)})`;
}

function roundBox(b: { x: number; y: number; width: number; height: number }) {
  return {
    x: Math.round(b.x),
    y: Math.round(b.y),
    width: Math.round(b.width),
    height: Math.round(b.height),
  };
}

function getNearestManagedLayerId(el: Element): string | undefined {
  let curr: Element | null = el.parentElement;
  while (curr && curr.tagName.toLowerCase() !== 'svg') {
    if (curr.tagName.toLowerCase() === 'g') {
      const id = curr.getAttribute('id')?.trim();
      if (id && !id.startsWith('__VM_')) {
        return id;
      }
    }
    curr = curr.parentElement;
  }
  return undefined;
}

interface PathBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  hasGeometry: boolean;
}

/**
 * Deterministic SVG path coordinate span walker (handles absolute & relative M/L/H/V/C/S/Q/T/A/Z).
 * Used strictly to detect empty or microscopic (< 2px) stray <path> elements with zero false positives.
 */
function measurePathCommandBounds(d: string): PathBounds {
  const tokenRegex = /([a-zA-Z])|([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;
  const tokens: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(d)) !== null) {
    tokens.push(m[0]);
  }

  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasGeometry = false;

  const includePt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    hasGeometry = true;
  };

  const nextNum = (): number | null => {
    if (i >= tokens.length) return null;
    if (/^[a-zA-Z]$/.test(tokens[i])) return null;
    const val = Number(tokens[i++]);
    return Number.isFinite(val) ? val : null;
  };

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
    } else if (!cmd) {
      i++;
      continue;
    }

    const upper = cmd.toUpperCase();
    const isRel = cmd !== upper;

    if (upper === 'Z') {
      cx = sx;
      cy = sy;
      cmd = '';
      continue;
    }

    if (upper === 'M' || upper === 'L' || upper === 'T') {
      const x = nextNum();
      const y = nextNum();
      if (x === null || y === null) break;
      cx = isRel ? cx + x : x;
      cy = isRel ? cy + y : y;
      if (upper === 'M') {
        sx = cx;
        sy = cy;
        cmd = isRel ? 'l' : 'L';
      }
      includePt(cx, cy);
    } else if (upper === 'H') {
      const x = nextNum();
      if (x === null) break;
      cx = isRel ? cx + x : x;
      includePt(cx, cy);
    } else if (upper === 'V') {
      const y = nextNum();
      if (y === null) break;
      cy = isRel ? cy + y : y;
      includePt(cx, cy);
    } else if (upper === 'C') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x2 = nextNum();
      const y2 = nextNum();
      const x = nextNum();
      const y = nextNum();
      if (x1 === null || y1 === null || x2 === null || y2 === null || x === null || y === null) break;
      includePt(isRel ? cx + x1 : x1, isRel ? cy + y1 : y1);
      includePt(isRel ? cx + x2 : x2, isRel ? cy + y2 : y2);
      cx = isRel ? cx + x : x;
      cy = isRel ? cy + y : y;
      includePt(cx, cy);
    } else if (upper === 'S' || upper === 'Q') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x = nextNum();
      const y = nextNum();
      if (x1 === null || y1 === null || x === null || y === null) break;
      includePt(isRel ? cx + x1 : x1, isRel ? cy + y1 : y1);
      cx = isRel ? cx + x : x;
      cy = isRel ? cy + y : y;
      includePt(cx, cy);
    } else if (upper === 'A') {
      const rx = nextNum();
      const ry = nextNum();
      const rot = nextNum();
      const large = nextNum();
      const sweep = nextNum();
      const x = nextNum();
      const y = nextNum();
      if (
        rx === null ||
        ry === null ||
        rot === null ||
        large === null ||
        sweep === null ||
        x === null ||
        y === null
      ) {
        break;
      }
      const nx = isRel ? cx + x : x;
      const ny = isRel ? cy + y : y;
      includePt(cx, cy);
      includePt(nx, ny);
      const arx = Math.abs(rx);
      const ary = Math.abs(ry);
      if (arx > 0 || ary > 0) {
        const midX = (cx + nx) / 2;
        const midY = (cy + ny) / 2;
        includePt(midX - arx, midY - ary);
        includePt(midX + arx, midY + ary);
      }
      cx = nx;
      cy = ny;
    } else {
      break;
    }
  }

  return { minX, minY, maxX, maxY, hasGeometry };
}

/**
 * Zero-cost deterministic mathematical SVG geometry & Z-order auditor (0ms, zero external APIs).
 * Strictly reports objective geometry bugs only (zero AABB contrast or protrusion heuristics):
 *  1. OUT_OF_BOUNDS — visible non-backdrop layers extending outside [0, width] x [0, height]
 *  2. STRAY_OR_EMPTY_PATH — empty <path d=""> or microscopic (< 2px) stray paths
 *  3. INTRA_GROUP_OCCLUSION — small child detail (< 15% of parent group area) overlapped >= 30%
 *     by a higher Z-order sibling layer inside the same semantic group (Z-order clipping)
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

  const layerById = new Map<string, VectorLayerMeta>();
  const zIndexById = new Map<string, number>();
  layers.forEach((l, idx) => {
    layerById.set(l.id, l);
    zIndexById.set(l.id, idx);
  });

  // Resolve target scope (either full scene or subtree rooted at targetLayerId)
  let scopedIds: Set<string> | null = null;
  if (targetLayerId) {
    if (!layerById.has(targetLayerId)) {
      throw new Error(`Layer "${targetLayerId}" not found for geometry audit`);
    }
    scopedIds = new Set<string>();
    const stack = [targetLayerId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (scopedIds.has(id)) continue;
      scopedIds.add(id);
      const item = layerById.get(id);
      if (item) {
        for (const cid of item.childIds) stack.push(cid);
      }
    }
  }

  const scopedLayers = layers.filter(
    (l) => l.visible && (!scopedIds || scopedIds.has(l.id))
  );
  const checkedGroupCount = scopedLayers.filter((l) => l.isGroup && l.childIds.length > 0).length;

  const defects: SeamDefect[] = [];
  const reportedKeys = new Set<string>();

  const pushDefect = (dedupeKey: string, defect: SeamDefect) => {
    if (reportedKeys.has(dedupeKey)) return;
    reportedKeys.add(dedupeKey);
    defects.push(defect);
  };

  // 1. Objective Out-of-Bounds Geometry Check ([0, width] x [0, height])
  const OOB_TOLERANCE_PX = 1;
  for (const meta of scopedLayers) {
    const box = boxById.get(meta.id);
    if (!box || (box.width <= 0 && box.height <= 0)) continue;
    const area = box.width * box.height;
    if (isBackdropLayer(meta, area, artboardArea)) continue;

    const right = box.x + box.width;
    const bottom = box.y + box.height;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;

    const overLeft = box.x < -OOB_TOLERANCE_PX ? Math.round(-box.x) : 0;
    const overTop = box.y < -OOB_TOLERANCE_PX ? Math.round(-box.y) : 0;
    const overRight =
      right > artboard.width + OOB_TOLERANCE_PX ? Math.round(right - artboard.width) : 0;
    const overBottom =
      bottom > artboard.height + OOB_TOLERANCE_PX ? Math.round(bottom - artboard.height) : 0;

    if (overLeft || overTop || overRight || overBottom) {
      const edges: string[] = [];
      if (overLeft) edges.push(`left by ${overLeft}px`);
      if (overTop) edges.push(`top by ${overTop}px`);
      if (overRight) edges.push(`right by ${overRight}px`);
      if (overBottom) edges.push(`bottom by ${overBottom}px`);
      const maxOver = Math.max(overLeft, overTop, overRight, overBottom);

      pushDefect(`oob:${meta.id}`, {
        type: 'OUT_OF_BOUNDS',
        severity: maxOver >= 20 ? 'high' : 'medium',
        groupId: meta.parentId ?? undefined,
        layerId: meta.id,
        approxCoords: fmtCoords(
          Math.max(0, Math.min(artboard.width, cx)),
          Math.max(0, Math.min(artboard.height, cy))
        ),
        bbox: roundBox(box),
        detail: `"${meta.id}" extends outside the ${artboard.width}×${artboard.height} artboard (${edges.join(', ')}).`,
        suggestedFix: `Move or trim "${meta.id}" back inside [0..${artboard.width}, 0..${artboard.height}] so clean EPS-10 export requires no artboard clipPath.`,
        metrics: { overLeft, overTop, overRight, overBottom },
      });
    }
  }

  // 2. Objective Stray or Empty <path> Check (empty d="" or microscopic < 2px span)
  const MICROSCOPIC_PX = 2;
  if (svg && svg.tagName.toLowerCase() === 'svg') {
    const pathIndexByOwner = new Map<string, number>();

    for (const pathEl of Array.from(svg.querySelectorAll('path'))) {
      if (pathEl.closest('defs')) continue;
      const ownerId = getNearestManagedLayerId(pathEl);
      if (scopedIds && (!ownerId || !scopedIds.has(ownerId))) continue;

      const ownerMeta = ownerId ? layerById.get(ownerId) : undefined;
      if (ownerMeta && !ownerMeta.visible) continue;

      const ownerKey = ownerId ?? 'Scene';
      const pathIndex = pathIndexByOwner.get(ownerKey) ?? 0;
      pathIndexByOwner.set(ownerKey, pathIndex + 1);

      const d = (pathEl.getAttribute('d') ?? '').trim();
      const ownerBox = ownerId ? boxById.get(ownerId) : undefined;

      if (!d) {
        pushDefect(`empty-path:${ownerKey}:${pathIndex}`, {
          type: 'STRAY_OR_EMPTY_PATH',
          severity: 'medium',
          groupId: ownerMeta?.parentId ?? undefined,
          layerId: ownerKey,
          approxCoords: ownerBox
            ? fmtCoords(ownerBox.x + ownerBox.width / 2, ownerBox.y + ownerBox.height / 2)
            : '(0, 0)',
          bbox: ownerBox ? roundBox(ownerBox) : { x: 0, y: 0, width: 0, height: 0 },
          detail: `Empty <path d=""> at pathIndex ${pathIndex} inside "${ownerKey}".`,
          suggestedFix: `Remove the empty <path> (pathIndex ${pathIndex}) from "${ownerKey}".`,
          metrics: { pathIndex, reason: 'empty_d' },
        });
        continue;
      }

      const bounds = measurePathCommandBounds(d);
      if (!bounds.hasGeometry) {
        pushDefect(`invalid-path:${ownerKey}:${pathIndex}`, {
          type: 'STRAY_OR_EMPTY_PATH',
          severity: 'medium',
          groupId: ownerMeta?.parentId ?? undefined,
          layerId: ownerKey,
          approxCoords: ownerBox
            ? fmtCoords(ownerBox.x + ownerBox.width / 2, ownerBox.y + ownerBox.height / 2)
            : '(0, 0)',
          bbox: ownerBox ? roundBox(ownerBox) : { x: 0, y: 0, width: 0, height: 0 },
          detail: `Degenerate <path> with no drawable coordinates at pathIndex ${pathIndex} inside "${ownerKey}".`,
          suggestedFix: `Remove the degenerate <path> (pathIndex ${pathIndex}) from "${ownerKey}".`,
          metrics: { pathIndex, reason: 'no_coords' },
        });
        continue;
      }

      const spanW = bounds.maxX - bounds.minX;
      const spanH = bounds.maxY - bounds.minY;
      const strokeAttr = (pathEl.getAttribute('stroke') ?? '').trim().toLowerCase();
      const strokeWidth = parseFloat(pathEl.getAttribute('stroke-width') ?? '0');
      const hasVisibleStroke =
        strokeAttr !== '' && strokeAttr !== 'none' && Number.isFinite(strokeWidth) && strokeWidth >= MICROSCOPIC_PX;

      if (spanW < MICROSCOPIC_PX && spanH < MICROSCOPIC_PX && !hasVisibleStroke) {
        const pathBox = {
          x: bounds.minX,
          y: bounds.minY,
          width: spanW,
          height: spanH,
        };
        pushDefect(`micro-path:${ownerKey}:${pathIndex}`, {
          type: 'STRAY_OR_EMPTY_PATH',
          severity: 'low',
          groupId: ownerMeta?.parentId ?? undefined,
          layerId: ownerKey,
          approxCoords: fmtCoords(
            (bounds.minX + bounds.maxX) / 2,
            (bounds.minY + bounds.maxY) / 2
          ),
          bbox: roundBox(pathBox),
          detail: `Microscopic stray <path> (${spanW.toFixed(1)}×${spanH.toFixed(1)}px < ${MICROSCOPIC_PX}px) at pathIndex ${pathIndex} inside "${ownerKey}".`,
          suggestedFix: `Delete the microscopic stray <path> (pathIndex ${pathIndex}) from "${ownerKey}".`,
          metrics: {
            pathIndex,
            spanW: Math.round(spanW * 100) / 100,
            spanH: Math.round(spanH * 100) / 100,
            reason: 'microscopic',
          },
        });
      }
    }
  }

  // 3. Lightweight 0ms Intra-Group Z-Order Clipping Check (`INTRA_GROUP_OCCLUSION`)
  // Compares visible leaf layers ONLY (never hollow parent group bounding boxes): flags small leaf
  // details (area < 15% of parent group) overlapped >= 30% by a higher Z-order sibling leaf.
  const MAX_DETAIL_AREA_RATIO = 0.15;
  const MIN_OCCLUSION_RATIO = 0.30;

  const isContainerGroup = (node: VectorLayerMeta): boolean =>
    node.isGroup && node.childIds.length > 0;

  const collectVisibleLeafLayers = (root: VectorLayerMeta): VectorLayerMeta[] => {
    if (!root.visible || isLightingOrShadowLayer(root)) return [];
    if (!isContainerGroup(root)) return [root];
    const out: VectorLayerMeta[] = [];
    const stack = [...root.childIds];
    while (stack.length > 0) {
      const cid = stack.pop()!;
      const node = layerById.get(cid);
      if (!node || !node.visible || isLightingOrShadowLayer(node)) continue;
      if (isContainerGroup(node)) {
        for (const grandChild of node.childIds) stack.push(grandChild);
      } else {
        out.push(node);
      }
    }
    return out;
  };

  for (const parent of scopedLayers) {
    if (!parent.isGroup || parent.childIds.length < 2) continue;
    const parentBox = boxById.get(parent.id);
    if (!parentBox || parentBox.width <= 0 || parentBox.height <= 0) continue;
    const parentArea = parentBox.width * parentBox.height;
    if (isBackdropLayer(parent, parentArea, artboardArea) || isLightingOrShadowLayer(parent)) {
      continue;
    }

    const directChildren = parent.childIds
      .map((cid) => layerById.get(cid))
      .filter((c): c is VectorLayerMeta => Boolean(c && c.visible))
      .sort((a, b) => (zIndexById.get(a.id) ?? 0) - (zIndexById.get(b.id) ?? 0));

    if (directChildren.length < 2) continue;

    for (let i = 0; i < directChildren.length; i++) {
      const lowerBranch = directChildren[i];
      const detailLeafCandidates = collectVisibleLeafLayers(lowerBranch);

      for (const detail of detailLeafCandidates) {
        const detailBox = boxById.get(detail.id);
        if (!detailBox || detailBox.width <= 0 || detailBox.height <= 0) continue;
        const detailArea = detailBox.width * detailBox.height;
        if (detailArea >= parentArea * MAX_DETAIL_AREA_RATIO) continue;

        const detailRight = detailBox.x + detailBox.width;
        const detailBottom = detailBox.y + detailBox.height;

        for (let j = i + 1; j < directChildren.length; j++) {
          const upperSibling = directChildren[j];
          const upperLeafCandidates = collectVisibleLeafLayers(upperSibling);

          for (const upperLeaf of upperLeafCandidates) {
            const upperBox = boxById.get(upperLeaf.id);
            if (!upperBox || upperBox.width <= 0 || upperBox.height <= 0) continue;

            const ix = Math.max(detailBox.x, upperBox.x);
            const iy = Math.max(detailBox.y, upperBox.y);
            const ir = Math.min(detailRight, upperBox.x + upperBox.width);
            const ib = Math.min(detailBottom, upperBox.y + upperBox.height);
            if (ir <= ix || ib <= iy) continue;

            const interArea = (ir - ix) * (ib - iy);
            const overlapRatio = interArea / detailArea;
            if (overlapRatio >= MIN_OCCLUSION_RATIO) {
              const overlapPct = Math.round(overlapRatio * 100);
              const areaPctOfParent = Math.round((detailArea / parentArea) * 1000) / 10;
              const hitCx = (ix + ir) / 2;
              const hitCy = (iy + ib) / 2;

              pushDefect(`intra-occlusion:${parent.id}:${detail.id}:${upperLeaf.id}`, {
                type: 'INTRA_GROUP_OCCLUSION',
                severity: 'medium',
                groupId: parent.id,
                layerId: detail.id,
                relatedLayerId: upperLeaf.id,
                approxCoords: fmtCoords(hitCx, hitCy),
                bbox: roundBox(detailBox),
                detail: `Z-order clipping inside "${parent.id}": small detail "${detail.id}" (${areaPctOfParent}% of group area) is ${overlapPct}% overlapped by higher Z-order sibling leaf "${upperLeaf.id}".`,
                suggestedFix: `Move "${detail.id}" above "${upperLeaf.id}" in Z-order (arrange_layer / move_layer_in_tree) or trim "${upperLeaf.id}" so it does not slice "${detail.id}".`,
                metrics: {
                  overlapPct,
                  areaPctOfParent,
                },
              });
            }
          }
        }
      }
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
      ? `Clean objective geometry — 0 out-of-bounds, stray/empty path, or intra-group Z-order clipping bugs across ${scopedLayers.length} checked layer(s).`
      : `Found ${defects.length} objective geometry/Z-order bug(s) (${highCount} high, ${mediumCount} medium, ${lowCount} low).`;

  return {
    scope: targetLayerId ? 'layer' : 'scene',
    ...(targetLayerId ? { targetLayerId } : {}),
    artboard: { width: artboard.width, height: artboard.height },
    checkedGroupCount,
    checkedLayerCount: scopedLayers.length,
    defectCount: defects.length,
    highCount,
    mediumCount,
    lowCount,
    defects,
    summary,
  };
}

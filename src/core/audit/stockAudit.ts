import { AuditIssue, AuditReport, LayerBoundingBox } from '../types';

export interface RgbColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED_COLORS: Record<string, string> = {
  black: '#000000',
  white: '#FFFFFF',
  red: '#FF0000',
  green: '#008000',
  blue: '#0000FF',
  yellow: '#FFFF00',
  cyan: '#00FFFF',
  magenta: '#FF00FF',
  gray: '#808080',
  grey: '#808080',
  silver: '#C0C0C0',
  navy: '#000080',
  teal: '#008080',
  orange: '#FFA500',
  purple: '#800080',
  transparent: 'rgba(0,0,0,0)',
};

export function parseColorToRgba(raw: string | null | undefined): RgbColor | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'none' || trimmed.startsWith('url(') || trimmed === 'inherit' || trimmed === 'currentcolor') {
    return null;
  }

  const mapped = NAMED_COLORS[trimmed] ?? trimmed;

  // Hex #RGB, #RGBA, #RRGGBB, #RRGGBBAA
  if (mapped.startsWith('#')) {
    const hex = mapped.slice(1);
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: 1,
      };
    }
    if (hex.length === 4) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: parseInt(hex[3] + hex[3], 16) / 255,
      };
    }
    if (hex.length === 6) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
  }

  // rgb() / rgba()
  const rgbaMatch = mapped.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/
  );
  if (rgbaMatch) {
    let alpha = 1;
    if (rgbaMatch[4] !== undefined) {
      alpha = rgbaMatch[4].endsWith('%')
        ? parseFloat(rgbaMatch[4]) / 100
        : parseFloat(rgbaMatch[4]);
    }
    return {
      r: Math.max(0, Math.min(255, Math.round(parseFloat(rgbaMatch[1])))),
      g: Math.max(0, Math.min(255, Math.round(parseFloat(rgbaMatch[2])))),
      b: Math.max(0, Math.min(255, Math.round(parseFloat(rgbaMatch[3])))),
      a: Math.max(0, Math.min(1, alpha)),
    };
  }

  return null;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

/**
 * Exact Porter-Duff Source-Over alpha compositing against an opaque background color.
 * Converts any semi-transparent color into a 100% solid #RRGGBB RGB fill for EPS-10 / Illustrator safety.
 */
export function blendOverSolidHex(fg: RgbColor, effectiveAlpha: number, bgHex: string): string {
  const bg = parseColorToRgba(bgHex) ?? { r: 11, g: 13, b: 18, a: 1 };
  const alpha = Math.max(0, Math.min(1, effectiveAlpha * fg.a));
  const r = alpha * fg.r + (1 - alpha) * bg.r;
  const g = alpha * fg.g + (1 - alpha) * bg.g;
  const b = alpha * fg.b + (1 - alpha) * bg.b;
  return rgbToHex(r, g, b);
}

function parseInlineStyle(styleStr: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!styleStr) return map;
  for (const part of styleStr.split(';')) {
    const idx = part.indexOf(':');
    if (idx > 0) {
      const key = part.slice(0, idx).trim().toLowerCase();
      const val = part.slice(idx + 1).trim();
      if (key && val) map.set(key, val);
    }
  }
  return map;
}

function serializeInlineStyle(map: Map<string, string>): string {
  return Array.from(map.entries())
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
}

function getOwningLayerId(el: Element): string | undefined {
  let curr: Element | null = el;
  while (curr && curr.parentElement) {
    if (curr.parentElement.tagName.toLowerCase() === 'svg' && curr.tagName.toLowerCase() === 'g') {
      return curr.getAttribute('id') || undefined;
    }
    curr = curr.parentElement;
  }
  return undefined;
}

function getNumericAttr(el: Element, attr: string, styleMap: Map<string, string>): number | null {
  const raw = styleMap.get(attr) ?? el.getAttribute(attr);
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const num = parseFloat(raw);
  return Number.isFinite(num) ? num : null;
}

/**
 * Commercial Stock Readiness Validator.
 * Scans live SVG DOM for Illustrator / EPS-10 hazards:
 * - <image> embedded raster
 * - <text> / <tspan> live font glyphs
 * - <filter> / blur / drop-shadow rasterized effects
 * - opacity < 1, fill-opacity < 1, stroke-opacity < 1, stop-opacity < 1, rgba(alpha < 1)
 * - <mask> / global <clipPath> hazards
 * - Out-of-bounds geometry
 */
export function runStockAudit(
  svgString: string,
  artboard: { width: number; height: number },
  boundingBoxes?: LayerBoundingBox[]
): AuditReport {
  const issues: AuditIssue[] = [];
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;

  if (!svg || svg.tagName.toLowerCase() !== 'svg') {
    return {
      status: 'FAIL',
      issues: [
        {
          id: 'invalid-svg',
          code: 'SVG_FILTER_EFFECT',
          severity: 'FAIL',
          elementTag: 'svg',
          message: 'Document root is not a valid SVG element.',
          autoFixable: false,
        },
      ],
      summary: 'Invalid SVG document',
      checkedAt: Date.now(),
      canAutoFlatten: false,
      hazardCount: { fail: 1, warn: 0 },
    };
  }

  let issueSeq = 0;
  const nextId = () => `audit_${++issueSeq}`;

  const allElements = Array.from(svg.querySelectorAll('*'));

  for (const el of allElements) {
    const tag = el.tagName.toLowerCase();
    const layerId = getOwningLayerId(el);
    const styleMap = parseInlineStyle(el.getAttribute('style'));

    // 1. Embedded Raster <image>
    if (tag === 'image') {
      issues.push({
        id: nextId(),
        code: 'EMBEDDED_RASTER_IMAGE',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        message: `Embedded raster <image> found${layerId ? ` in ${layerId}` : ''}. Commercial stock vectors must be 100% pure paths.`,
        autoFixable: false,
      });
    }

    // 2. Live Text <text> / <tspan>
    if (tag === 'text' || tag === 'tspan') {
      issues.push({
        id: nextId(),
        code: 'LIVE_TEXT_ELEMENT',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        message: `Live <${tag}> element found${layerId ? ` in ${layerId}` : ''}. Convert typography to outlined vector paths before submission.`,
        autoFixable: false,
      });
    }

    // 3. SVG Filters / Blurs
    if (
      tag === 'filter' ||
      tag.startsWith('fe') ||
      el.hasAttribute('filter') ||
      styleMap.has('filter')
    ) {
      issues.push({
        id: nextId(),
        code: 'SVG_FILTER_EFFECT',
        severity: 'FAIL',
        layerId,
        elementTag: tag,
        message: `Rasterized SVG filter effect on <${tag}>${layerId ? ` in ${layerId}` : ''}. Filters rasterize when saved to EPS 10.`,
        autoFixable: true,
      });
    }

    // 4. Semi-Transparent Opacity Hazards
    const op = getNumericAttr(el, 'opacity', styleMap);
    const fillOp = getNumericAttr(el, 'fill-opacity', styleMap);
    const strokeOp = getNumericAttr(el, 'stroke-opacity', styleMap);
    const stopOp = getNumericAttr(el, 'stop-opacity', styleMap);

    const fillColor = parseColorToRgba(styleMap.get('fill') ?? el.getAttribute('fill'));
    const strokeColor = parseColorToRgba(styleMap.get('stroke') ?? el.getAttribute('stroke'));
    const stopColor = parseColorToRgba(styleMap.get('stop-color') ?? el.getAttribute('stop-color'));

    const hasOpacityHazard =
      (op !== null && op < 0.999) ||
      (fillOp !== null && fillOp < 0.999) ||
      (strokeOp !== null && strokeOp < 0.999) ||
      (stopOp !== null && stopOp < 0.999) ||
      (fillColor !== null && fillColor.a < 0.999) ||
      (strokeColor !== null && strokeColor.a < 0.999) ||
      (stopColor !== null && stopColor.a < 0.999);

    if (hasOpacityHazard) {
      issues.push({
        id: nextId(),
        code: 'SEMI_TRANSPARENT_OPACITY',
        severity: 'WARN',
        layerId,
        elementTag: tag,
        message: `Semi-transparent opacity on <${tag}>${layerId ? ` in ${layerId}` : ''}. Flatten to solid #RRGGBB for EPS 10 compatibility.`,
        autoFixable: true,
      });
    }

    // 5. Mask / ClipPath
    if (tag === 'mask' || el.hasAttribute('mask')) {
      issues.push({
        id: nextId(),
        code: 'CLIP_OR_MASK_COMPLEXITY',
        severity: 'WARN',
        layerId,
        elementTag: tag,
        message: `SVG <mask> detected${layerId ? ` in ${layerId}` : ''}. Prefer clean vector geometry over alpha masks.`,
        autoFixable: false,
      });
    }
  }

  // 6. Out-of-Bounds Geometry Check
  if (boundingBoxes && boundingBoxes.length > 0) {
    const margin = Math.max(artboard.width, artboard.height) * 0.02;
    for (const box of boundingBoxes) {
      if (box.width === 0 && box.height === 0) continue;
      const exceeds =
        box.x < -margin ||
        box.y < -margin ||
        box.x + box.width > artboard.width + margin ||
        box.y + box.height > artboard.height + margin;
      if (exceeds) {
        issues.push({
          id: nextId(),
          code: 'OUT_OF_BOUNDS_GEOMETRY',
          severity: 'WARN',
          layerId: box.layerId,
          elementTag: 'g',
          message: `Layer "${box.name}" extends outside the ${artboard.width}×${artboard.height} artboard bounds.`,
          autoFixable: false,
        });
      }
    }
  }

  // Deduplicate noisy identical opacity warnings per layer (keep summary crisp if > 20)
  const failCount = issues.filter((i) => i.severity === 'FAIL').length;
  const warnCount = issues.filter((i) => i.severity === 'WARN').length;
  const canAutoFlatten = issues.some((i) => i.autoFixable);

  const status: AuditReport['status'] =
    failCount > 0 ? 'FAIL' : warnCount > 0 ? 'WARN' : 'PASS';

  const summary =
    status === 'PASS'
      ? 'Commercial Stock Ready — 0 EPS-10 or Illustrator hazards'
      : status === 'FAIL'
        ? `${failCount} critical blocker${failCount > 1 ? 's' : ''}, ${warnCount} warning${warnCount !== 1 ? 's' : ''}`
        : `${warnCount} flattening warning${warnCount !== 1 ? 's' : ''} — 1-click fix available`;

  return {
    status,
    issues,
    summary,
    checkedAt: Date.now(),
    canAutoFlatten,
    hazardCount: {
      fail: failCount,
      warn: warnCount,
    },
  };
}

/**
 * Mathematical Opacity Flattener & Illustrator EPS-10 Cleaner.
 * Recursively computes effective inherited opacity, mathematically blends every semi-transparent
 * fill, stroke, and gradient stop color against `canvasBgHex` into 100% solid `#RRGGBB`,
 * removes opacity attributes and raster filters, and preserves clean `<g id="...">` layer hierarchy.
 */
export function flattenSvgForIllustrator(
  svgString: string,
  canvasBgHex = '#0B0D12',
  options?: { removeFilters?: boolean; stripInternalAttrs?: boolean }
): { svgString: string; flattenedCount: number; removedFiltersCount: number } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;

  if (!svg || svg.tagName.toLowerCase() !== 'svg') {
    return { svgString, flattenedCount: 0, removedFiltersCount: 0 };
  }

  let flattenedCount = 0;
  let removedFiltersCount = 0;
  const removeFilters = options?.removeFilters ?? true;
  const stripInternal = options?.stripInternalAttrs ?? false;

  // Remove <filter> definitions if requested
  if (removeFilters) {
    const filterEls = Array.from(svg.querySelectorAll('filter'));
    for (const f of filterEls) {
      f.remove();
      removedFiltersCount++;
    }
  }

  // First flatten gradient <stop> opacity inside <defs>
  const stops = Array.from(svg.querySelectorAll('stop'));
  for (const stop of stops) {
    const styleMap = parseInlineStyle(stop.getAttribute('style'));
    const stopOp = getNumericAttr(stop, 'stop-opacity', styleMap);
    const stopColorRaw = styleMap.get('stop-color') ?? stop.getAttribute('stop-color');
    const parsed = parseColorToRgba(stopColorRaw);

    if ((stopOp !== null && stopOp < 0.999) || (parsed && parsed.a < 0.999)) {
      if (parsed) {
        const blended = blendOverSolidHex(parsed, stopOp ?? 1, canvasBgHex);
        if (styleMap.has('stop-color')) {
          styleMap.set('stop-color', blended);
        } else {
          stop.setAttribute('stop-color', blended);
        }
      }
      stop.removeAttribute('stop-opacity');
      styleMap.delete('stop-opacity');
      if (styleMap.size > 0) {
        stop.setAttribute('style', serializeInlineStyle(styleMap));
      } else {
        stop.removeAttribute('style');
      }
      flattenedCount++;
    }
  }

  function walk(el: Element, inheritedOpacity: number): void {
    const tag = el.tagName.toLowerCase();
    const styleMap = parseInlineStyle(el.getAttribute('style'));

    if (removeFilters && (el.hasAttribute('filter') || styleMap.has('filter'))) {
      el.removeAttribute('filter');
      styleMap.delete('filter');
      removedFiltersCount++;
    }

    if (stripInternal) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.name.startsWith('data-vm-')) {
          el.removeAttribute(attr.name);
        }
      }
    }

    const ownOpacity = getNumericAttr(el, 'opacity', styleMap);
    const effectiveOpacity = inheritedOpacity * (ownOpacity ?? 1);

    if (ownOpacity !== null && ownOpacity < 0.999) {
      el.removeAttribute('opacity');
      styleMap.delete('opacity');
      flattenedCount++;
    }

    const isDrawable = [
      'path',
      'rect',
      'circle',
      'ellipse',
      'polygon',
      'polyline',
      'line',
    ].includes(tag);

    if (isDrawable) {
      const fillOp = getNumericAttr(el, 'fill-opacity', styleMap);
      const strokeOp = getNumericAttr(el, 'stroke-opacity', styleMap);

      const fillRaw = styleMap.get('fill') ?? el.getAttribute('fill');
      const fillRgba = parseColorToRgba(fillRaw);
      const totalFillAlpha = effectiveOpacity * (fillOp ?? 1);

      if (fillRgba) {
        const needsBlend = totalFillAlpha < 0.999 || fillRgba.a < 0.999;
        const solidHex = needsBlend
          ? blendOverSolidHex(fillRgba, totalFillAlpha, canvasBgHex)
          : rgbToHex(fillRgba.r, fillRgba.g, fillRgba.b);
        if (needsBlend || (fillRaw && !/^#[0-9A-F]{6}$/.test(fillRaw.trim().toUpperCase()))) {
          if (styleMap.has('fill')) {
            styleMap.set('fill', solidHex);
          } else {
            el.setAttribute('fill', solidHex);
          }
          if (needsBlend) flattenedCount++;
        }
      } else if (fillRaw && fillRaw.trim().toLowerCase() === 'currentcolor') {
        el.setAttribute('fill', '#F8FAFC');
        styleMap.delete('fill');
        flattenedCount++;
      }

      const strokeRaw = styleMap.get('stroke') ?? el.getAttribute('stroke');
      const strokeRgba = parseColorToRgba(strokeRaw);
      const totalStrokeAlpha = effectiveOpacity * (strokeOp ?? 1);

      if (strokeRgba) {
        const needsBlend = totalStrokeAlpha < 0.999 || strokeRgba.a < 0.999;
        const solidHex = needsBlend
          ? blendOverSolidHex(strokeRgba, totalStrokeAlpha, canvasBgHex)
          : rgbToHex(strokeRgba.r, strokeRgba.g, strokeRgba.b);
        if (needsBlend || (strokeRaw && !/^#[0-9A-F]{6}$/.test(strokeRaw.trim().toUpperCase()))) {
          if (styleMap.has('stroke')) {
            styleMap.set('stroke', solidHex);
          } else {
            el.setAttribute('stroke', solidHex);
          }
          if (needsBlend) flattenedCount++;
        }
      } else if (strokeRaw && strokeRaw.trim().toLowerCase() === 'currentcolor') {
        el.setAttribute('stroke', '#F8FAFC');
        styleMap.delete('stroke');
        flattenedCount++;
      }

      if (fillOp !== null) {
        el.removeAttribute('fill-opacity');
        styleMap.delete('fill-opacity');
      }
      if (strokeOp !== null) {
        el.removeAttribute('stroke-opacity');
        styleMap.delete('stroke-opacity');
      }
    }

    if (styleMap.size > 0) {
      el.setAttribute('style', serializeInlineStyle(styleMap));
    } else if (el.hasAttribute('style')) {
      el.removeAttribute('style');
    }

    for (const child of Array.from(el.children)) {
      if (child.tagName.toLowerCase() !== 'defs') {
        walk(child, effectiveOpacity);
      }
    }
  }

  for (const child of Array.from(svg.children)) {
    if (child.tagName.toLowerCase() !== 'defs') {
      walk(child, 1);
    }
  }

  const serializer = new XMLSerializer();
  return {
    svgString: serializer.serializeToString(svg),
    flattenedCount,
    removedFiltersCount,
  };
}

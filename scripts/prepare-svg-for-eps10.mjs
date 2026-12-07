#!/usr/bin/env node
/**
 * prepare-svg-for-eps10.mjs
 *
 * Non-destructive SVG pre-sanitizer for Adobe Illustrator EPS-10 export.
 * Reads SVGs from <inputFolder> and writes 100%-opaque, blend-mode-free,
 * filter-free EPS-10-ready copies into <inputFolder>/_eps10_ready_svg/.
 *
 * Original SVGs are NEVER modified (they stay intact for live .AI export).
 *
 * Usage:
 *   node scripts/prepare-svg-for-eps10.mjs "<inputFolder>" [--files a.svg,b.svg]
 */

import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Color & Math Helpers
// ---------------------------------------------------------------------------

function clamp255(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function parseColor(str) {
  if (!str) return null;
  const s = str.trim();
  if (s === 'none' || s === 'transparent' || s.startsWith('url(')) return null;

  // #RGB
  let m = s.match(/^#([0-9a-f]{3})$/i);
  if (m) {
    const h = m[1];
    return {
      r: parseInt(h[0] + h[0], 16),
      g: parseInt(h[1] + h[1], 16),
      b: parseInt(h[2] + h[2], 16),
      a: 1,
    };
  }
  // #RRGGBB
  m = s.match(/^#([0-9a-f]{6})$/i);
  if (m) {
    const h = m[1];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  // #RRGGBBAA
  m = s.match(/^#([0-9a-f]{8})$/i);
  if (m) {
    const h = m[1];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: parseInt(h.slice(6, 8), 16) / 255,
    };
  }
  // rgb(r, g, b)
  m = s.match(/^rgb\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i);
  if (m) {
    return { r: +m[1], g: +m[2], b: +m[3], a: 1 };
  }
  // rgba(r, g, b, a)
  m = s.match(/^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i);
  if (m) {
    return { r: +m[1], g: +m[2], b: +m[3], a: +m[4] };
  }
  const named = {
    white: { r: 255, g: 255, b: 255, a: 1 },
    black: { r: 0, g: 0, b: 0, a: 1 },
    red: { r: 255, g: 0, b: 0, a: 1 },
    green: { r: 0, g: 128, b: 0, a: 1 },
    blue: { r: 0, g: 0, b: 255, a: 1 },
  };
  return named[s.toLowerCase()] || null;
}

function toHex({ r, g, b }) {
  const hex = (n) => clamp255(n).toString(16).padStart(2, '0').toUpperCase();
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function lerpColor(c1, c2, t) {
  const k = Math.max(0, Math.min(1, t));
  return {
    r: c1.r + (c2.r - c1.r) * k,
    g: c1.g + (c2.g - c1.g) * k,
    b: c1.b + (c2.b - c1.b) * k,
    a: 1,
  };
}

function blendColors(bg, fg, alpha, mode = 'normal') {
  const a = Math.max(0, Math.min(1, alpha));
  let blended;
  if (mode === 'screen') {
    blended = {
      r: 255 - ((255 - bg.r) * (255 - fg.r)) / 255,
      g: 255 - ((255 - bg.g) * (255 - fg.g)) / 255,
      b: 255 - ((255 - bg.b) * (255 - fg.b)) / 255,
    };
  } else if (mode === 'multiply') {
    blended = {
      r: (bg.r * fg.r) / 255,
      g: (bg.g * fg.g) / 255,
      b: (bg.b * fg.b) / 255,
    };
  } else {
    blended = fg;
  }
  return {
    r: clamp255(bg.r + a * (blended.r - bg.r)),
    g: clamp255(bg.g + a * (blended.g - bg.g)),
    b: clamp255(bg.b + a * (blended.b - bg.b)),
    a: 1,
  };
}

// ---------------------------------------------------------------------------
// Attribute Parsing Helpers
// ---------------------------------------------------------------------------

function getAttr(attrStr, name) {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`, 'i');
  const m = attrStr.match(re);
  return m ? m[1] : null;
}

function setAttr(attrStr, name, value) {
  const re = new RegExp(`(^|\\s)${name}\\s*=\\s*"[^"]*"`, 'i');
  if (re.test(attrStr)) {
    return attrStr.replace(re, `$1${name}="${value}"`);
  }
  return `${attrStr} ${name}="${value}"`;
}

function removeAttr(attrStr, name) {
  const re = new RegExp(`\\s*${name}\\s*=\\s*"[^"]*"`, 'gi');
  return attrStr.replace(re, '');
}

function getStyleProp(styleStr, prop) {
  if (!styleStr) return null;
  const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i');
  const m = styleStr.match(re);
  return m ? m[1].trim() : null;
}

function removeStyleProp(styleStr, prop) {
  if (!styleStr) return '';
  const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:[^;]*;?`, 'gi');
  return styleStr
    .replace(re, ';')
    .replace(/^;+|;+$/g, '')
    .replace(/;{2,}/g, ';')
    .trim();
}

// ---------------------------------------------------------------------------
// Gradient & Backdrop Sampler
// ---------------------------------------------------------------------------

function parseGradients(xml) {
  const grads = new Map();
  const gradRe = /<(linearGradient|radialGradient)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = gradRe.exec(xml)) !== null) {
    const type = m[1];
    const attrs = m[2];
    const body = m[3];
    const id = getAttr(attrs, 'id');
    if (!id) continue;

    const stops = [];
    const stopRe = /<stop\b([^>]*)\/?>/gi;
    let sm;
    while ((sm = stopRe.exec(body)) !== null) {
      const sa = sm[1];
      let offsetRaw = getAttr(sa, 'offset') || '0';
      let offset = parseFloat(offsetRaw);
      if (offsetRaw.includes('%')) offset /= 100;
      if (Number.isNaN(offset)) offset = 0;

      const style = getAttr(sa, 'style') || '';
      const stopColorStr = getAttr(sa, 'stop-color') || getStyleProp(style, 'stop-color') || '#000000';
      const stopOpStr = getAttr(sa, 'stop-opacity') ?? getStyleProp(style, 'stop-opacity');
      const parsed = parseColor(stopColorStr) || { r: 0, g: 0, b: 0, a: 1 };
      const op = stopOpStr !== null ? parseFloat(stopOpStr) : parsed.a;
      stops.push({
        offset: Math.max(0, Math.min(1, offset)),
        color: { r: parsed.r, g: parsed.g, b: parsed.b, a: Number.isNaN(op) ? 1 : op },
      });
    }
    stops.sort((a, b) => a.offset - b.offset);

    grads.set(id, {
      id,
      type,
      attrs,
      body,
      x1: parseFloat(getAttr(attrs, 'x1') || '0'),
      y1: parseFloat(getAttr(attrs, 'y1') || '0'),
      x2: parseFloat(getAttr(attrs, 'x2') || '1'),
      y2: parseFloat(getAttr(attrs, 'y2') || '0'),
      cx: parseFloat(getAttr(attrs, 'cx') || '0.5'),
      cy: parseFloat(getAttr(attrs, 'cy') || '0.5'),
      r: parseFloat(getAttr(attrs, 'r') || '0.5'),
      gradientUnits: getAttr(attrs, 'gradientUnits') || 'objectBoundingBox',
      stops,
    });
  }
  return grads;
}

function sampleGradientAt(grad, x, y, bbox) {
  if (!grad || !grad.stops || grad.stops.length === 0) return null;
  let t = 0.5;
  if (grad.type === 'linearGradient') {
    let x1 = grad.x1, y1 = grad.y1, x2 = grad.x2, y2 = grad.y2;
    if (grad.gradientUnits !== 'userSpaceOnUse' && bbox) {
      x1 = bbox.x + x1 * bbox.w;
      y1 = bbox.y + y1 * bbox.h;
      x2 = bbox.x + x2 * bbox.w;
      y2 = bbox.y + y2 * bbox.h;
    }
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    if (len2 > 0.0001) {
      t = ((x - x1) * dx + (y - y1) * dy) / len2;
    }
  } else if (grad.type === 'radialGradient') {
    let cx = grad.cx, cy = grad.cy, r = grad.r;
    if (grad.gradientUnits !== 'userSpaceOnUse' && bbox) {
      cx = bbox.x + cx * bbox.w;
      cy = bbox.y + cy * bbox.h;
      r = r * Math.max(bbox.w, bbox.h);
    }
    if (r > 0.0001) {
      t = Math.hypot(x - cx, y - cy) / r;
    }
  }
  t = Math.max(0, Math.min(1, t));

  const stops = grad.stops;
  if (t <= stops[0].offset) return stops[0].color;
  if (t >= stops[stops.length - 1].offset) return stops[stops.length - 1].color;
  for (let i = 0; i < stops.length - 1; i++) {
    const s0 = stops[i];
    const s1 = stops[i + 1];
    if (t >= s0.offset && t <= s1.offset) {
      const span = s1.offset - s0.offset;
      const localT = span > 0 ? (t - s0.offset) / span : 0;
      return lerpColor(s0.color, s1.color, localT);
    }
  }
  return stops[0].color;
}

function buildBackdropSampler(xml, grads, viewBox) {
  const [vbX, vbY, vbW, vbH] = viewBox;
  const layers = [];

  // Collect large <rect> elements (likely sky / wall / counter / ground)
  const rectRe = /<rect\b([^>]*)\/?>/gi;
  let m;
  while ((m = rectRe.exec(xml)) !== null) {
    const attrs = m[1];
    const x = parseFloat(getAttr(attrs, 'x') || '0');
    const y = parseFloat(getAttr(attrs, 'y') || '0');
    const w = parseFloat(getAttr(attrs, 'width') || '0');
    const h = parseFloat(getAttr(attrs, 'height') || '0');
    const fill = getAttr(attrs, 'fill');
    const op = parseFloat(getAttr(attrs, 'opacity') || '1');
    if (!fill || fill === 'none' || op < 0.99) continue;
    // Consider rects that cover at least 20% of canvas width and 40pt height
    if (w >= vbW * 0.2 && h >= 40) {
      layers.push({ x, y, w, h, fill });
    }
  }

  return function sampleBackdrop(x, y) {
    // Search from last (topmost) matching background rect to first
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i];
      if (x >= l.x && x <= l.x + l.w && y >= l.y && y <= l.y + l.h) {
        const urlMatch = l.fill.match(/^url\(#([^)]+)\)$/);
        if (urlMatch && grads.has(urlMatch[1])) {
          const c = sampleGradientAt(grads.get(urlMatch[1]), x, y, l);
          if (c) return c;
        }
        const solid = parseColor(l.fill);
        if (solid) return solid;
      }
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
}

function estimateElementCenter(tag, attrs, viewBox) {
  const [vbX, vbY, vbW, vbH] = viewBox;
  const cx = getAttr(attrs, 'cx');
  const cy = getAttr(attrs, 'cy');
  if (cx !== null && cy !== null) return { x: parseFloat(cx), y: parseFloat(cy) };

  const x = getAttr(attrs, 'x');
  const y = getAttr(attrs, 'y');
  const w = getAttr(attrs, 'width');
  const h = getAttr(attrs, 'height');
  if (x !== null && y !== null) {
    return {
      x: parseFloat(x) + (w ? parseFloat(w) / 2 : 0),
      y: parseFloat(y) + (h ? parseFloat(h) / 2 : 0),
    };
  }

  const pts = getAttr(attrs, 'points');
  if (pts) {
    const nums = pts.trim().split(/[\s,]+/).map(Number).filter((n) => !Number.isNaN(n));
    if (nums.length >= 2) {
      let sx = 0, sy = 0, cnt = 0;
      for (let i = 0; i + 1 < nums.length; i += 2) {
        sx += nums[i];
        sy += nums[i + 1];
        cnt++;
      }
      if (cnt > 0) return { x: sx / cnt, y: sy / cnt };
    }
  }

  const d = getAttr(attrs, 'd');
  if (d) {
    const nums = d.match(/-?\d+(?:\.\d+)?/g);
    if (nums && nums.length >= 2) {
      let sx = 0, sy = 0, cnt = 0;
      const limit = Math.min(nums.length, 40);
      for (let i = 0; i + 1 < limit; i += 2) {
        const nx = parseFloat(nums[i]);
        const ny = parseFloat(nums[i + 1]);
        if (nx >= vbX - 500 && nx <= vbX + vbW + 500 && ny >= vbY - 500 && ny <= vbY + vbH + 500) {
          sx += nx;
          sy += ny;
          cnt++;
        }
      }
      if (cnt > 0) return { x: sx / cnt, y: sy / cnt };
    }
  }

  return { x: vbX + vbW / 2, y: vbY + vbH / 2 };
}

// ---------------------------------------------------------------------------
// Core SVG Sanitizer
// ---------------------------------------------------------------------------

function sanitizeSvg(rawXml) {
  const stats = {
    filtersRemoved: 0,
    filterAttrsRemoved: 0,
    blendModesRemoved: 0,
    blendIdsRenamed: 0,
    stopOpacitiesFlattened: 0,
    elementOpacitiesFlattened: 0,
    clonedGradients: 0,
    imagesRemoved: 0,
    textTagsFound: 0,
  };

  let xml = rawXml;

  // Extract viewBox
  const svgTagMatch = xml.match(/<svg\b([^>]*)>/i);
  let viewBox = [0, 0, 5334, 3000];
  if (svgTagMatch) {
    const vbStr = getAttr(svgTagMatch[1], 'viewBox');
    if (vbStr) {
      const parts = vbStr.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts.every((n) => !Number.isNaN(n))) {
        viewBox = parts;
      }
    }
  }

  // 1. Remove <filter>...</filter> and <filter .../>
  xml = xml.replace(/<filter\b[\s\S]*?<\/filter>/gi, () => {
    stats.filtersRemoved++;
    return '';
  });
  xml = xml.replace(/<filter\b[^>]*\/>/gi, () => {
    stats.filtersRemoved++;
    return '';
  });

  // Remove <image ...> tags
  xml = xml.replace(/<image\b[\s\S]*?<\/image>/gi, () => {
    stats.imagesRemoved++;
    return '';
  });
  xml = xml.replace(/<image\b[^>]*\/>/gi, () => {
    stats.imagesRemoved++;
    return '';
  });

  // Count <text> tags for reporting
  const textMatches = xml.match(/<text\b[^>]*>/gi);
  stats.textTagsFound = textMatches ? textMatches.length : 0;

  // Remove filter="url(#...)" attributes
  xml = xml.replace(/\s+filter\s*=\s*"[^"]*"/gi, () => {
    stats.filterAttrsRemoved++;
    return '';
  });

  // Parse gradients & build backdrop sampler before modifying fills
  const grads = parseGradients(xml);
  const sampleBackdrop = buildBackdropSampler(xml, grads, viewBox);
  const extraGrads = [];
  let cloneCounter = 0;

  function createBakedGradient(baseGradId, center, opacity, blendMode) {
    const base = grads.get(baseGradId);
    if (!base) return null;
    const bg = sampleBackdrop(center.x, center.y);
    const newId = `${baseGradId.replace(/_(Screen|Multiply|Overlay|SoftLight|ColorDodge|Darken|Lighten)$/i, '')}_eps10_${++cloneCounter}`;
    let newAttrs = setAttr(base.attrs, 'id', newId);

    const newBody = base.body.replace(/<stop\b([^>]*)\/?>/gi, (full, sa) => {
      let sAttrs = sa;
      const style = getAttr(sAttrs, 'style') || '';
      const scStr = getAttr(sAttrs, 'stop-color') || getStyleProp(style, 'stop-color') || '#000000';
      const soStr = getAttr(sAttrs, 'stop-opacity') ?? getStyleProp(style, 'stop-opacity');
      const parsed = parseColor(scStr) || { r: 0, g: 0, b: 0, a: 1 };
      const stopAlpha = (soStr !== null ? parseFloat(soStr) : parsed.a) * opacity;
      const baked = blendColors(bg, parsed, Number.isNaN(stopAlpha) ? opacity : stopAlpha, blendMode);

      sAttrs = setAttr(sAttrs, 'stop-color', toHex(baked));
      sAttrs = removeAttr(sAttrs, 'stop-opacity');
      if (style) {
        let cleanStyle = removeStyleProp(style, 'stop-color');
        cleanStyle = removeStyleProp(cleanStyle, 'stop-opacity');
        sAttrs = cleanStyle ? setAttr(sAttrs, 'style', cleanStyle) : removeAttr(sAttrs, 'style');
      }
      return `<stop${sAttrs}/>`;
    });

    extraGrads.push(`<${base.type}${newAttrs}>${newBody}</${base.type}>`);
    stats.clonedGradients++;
    return newId;
  }

  // 2. Flatten any <stop> with stop-opacity < 1 or rgba() in existing <defs> gradients
  xml = xml.replace(/<(linearGradient|radialGradient)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (full, gTag, gAttrs, gBody) => {
    const gid = getAttr(gAttrs, 'id') || '';
    let blendMode = 'normal';
    if (/_(Screen|ColorDodge|Lighten)$/i.test(gid)) blendMode = 'screen';
    else if (/_(Multiply|Darken)$/i.test(gid)) blendMode = 'multiply';

    // Determine sample point from gradient cx/cy or center of viewBox
    let sx = viewBox[0] + viewBox[2] / 2;
    let sy = viewBox[1] + viewBox[3] / 2;
    if (getAttr(gAttrs, 'gradientUnits') === 'userSpaceOnUse') {
      const cx = parseFloat(getAttr(gAttrs, 'cx') || '');
      const cy = parseFloat(getAttr(gAttrs, 'cy') || '');
      if (!Number.isNaN(cx) && !Number.isNaN(cy)) {
        sx = cx;
        sy = cy;
      }
    }
    const bg = sampleBackdrop(sx, sy);

    const newBody = gBody.replace(/<stop\b([^>]*)\/?>/gi, (sFull, sa) => {
      let sAttrs = sa;
      const style = getAttr(sAttrs, 'style') || '';
      const scStr = getAttr(sAttrs, 'stop-color') || getStyleProp(style, 'stop-color') || '#000000';
      const soStr = getAttr(sAttrs, 'stop-opacity') ?? getStyleProp(style, 'stop-opacity');
      const parsed = parseColor(scStr);
      const stopOp = soStr !== null ? parseFloat(soStr) : (parsed ? parsed.a : 1);

      if ((parsed && parsed.a < 0.999) || stopOp < 0.999) {
        stats.stopOpacitiesFlattened++;
        const baked = blendColors(bg, parsed || { r: 0, g: 0, b: 0 }, stopOp, blendMode);
        sAttrs = setAttr(sAttrs, 'stop-color', toHex(baked));
        sAttrs = removeAttr(sAttrs, 'stop-opacity');
        if (style) {
          let cleanStyle = removeStyleProp(style, 'stop-color');
          cleanStyle = removeStyleProp(cleanStyle, 'stop-opacity');
          sAttrs = cleanStyle ? setAttr(sAttrs, 'style', cleanStyle) : removeAttr(sAttrs, 'style');
        }
        return `<stop${sAttrs}/>`;
      }
      return sFull;
    });

    return `<${gTag}${gAttrs}>${newBody}</${gTag}>`;
  });

  // 3. Process <g> groups & shape elements for mix-blend-mode, opacity, fill-opacity, stroke-opacity
  // Track group stack for inherited fill/opacity/blend-mode when needed
  const tokenRe = /(<\/g\s*>)|(<(g|path|rect|circle|ellipse|polygon|polyline|line)\b([^>]*?)(\/?)>)/gi;
  const out = [];
  let lastIndex = 0;
  const groupStack = [];
  let match;

  while ((match = tokenRe.exec(xml)) !== null) {
    out.push(xml.slice(lastIndex, match.index));
    lastIndex = tokenRe.lastIndex;

    if (match[1]) {
      // Closing </g>
      groupStack.pop();
      out.push(match[1]);
      continue;
    }

    const tag = match[3].toLowerCase();
    let attrs = match[4];
    const selfClose = match[5];

    const style = getAttr(attrs, 'style') || '';
    const mixBlend = getStyleProp(style, 'mix-blend-mode');
    const styleOp = getStyleProp(style, 'opacity');
    const styleFillOp = getStyleProp(style, 'fill-opacity');
    const styleStrokeOp = getStyleProp(style, 'stroke-opacity');
    const styleFilter = getStyleProp(style, 'filter');

    let cleanStyle = style;
    if (mixBlend) {
      cleanStyle = removeStyleProp(cleanStyle, 'mix-blend-mode');
      stats.blendModesRemoved++;
    }
    if (styleFilter) {
      cleanStyle = removeStyleProp(cleanStyle, 'filter');
      stats.filterAttrsRemoved++;
    }
    if (styleOp) cleanStyle = removeStyleProp(cleanStyle, 'opacity');
    if (styleFillOp) cleanStyle = removeStyleProp(cleanStyle, 'fill-opacity');
    if (styleStrokeOp) cleanStyle = removeStyleProp(cleanStyle, 'stroke-opacity');

    if (style) {
      attrs = cleanStyle ? setAttr(attrs, 'style', cleanStyle) : removeAttr(attrs, 'style');
    }

    const idAttr = getAttr(attrs, 'id');
    let idBlend = 'normal';
    if (idAttr && /_(Screen|Multiply|Overlay|SoftLight|ColorDodge|Darken|Lighten)$/i.test(idAttr)) {
      if (/_(Screen|ColorDodge|Lighten)$/i.test(idAttr)) idBlend = 'screen';
      else if (/_(Multiply|Darken)$/i.test(idAttr)) idBlend = 'multiply';
      const strippedId = idAttr.replace(/_(Screen|Multiply|Overlay|SoftLight|ColorDodge|Darken|Lighten)$/i, '');
      attrs = setAttr(attrs, 'id', strippedId);
      stats.blendIdsRenamed++;
    }

    let blendMode = 'normal';
    if (mixBlend) {
      const mb = mixBlend.toLowerCase();
      if (mb === 'screen' || mb === 'color-dodge' || mb === 'lighten') blendMode = 'screen';
      else if (mb === 'multiply' || mb === 'darken') blendMode = 'multiply';
    } else if (idBlend !== 'normal') {
      blendMode = idBlend;
    }

    const opRaw = getAttr(attrs, 'opacity') ?? styleOp;
    const fillOpRaw = getAttr(attrs, 'fill-opacity') ?? styleFillOp;
    const strokeOpRaw = getAttr(attrs, 'stroke-opacity') ?? styleStrokeOp;

    const op = opRaw !== null ? parseFloat(opRaw) : 1;
    const fillOp = fillOpRaw !== null ? parseFloat(fillOpRaw) : 1;
    const strokeOp = strokeOpRaw !== null ? parseFloat(strokeOpRaw) : 1;

    // Remove opacity attributes so Illustrator never triggers transparency flattener
    if (opRaw !== null) attrs = removeAttr(attrs, 'opacity');
    if (fillOpRaw !== null) attrs = removeAttr(attrs, 'fill-opacity');
    if (strokeOpRaw !== null) attrs = removeAttr(attrs, 'stroke-opacity');

    const parentCtx = groupStack.length > 0 ? groupStack[groupStack.length - 1] : { opacity: 1, blendMode: 'normal', fill: null };
    const effectiveOp = op * parentCtx.opacity;
    const effectiveBlend = blendMode !== 'normal' ? blendMode : parentCtx.blendMode;

    if (tag === 'g') {
      let gFill = getAttr(attrs, 'fill');
      const gHasOpacity = op < 0.999 || fillOp < 0.999 || blendMode !== 'normal';

      if (gFill && gFill !== 'none' && !gFill.startsWith('url(') && (effectiveOp * fillOp < 0.999 || effectiveBlend !== 'normal')) {
        const parsed = parseColor(gFill);
        if (parsed) {
          const bg = sampleBackdrop(viewBox[0] + viewBox[2] / 2, viewBox[1] + viewBox[3] / 2);
          const baked = blendColors(bg, parsed, effectiveOp * fillOp, effectiveBlend);
          attrs = setAttr(attrs, 'fill', toHex(baked));
          stats.elementOpacitiesFlattened++;
          // Baked into group fill; children inherit opaque fill and opacity=1
          groupStack.push({ opacity: 1, blendMode: 'normal', fill: toHex(baked) });
        } else {
          groupStack.push({ opacity: effectiveOp, blendMode: effectiveBlend, fill: gFill });
        }
      } else {
        if (gHasOpacity && !gFill) {
          // Propagate opacity/blend to child shapes
          groupStack.push({ opacity: effectiveOp, blendMode: effectiveBlend, fill: parentCtx.fill });
        } else {
          groupStack.push({ opacity: effectiveOp, blendMode: effectiveBlend, fill: gFill || parentCtx.fill });
        }
      }
      out.push(`<g${attrs}${selfClose}>`);
      continue;
    }

    // Shape element
    const effFillAlpha = effectiveOp * fillOp;
    const effStrokeAlpha = effectiveOp * strokeOp;
    let fill = getAttr(attrs, 'fill');
    let stroke = getAttr(attrs, 'stroke');

    const needsFillBake = effFillAlpha < 0.999 || effectiveBlend !== 'normal';
    const needsStrokeBake = effStrokeAlpha < 0.999 || effectiveBlend !== 'normal';

    const center = (needsFillBake || needsStrokeBake)
      ? estimateElementCenter(tag, attrs, viewBox)
      : null;

    if (needsFillBake && fill !== 'none') {
      const resolvedFill = fill || parentCtx.fill;
      if (resolvedFill && resolvedFill.startsWith('url(#')) {
        const refId = resolvedFill.slice(5, -1);
        const newGradId = createBakedGradient(refId, center, effFillAlpha, effectiveBlend);
        if (newGradId) {
          attrs = setAttr(attrs, 'fill', `url(#${newGradId})`);
          stats.elementOpacitiesFlattened++;
        }
      } else if (resolvedFill) {
        const parsed = parseColor(resolvedFill);
        if (parsed) {
          const bg = sampleBackdrop(center.x, center.y);
          const baked = blendColors(bg, parsed, effFillAlpha * parsed.a, effectiveBlend);
          attrs = setAttr(attrs, 'fill', toHex(baked));
          stats.elementOpacitiesFlattened++;
        }
      }
    }

    if (needsStrokeBake && stroke && stroke !== 'none') {
      if (stroke.startsWith('url(#')) {
        const refId = stroke.slice(5, -1);
        const newGradId = createBakedGradient(refId, center, effStrokeAlpha, effectiveBlend);
        if (newGradId) {
          attrs = setAttr(attrs, 'stroke', `url(#${newGradId})`);
          stats.elementOpacitiesFlattened++;
        }
      } else {
        const parsed = parseColor(stroke);
        if (parsed) {
          const bg = sampleBackdrop(center.x, center.y);
          const baked = blendColors(bg, parsed, effStrokeAlpha * parsed.a, effectiveBlend);
          attrs = setAttr(attrs, 'stroke', toHex(baked));
          stats.elementOpacitiesFlattened++;
        }
      }
    }

    out.push(`<${tag}${attrs}${selfClose}>`);
  }

  out.push(xml.slice(lastIndex));
  let result = out.join('');

  // Insert cloned baked gradients into <defs> (or create <defs> right after <svg...>)
  if (extraGrads.length > 0) {
    const extraBlock = extraGrads.join('');
    if (/<\/defs>/i.test(result)) {
      result = result.replace(/<\/defs>/i, `${extraBlock}</defs>`);
    } else {
      result = result.replace(/(<svg\b[^>]*>)/i, `$1<defs>${extraBlock}</defs>`);
    }
  }

  // Strip _Screen / _Multiply suffixes from gradient IDs & url(#...) references
  const renamedGradIds = new Map();
  result = result.replace(/(<(?:linearGradient|radialGradient)\b[^>]*\bid=")([^"]*_(?:Screen|Multiply|Overlay|SoftLight|ColorDodge|Darken|Lighten))(")/gi,
    (m, p1, oldId, p3) => {
      const newId = oldId.replace(/_(Screen|Multiply|Overlay|SoftLight|ColorDodge|Darken|Lighten)$/i, '');
      renamedGradIds.set(oldId, newId);
      stats.blendIdsRenamed++;
      return `${p1}${newId}${p3}`;
    }
  );
  if (renamedGradIds.size > 0) {
    result = result.replace(/url\(#([^)]+)\)/g, (m, refId) => {
      return renamedGradIds.has(refId) ? `url(#${renamedGradIds.get(refId)})` : m;
    });
  }

  return { svg: result, stats };
}

// ---------------------------------------------------------------------------
// CLI Entry Point
// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: node scripts/prepare-svg-for-eps10.mjs <inputFolder> [--files a.svg,b.svg]');
    process.exit(1);
  }

  const inputDir = path.resolve(args[0]);
  if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) {
    console.error(`Input folder not found: ${inputDir}`);
    process.exit(1);
  }

  let filterFiles = null;
  const filesIdx = args.indexOf('--files');
  if (filesIdx !== -1 && args[filesIdx + 1]) {
    filterFiles = new Set(args[filesIdx + 1].split(',').map((s) => s.trim()).filter(Boolean));
  }

  const outDir = path.join(inputDir, '_eps10_ready_svg');
  fs.mkdirSync(outDir, { recursive: true });

  const entries = fs.readdirSync(inputDir).filter((f) => {
    if (!f.toLowerCase().endsWith('.svg')) return false;
    if (filterFiles && !filterFiles.has(f)) return false;
    return true;
  });

  if (entries.length === 0) {
    console.log('No matching .svg files found.');
    return;
  }

  console.log(`Sanitizing ${entries.length} SVG(s) -> ${outDir}\n`);
  for (const file of entries) {
    const srcPath = path.join(inputDir, file);
    const dstPath = path.join(outDir, file);
    const raw = fs.readFileSync(srcPath, 'utf8');
    const { svg, stats } = sanitizeSvg(raw);
    fs.writeFileSync(dstPath, svg, 'utf8');

    console.log(`[OK] ${file}`);
    console.log(
      `     filters=${stats.filtersRemoved} filterAttrs=${stats.filterAttrsRemoved} ` +
      `blendModes=${stats.blendModesRemoved} blendIDs=${stats.blendIdsRenamed} ` +
      `stopOps=${stats.stopOpacitiesFlattened} elemOps=${stats.elementOpacitiesFlattened} ` +
      `bakedGrads=${stats.clonedGradients} imagesRemoved=${stats.imagesRemoved} textTags=${stats.textTagsFound}`
    );
  }
}

main();

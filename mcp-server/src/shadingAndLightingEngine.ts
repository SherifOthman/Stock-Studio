import {
  buildPathElement,
  clipPaperItemToBoundary,
  escapeXmlAttr,
  extractPrimarySvgStyle,
  GeometryBBox,
  GeometryPathInput,
  GeometryStyleOptions,
  getHeadlessDomConstructors,
  importInputToPathItems,
  rectToBBox,
  roundCoord,
  unitePathItems,
  withPaperScope,
} from './geometryEngine.js';

// =========================================================================
// 1. Perceptual OKLab Color Math (Zero Dependencies, Strictly 100% Opaque)
// =========================================================================

export interface RgbTuple {
  r: number;
  g: number;
  b: number;
}

export interface OklabTuple {
  L: number;
  a: number;
  b: number;
}

export function parseHexColorStrict(raw?: string | null): RgbTuple | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const hex = trimmed.replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    return {
      r: parseInt(hex[0] + hex[0], 16),
      g: parseInt(hex[1] + hex[1], 16),
      b: parseInt(hex[2] + hex[2], 16),
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    };
  }
  if (/^[0-9a-fA-F]{8}$/.test(hex)) {
    // Strip alpha channel cleanly for strict 100% opaque EPS-10 output
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    };
  }
  const rgbMatch = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*[\d.]+)?\s*\)$/i
  );
  if (rgbMatch) {
    return {
      r: Math.max(0, Math.min(255, Math.round(parseFloat(rgbMatch[1])))),
      g: Math.max(0, Math.min(255, Math.round(parseFloat(rgbMatch[2])))),
      b: Math.max(0, Math.min(255, Math.round(parseFloat(rgbMatch[3])))),
    };
  }
  return null;
}

export function rgbToHexUpper(r: number, g: number, b: number): string {
  const ch = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `#${ch(r)}${ch(g)}${ch(b)}`;
}

function srgbChannelToLinear(c8: number): number {
  const c = Math.max(0, Math.min(1, c8 / 255));
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearChannelToSrgb(cLin: number): number {
  const c = Math.max(0, Math.min(1, cLin));
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(s * 255)));
}

export function srgbToOklab(rgb: RgbTuple): OklabTuple {
  const r = srgbChannelToLinear(rgb.r);
  const g = srgbChannelToLinear(rgb.g);
  const b = srgbChannelToLinear(rgb.b);

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(Math.max(0, l));
  const m_ = Math.cbrt(Math.max(0, m));
  const s_ = Math.cbrt(Math.max(0, s));

  return {
    L: 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  };
}

export function oklabToSrgb(lab: OklabTuple): RgbTuple {
  const l_ = lab.L + 0.3963377774 * lab.a + 0.2158037573 * lab.b;
  const m_ = lab.L - 0.1055613458 * lab.a - 0.0638541728 * lab.b;
  const s_ = lab.L - 0.0894841775 * lab.a - 1.291485548 * lab.b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return {
    r: linearChannelToSrgb(rLin),
    g: linearChannelToSrgb(gLin),
    b: linearChannelToSrgb(bLin),
  };
}

export function mixOklabHex(hexA: string, hexB: string, t: number): string {
  const aRgb = parseHexColorStrict(hexA);
  const bRgb = parseHexColorStrict(hexB);
  if (!aRgb || !bRgb) return t < 0.5 ? hexA : hexB;
  const u = Math.max(0, Math.min(1, t));
  const labA = srgbToOklab(aRgb);
  const labB = srgbToOklab(bRgb);
  const mixed = oklabToSrgb({
    L: labA.L + (labB.L - labA.L) * u,
    a: labA.a + (labB.a - labA.a) * u,
    b: labA.b + (labB.b - labA.b) * u,
  });
  return rgbToHexUpper(mixed.r, mixed.g, mixed.b);
}

/**
 * Samples an ordered array of `#RRGGBB` color stops (`>= 2`) in perceptual OKLab space at `t ∈ [0, 1]`.
 */
export function sampleOklabRamp(stops: string[], t: number): string {
  if (!stops || stops.length === 0) return '#64748B';
  if (stops.length === 1) {
    const p = parseHexColorStrict(stops[0]);
    return p ? rgbToHexUpper(p.r, p.g, p.b) : stops[0];
  }
  const u = Math.max(0, Math.min(1, t));
  const scaled = u * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const localT = scaled - idx;
  return mixOklabHex(stops[idx], stops[idx + 1], localT);
}

/**
 * Shifts a base `#RRGGBB` color in OKLab lightness (`deltaL`) while pulling chroma smoothly
 * toward a lighting temperature color (`targetHex`, `pull ∈ [0, 1]`) — avoiding muddy grey shadows.
 */
export function shiftOklabTemperature(
  baseHex: string,
  deltaL: number,
  targetHex?: string,
  pull = 0
): string {
  const baseRgb = parseHexColorStrict(baseHex);
  if (!baseRgb) return baseHex;
  const baseLab = srgbToOklab(baseRgb);
  const targetRgb = targetHex ? parseHexColorStrict(targetHex) : null;
  const clampedPull = Math.max(0, Math.min(0.85, pull));

  let nextL = Math.max(0.04, Math.min(0.985, baseLab.L + deltaL));
  let nextA = baseLab.a;
  let nextB = baseLab.b;

  if (targetRgb && clampedPull > 0.001) {
    const targetLab = srgbToOklab(targetRgb);
    nextL = Math.max(
      0.04,
      Math.min(0.985, nextL * (1 - clampedPull * 0.35) + targetLab.L * (clampedPull * 0.35))
    );
    nextA = baseLab.a * (1 - clampedPull) + targetLab.a * clampedPull;
    nextB = baseLab.b * (1 - clampedPull) + targetLab.b * clampedPull;
  }

  const out = oklabToSrgb({ L: nextL, a: nextA, b: nextB });
  return rgbToHexUpper(out.r, out.g, out.b);
}

// =========================================================================
// 2. Temperature-Shifted Material Lighting Mood Engine (Phase 2A)
// =========================================================================

export type LightingMoodPreset =
  | 'golden-hour'
  | 'cool-daylight'
  | 'overcast'
  | 'studio-warm'
  | 'moonlight';

export interface LightingMoodCustom {
  keyLightHex: string;
  ambientShadowHex: string;
  bounceHex?: string;
  /** Chromatic temperature shift strength in [0.15..1.0] (default 0.65). */
  intensity?: number;
}

export type LightingMoodInput = LightingMoodPreset | LightingMoodCustom;

export interface ResolvedLightingMood {
  keyLightHex: string;
  ambientShadowHex: string;
  bounceHex: string;
  intensity: number;
}

const LIGHTING_MOOD_PRESETS: Record<LightingMoodPreset, ResolvedLightingMood> = {
  'golden-hour': {
    keyLightHex: '#FFF1C2',
    ambientShadowHex: '#353C6B',
    bounceHex: '#D88C6A',
    intensity: 0.72,
  },
  'cool-daylight': {
    keyLightHex: '#F4FAFF',
    ambientShadowHex: '#2B4263',
    bounceHex: '#8FB2D9',
    intensity: 0.6,
  },
  overcast: {
    keyLightHex: '#EEF2F7',
    ambientShadowHex: '#475569',
    bounceHex: '#94A3B8',
    intensity: 0.45,
  },
  'studio-warm': {
    keyLightHex: '#FFF6E5',
    ambientShadowHex: '#3B2F4A',
    bounceHex: '#C7A089',
    intensity: 0.6,
  },
  moonlight: {
    keyLightHex: '#CFE8FF',
    ambientShadowHex: '#131C3A',
    bounceHex: '#3B5C8C',
    intensity: 0.78,
  },
};

export function resolveLightingMood(mood?: LightingMoodInput | null): ResolvedLightingMood | null {
  if (!mood) return null;
  if (typeof mood === 'string') {
    return LIGHTING_MOOD_PRESETS[mood] ?? null;
  }
  const keyRgb = parseHexColorStrict(mood.keyLightHex);
  const shRgb = parseHexColorStrict(mood.ambientShadowHex);
  if (!keyRgb || !shRgb) return null;
  const bounceRgb = mood.bounceHex ? parseHexColorStrict(mood.bounceHex) : null;
  const bounceHex = bounceRgb
    ? rgbToHexUpper(bounceRgb.r, bounceRgb.g, bounceRgb.b)
    : mixOklabHex(mood.keyLightHex, mood.ambientShadowHex, 0.55);
  return {
    keyLightHex: rgbToHexUpper(keyRgb.r, keyRgb.g, keyRgb.b),
    ambientShadowHex: rgbToHexUpper(shRgb.r, shRgb.g, shRgb.b),
    bounceHex,
    intensity: Math.max(0.15, Math.min(1.0, mood.intensity ?? 0.65)),
  };
}

export interface TemperatureRampStop {
  offset: number;
  color: string;
}

export interface TemperatureMaterialPalette {
  bodyStops: TemperatureRampStop[];
  rimStops: TemperatureRampStop[];
  cavityColor: string;
  specularColor: string;
  rimRingColor: string;
}

/**
 * Generates temperature-shifted warm-key / cool-shadow / reflected-bounce cylindrical stops
 * for `revolve_profile` and `wrap_to_cylinder(applyCylindricalShading: true)`.
 */
export function buildTemperatureCylindricalPalette(params: {
  baseColor: string;
  material?: 'ceramic' | 'brass' | 'wood' | 'glass';
  mood: ResolvedLightingMood;
}): TemperatureMaterialPalette {
  const { baseColor, mood } = params;
  const material = params.material ?? 'ceramic';
  const k = mood.intensity;

  if (material === 'brass') {
    return {
      bodyStops: [
        { offset: 0, color: shiftOklabTemperature(baseColor, -0.06, mood.ambientShadowHex, 0.22 * k) },
        { offset: 20, color: shiftOklabTemperature(baseColor, 0.24, mood.keyLightHex, 0.62 * k) },
        { offset: 44, color: shiftOklabTemperature(baseColor, 0.02, mood.keyLightHex, 0.18 * k) },
        { offset: 74, color: shiftOklabTemperature(baseColor, -0.22, mood.ambientShadowHex, 0.52 * k) },
        { offset: 91, color: shiftOklabTemperature(baseColor, -0.06, mood.bounceHex, 0.48 * k) },
        { offset: 100, color: shiftOklabTemperature(baseColor, -0.28, mood.ambientShadowHex, 0.6 * k) },
      ],
      rimStops: [
        { offset: 0, color: shiftOklabTemperature(baseColor, -0.26, mood.ambientShadowHex, 0.56 * k) },
        { offset: 54, color: shiftOklabTemperature(baseColor, -0.08, mood.ambientShadowHex, 0.24 * k) },
        { offset: 100, color: shiftOklabTemperature(baseColor, 0.2, mood.keyLightHex, 0.52 * k) },
      ],
      cavityColor: shiftOklabTemperature(baseColor, -0.32, mood.ambientShadowHex, 0.65 * k),
      specularColor: shiftOklabTemperature(baseColor, 0.34, mood.keyLightHex, 0.78 * k),
      rimRingColor: shiftOklabTemperature(baseColor, 0.22, mood.keyLightHex, 0.58 * k),
    };
  }

  if (material === 'wood') {
    return {
      bodyStops: [
        { offset: 0, color: shiftOklabTemperature(baseColor, -0.04, mood.ambientShadowHex, 0.16 * k) },
        { offset: 24, color: shiftOklabTemperature(baseColor, 0.11, mood.keyLightHex, 0.36 * k) },
        { offset: 50, color: baseColor },
        { offset: 78, color: shiftOklabTemperature(baseColor, -0.15, mood.ambientShadowHex, 0.44 * k) },
        { offset: 93, color: shiftOklabTemperature(baseColor, -0.11, mood.bounceHex, 0.36 * k) },
        { offset: 100, color: shiftOklabTemperature(baseColor, -0.2, mood.ambientShadowHex, 0.52 * k) },
      ],
      rimStops: [
        { offset: 0, color: shiftOklabTemperature(baseColor, -0.2, mood.ambientShadowHex, 0.5 * k) },
        { offset: 58, color: shiftOklabTemperature(baseColor, -0.06, mood.ambientShadowHex, 0.22 * k) },
        { offset: 100, color: shiftOklabTemperature(baseColor, 0.12, mood.keyLightHex, 0.36 * k) },
      ],
      cavityColor: shiftOklabTemperature(baseColor, -0.26, mood.ambientShadowHex, 0.58 * k),
      specularColor: shiftOklabTemperature(baseColor, 0.24, mood.keyLightHex, 0.56 * k),
      rimRingColor: shiftOklabTemperature(baseColor, 0.13, mood.keyLightHex, 0.38 * k),
    };
  }

  if (material === 'glass') {
    return {
      bodyStops: [
        { offset: 0, color: shiftOklabTemperature(baseColor, -0.06, mood.ambientShadowHex, 0.3 * k) },
        { offset: 48, color: shiftOklabTemperature(baseColor, 0.14, mood.keyLightHex, 0.42 * k) },
        { offset: 100, color: shiftOklabTemperature(baseColor, -0.11, mood.ambientShadowHex, 0.4 * k) },
      ],
      rimStops: [
        { offset: 0, color: shiftOklabTemperature(baseColor, 0.08, mood.bounceHex, 0.32 * k) },
        { offset: 100, color: shiftOklabTemperature(baseColor, 0.24, mood.keyLightHex, 0.58 * k) },
      ],
      cavityColor: shiftOklabTemperature(baseColor, -0.2, mood.ambientShadowHex, 0.5 * k),
      specularColor: shiftOklabTemperature(baseColor, 0.36, mood.keyLightHex, 0.8 * k),
      rimRingColor: shiftOklabTemperature(baseColor, 0.26, mood.keyLightHex, 0.6 * k),
    };
  }

  // ceramic / architectural limestone / stucco default
  return {
    bodyStops: [
      { offset: 0, color: shiftOklabTemperature(baseColor, -0.04, mood.keyLightHex, 0.14 * k) },
      { offset: 22, color: shiftOklabTemperature(baseColor, 0.14, mood.keyLightHex, 0.46 * k) },
      { offset: 48, color: baseColor },
      { offset: 78, color: shiftOklabTemperature(baseColor, -0.16, mood.ambientShadowHex, 0.52 * k) },
      { offset: 93, color: shiftOklabTemperature(baseColor, -0.1, mood.bounceHex, 0.42 * k) },
      { offset: 100, color: shiftOklabTemperature(baseColor, -0.21, mood.ambientShadowHex, 0.58 * k) },
    ],
    rimStops: [
      { offset: 0, color: shiftOklabTemperature(baseColor, -0.2, mood.ambientShadowHex, 0.52 * k) },
      { offset: 58, color: shiftOklabTemperature(baseColor, -0.05, mood.ambientShadowHex, 0.2 * k) },
      { offset: 100, color: shiftOklabTemperature(baseColor, 0.15, mood.keyLightHex, 0.44 * k) },
    ],
    cavityColor: shiftOklabTemperature(baseColor, -0.26, mood.ambientShadowHex, 0.6 * k),
    specularColor: shiftOklabTemperature(baseColor, 0.3, mood.keyLightHex, 0.72 * k),
    rimRingColor: shiftOklabTemperature(baseColor, 0.18, mood.keyLightHex, 0.46 * k),
  };
}

/**
 * Generates temperature-shifted face gradient stops for 2-point perspective architectural boxes.
 */
export function buildPerspectiveFaceTemperatureStops(params: {
  baseColor: string;
  role: 'left' | 'right' | 'top' | 'bottom';
  mood: ResolvedLightingMood;
  lightSide?: 'left' | 'right';
}): { startHex: string; midHex: string; endHex: string } {
  const { baseColor, role, mood } = params;
  const lightSide = params.lightSide ?? 'left';
  const k = mood.intensity;
  const isLitWall = role === lightSide;

  if (role === 'top') {
    return {
      startHex: shiftOklabTemperature(baseColor, 0.08, mood.keyLightHex, 0.42 * k),
      midHex: shiftOklabTemperature(baseColor, 0.02, mood.keyLightHex, 0.18 * k),
      endHex: shiftOklabTemperature(baseColor, -0.06, mood.ambientShadowHex, 0.25 * k),
    };
  }
  if (role === 'bottom') {
    return {
      startHex: shiftOklabTemperature(baseColor, -0.06, mood.bounceHex, 0.35 * k),
      midHex: shiftOklabTemperature(baseColor, -0.14, mood.ambientShadowHex, 0.48 * k),
      endHex: shiftOklabTemperature(baseColor, -0.22, mood.ambientShadowHex, 0.62 * k),
    };
  }
  if (isLitWall) {
    return {
      startHex: shiftOklabTemperature(baseColor, 0.09, mood.keyLightHex, 0.44 * k),
      midHex: shiftOklabTemperature(baseColor, 0.02, mood.keyLightHex, 0.18 * k),
      endHex: shiftOklabTemperature(baseColor, -0.06, mood.bounceHex, 0.32 * k),
    };
  }
  // Ambient shadowed wall: cool upper shadow + warm/bounced lower edge
  return {
    startHex: shiftOklabTemperature(baseColor, -0.05, mood.ambientShadowHex, 0.46 * k),
    midHex: shiftOklabTemperature(baseColor, -0.11, mood.ambientShadowHex, 0.56 * k),
    endHex: shiftOklabTemperature(baseColor, -0.08, mood.bounceHex, 0.36 * k),
  };
}

/**
 * Builds a strictly 100% opaque horizontal cylindrical `<linearGradient>` across `[minX, maxX]`
 * for wrapped artwork when `wrap_to_cylinder(applyCylindricalShading: true)` is enabled.
 */
export function buildCylindricalShadingGradDef(params: {
  id: string;
  baseColor: string;
  minX: number;
  maxX: number;
  midY: number;
  lightSide?: 'left' | 'right';
  mood?: ResolvedLightingMood | null;
}): string {
  const { id, baseColor, minX, maxX, midY } = params;
  const lightSide = params.lightSide ?? 'left';
  const activeMood: ResolvedLightingMood = params.mood ?? {
    keyLightHex: '#FFF8EA',
    ambientShadowHex: '#334155',
    bounceHex: '#94A3B8',
    intensity: 0.42,
  };
  const palette = buildTemperatureCylindricalPalette({
    baseColor,
    material: 'ceramic',
    mood: activeMood,
  });
  const orientedStops =
    lightSide === 'left'
      ? palette.bodyStops
      : [...palette.bodyStops]
          .map((s) => ({ ...s, offset: 100 - s.offset }))
          .sort((a, b) => a.offset - b.offset);

  const stopsMarkup = orientedStops
    .map((s) => `<stop offset="${roundCoord(s.offset)}%" stop-color="${escapeXmlAttr(s.color)}" />`)
    .join('');

  const spanX = Math.max(1, maxX - minX);
  const x1 = roundCoord(minX);
  const x2 = roundCoord(minX + spanX);
  const y = roundCoord(midY);

  return `<linearGradient id="${escapeXmlAttr(id)}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y}" x2="${x2}" y2="${y}">${stopsMarkup}</linearGradient>`;
}

// =========================================================================
// 3. EPS-10-Safe Gradient Capture & Warped Gradient Preservation (Phase 2B)
// =========================================================================

const SHAPE_TAGS_IN_ORDER = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
]);

function getAttrOrInlineStyle(el: Element, prop: string): string | undefined {
  const styleRaw = el.getAttribute('style');
  if (styleRaw) {
    const rx = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i');
    const m = styleRaw.match(rx);
    if (m && m[1]) return m[1].trim();
  }
  const attr = el.getAttribute(prop);
  if (attr !== null && attr.trim() !== '') return attr.trim();
  return undefined;
}

export function extractInlineDefsSvg(svgMarkup?: string): string {
  if (!svgMarkup) return '';
  const blocks: string[] = [];
  const rx = /<defs\b[^>]*>([\s\S]*?)<\/defs>/gi;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(svgMarkup)) !== null) {
    if (m[1]?.trim()) blocks.push(m[1].trim());
  }
  return blocks.join('\n');
}

export interface CapturedPaintRef {
  fill?: string;
  stroke?: string;
}

/**
 * Walks raw SVG markup in document order (matching `importInputToPathItems`) to capture
 * `fill="url(#...)"` and explicit paint attributes BEFORE Paper.js strips `<defs>`.
 */
export function extractRawElementPaintRefs(svgMarkup?: string): CapturedPaintRef[] {
  if (!svgMarkup || !svgMarkup.trim()) return [];
  const { DOMParser: HeadlessDOMParser } = getHeadlessDomConstructors();
  if (!HeadlessDOMParser) return [];

  const withoutDefs = svgMarkup.trim().replace(/<defs\b[^>]*>[\s\S]*?<\/defs>/gi, '');
  const wrapped = /^<svg\b/i.test(withoutDefs)
    ? withoutDefs
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000">${withoutDefs}</svg>`;

  const doc = new HeadlessDOMParser().parseFromString(wrapped, 'image/svg+xml');
  const root = doc?.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg') return [];

  const results: CapturedPaintRef[] = [];

  const walk = (el: Element, inheritedFill?: string, inheritedStroke?: string) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'defs' || tag === 'clippath' || tag === 'mask' || tag === 'title' || tag === 'desc') {
      return;
    }
    const ownFill = getAttrOrInlineStyle(el, 'fill');
    const ownStroke = getAttrOrInlineStyle(el, 'stroke');
    const fill = ownFill ?? inheritedFill;
    const stroke = ownStroke ?? inheritedStroke;

    if (SHAPE_TAGS_IN_ORDER.has(tag)) {
      results.push({ fill, stroke });
      return;
    }
    for (const child of Array.from(el.children)) {
      walk(child, fill, stroke);
    }
  };

  walk(root, undefined, undefined);
  return results;
}

function parseSvgLengthOrPercent(raw: string | null, fallbackFraction: number, span: number, origin: number, isUserSpace: boolean): number {
  if (!raw || !raw.trim()) {
    return origin + fallbackFraction * span;
  }
  const s = raw.trim();
  if (s.endsWith('%')) {
    const pct = parseFloat(s.slice(0, -1));
    if (Number.isFinite(pct)) return origin + (pct / 100) * span;
    return origin + fallbackFraction * span;
  }
  const num = parseFloat(s);
  if (!Number.isFinite(num)) return origin + fallbackFraction * span;
  if (isUserSpace) return num;
  // In objectBoundingBox units, bare numbers are fractions in [0..1]
  return origin + num * span;
}

function sanitizeGradToken(raw: string): string {
  return (
    raw
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'grad'
  );
}

/**
 * Parses a referenced `<linearGradient>` or `<radialGradient>` from `defsPoolSvg`, transforms its
 * geometric endpoints through `mapPoint`, and emits a strictly EPS-10-safe `userSpaceOnUse`
 * gradient definition:
 * - ZERO `stop-opacity < 1` (all stops normalized to opaque `#RRGGBB`)
 * - ZERO `fx` / `fy` focal offsets on `<radialGradient>`
 * - ZERO `gradientTransform` matrices (avoids Illustrator EPS-10 rasterization)
 */
export function transformGradientForWarp(params: {
  rawGradId: string;
  defsPoolSvg: string;
  shapeSourceBBox: GeometryBBox;
  mapPoint: (p: { x: number; y: number }) => { x: number; y: number };
  idPrefix: string;
  gradCache: Map<string, string>;
  defsOut: string[];
}): string | null {
  const { rawGradId, defsPoolSvg, shapeSourceBBox, mapPoint, idPrefix, gradCache, defsOut } = params;
  if (!rawGradId || !defsPoolSvg.trim()) return null;

  const { DOMParser: HeadlessDOMParser } = getHeadlessDomConstructors();
  if (!HeadlessDOMParser) return null;

  const doc = new HeadlessDOMParser().parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg"><defs>${defsPoolSvg}</defs></svg>`,
    'image/svg+xml'
  );
  const defsEl = doc?.querySelector('defs');
  if (!defsEl) return null;

  const gradById = new Map<string, Element>();
  for (const child of Array.from(defsEl.children)) {
    const id = child.getAttribute('id');
    const tag = child.tagName.toLowerCase();
    if (id && (tag === 'lineargradient' || tag === 'radialgradient')) {
      gradById.set(id, child);
    }
  }

  const gradEl = gradById.get(rawGradId);
  if (!gradEl) return null;

  // Follow href / xlink:href chains for inherited stops
  const resolveStops = (el: Element, seen = new Set<string>()): Element[] => {
    const direct = Array.from(el.children).filter((c) => c.tagName.toLowerCase() === 'stop');
    if (direct.length > 0) return direct;
    const href = (el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? '').trim();
    if (href.startsWith('#')) {
      const refId = href.slice(1);
      if (!seen.has(refId)) {
        seen.add(refId);
        const target = gradById.get(refId);
        if (target) return resolveStops(target, seen);
      }
    }
    return [];
  };

  const stops = resolveStops(gradEl);
  if (stops.length === 0) return null;

  const tag = gradEl.tagName.toLowerCase();
  const isUserSpace = (gradEl.getAttribute('gradientUnits') || '').trim().toLowerCase() === 'userspaceonuse';
  const bx = shapeSourceBBox.x;
  const by = shapeSourceBBox.y;
  const bw = Math.max(1, shapeSourceBBox.width);
  const bh = Math.max(1, shapeSourceBBox.height);

  // Deduplicate identical transformed gradients using quantized bbox key
  const cacheKey = isUserSpace
    ? `${rawGradId}|user`
    : `${rawGradId}|obb|${Math.round(bx)}_${Math.round(by)}_${Math.round(bw)}_${Math.round(bh)}`;
  const cached = gradCache.get(cacheKey);
  if (cached) return cached;

  const stopMarkup = stops
    .map((stop) => {
      const offset = (stop.getAttribute('offset') ?? '0%').trim();
      const rawColor = getAttrOrInlineStyle(stop, 'stop-color') ?? '#64748B';
      const parsed = parseHexColorStrict(rawColor);
      const safeColor = parsed ? rgbToHexUpper(parsed.r, parsed.g, parsed.b) : '#64748B';
      return `<stop offset="${escapeXmlAttr(offset)}" stop-color="${safeColor}" />`;
    })
    .join('');

  const newId = `${sanitizeGradToken(idPrefix)}_${sanitizeGradToken(rawGradId)}_${gradCache.size + 1}`;
  const spread = gradEl.getAttribute('spreadMethod');
  const spreadAttr =
    spread && /^(pad|reflect|repeat)$/i.test(spread.trim())
      ? ` spreadMethod="${escapeXmlAttr(spread.trim())}"`
      : '';

  if (tag === 'lineargradient') {
    const x1Src = parseSvgLengthOrPercent(gradEl.getAttribute('x1'), 0, bw, bx, isUserSpace);
    const y1Src = parseSvgLengthOrPercent(gradEl.getAttribute('y1'), 0, bh, by, isUserSpace);
    const x2Src = parseSvgLengthOrPercent(gradEl.getAttribute('x2'), 1, bw, bx, isUserSpace);
    const y2Src = parseSvgLengthOrPercent(gradEl.getAttribute('y2'), 0, bh, by, isUserSpace);

    const p1 = mapPoint({ x: x1Src, y: y1Src });
    const p2 = mapPoint({ x: x2Src, y: y2Src });

    defsOut.push(
      `<linearGradient id="${escapeXmlAttr(newId)}" gradientUnits="userSpaceOnUse" x1="${roundCoord(p1.x)}" y1="${roundCoord(p1.y)}" x2="${roundCoord(p2.x)}" y2="${roundCoord(p2.y)}"${spreadAttr}>${stopMarkup}</linearGradient>`
    );
    gradCache.set(cacheKey, newId);
    return newId;
  }

  // Strictly EPS-10-safe radialGradient: clean cx/cy/r, ZERO fx/fy focal offsets, ZERO gradientTransform
  const cxSrc = parseSvgLengthOrPercent(gradEl.getAttribute('cx'), 0.5, bw, bx, isUserSpace);
  const cySrc = parseSvgLengthOrPercent(gradEl.getAttribute('cy'), 0.5, bh, by, isUserSpace);
  const rRaw = gradEl.getAttribute('r');
  const refSpan = Math.sqrt((bw * bw + bh * bh) / 2);
  let rSrc = refSpan * 0.5;
  if (rRaw && rRaw.trim()) {
    if (rRaw.trim().endsWith('%')) {
      const pct = parseFloat(rRaw.trim().slice(0, -1));
      if (Number.isFinite(pct) && pct > 0) rSrc = (pct / 100) * refSpan;
    } else {
      const num = parseFloat(rRaw.trim());
      if (Number.isFinite(num) && num > 0) {
        rSrc = isUserSpace ? num : num * refSpan;
      }
    }
  }
  rSrc = Math.max(1, rSrc);

  const centerMapped = mapPoint({ x: cxSrc, y: cySrc });
  const rimPts = [
    mapPoint({ x: cxSrc + rSrc, y: cySrc }),
    mapPoint({ x: cxSrc - rSrc, y: cySrc }),
    mapPoint({ x: cxSrc, y: cySrc + rSrc }),
    mapPoint({ x: cxSrc, y: cySrc - rSrc }),
  ];
  const avgR =
    rimPts.reduce(
      (sum, pt) => sum + Math.hypot(pt.x - centerMapped.x, pt.y - centerMapped.y),
      0
    ) / rimPts.length;
  const rMapped = roundCoord(Math.max(1, avgR));

  defsOut.push(
    `<radialGradient id="${escapeXmlAttr(newId)}" gradientUnits="userSpaceOnUse" cx="${roundCoord(centerMapped.x)}" cy="${roundCoord(centerMapped.y)}" r="${rMapped}"${spreadAttr}>${stopMarkup}</radialGradient>`
  );
  gradCache.set(cacheKey, newId);
  return newId;
}

// =========================================================================
// 4. carve_shaded_region — Multi-Overlay Geometric Clip-Shading (Phase 2A)
// =========================================================================

export interface CarveOverlayInput {
  d?: string;
  svg?: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  fillRule?: 'nonzero' | 'evenodd';
  defsSvg?: string;
  id?: string;
  dataRole?: string;
}

export interface CarveShadedRegionResult {
  svg: string;
  defsSvg?: string;
  paths: string[];
  carvedCount: number;
  droppedCount: number;
  bbox: GeometryBBox;
}

/**
 * Computes exact Paper.js geometric intersection (or subtraction) of multiple styled overlays
 * against a single host silhouette — preserving each overlay's own opaque `#RRGGBB` or `url(#...)`
 * fill/stroke with STRICTLY ZERO `<clipPath>` and ZERO `opacity < 1`.
 */
export function runCarveShadedRegion(params: {
  host: GeometryPathInput;
  overlays: CarveOverlayInput[];
  operation?: 'intersect' | 'subtract';
  artboard?: { width: number; height: number };
}): CarveShadedRegionResult {
  if (!params.overlays || params.overlays.length === 0) {
    throw new Error('carve_shaded_region requires at least one overlay item.');
  }
  const operation = params.operation ?? 'intersect';

  return withPaperScope((scope) => {
    const hostItems = importInputToPathItems(scope, params.host);
    if (hostItems.length === 0) {
      throw new Error('carve_shaded_region host input contains no measurable vector geometry.');
    }
    const hostUnion = unitePathItems(scope, hostItems, true);
    if (!hostUnion) {
      throw new Error('Failed to build closed host silhouette for carve_shaded_region.');
    }
    if (typeof hostUnion.reorient === 'function') hostUnion.reorient();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let artboardRect: any = null;
    if (params.artboard && params.artboard.width > 0 && params.artboard.height > 0) {
      artboardRect = new scope.Path.Rectangle(
        new scope.Rectangle(0, 0, params.artboard.width, params.artboard.height)
      );
      artboardRect.remove();
    }

    const svgParts: string[] = [];
    const paths: string[] = [];
    const defsParts: string[] = [];
    const seenDefs = new Set<string>();
    let carvedCount = 0;
    let droppedCount = 0;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const recordBounds = (dStr: string, isCompound: boolean) => {
      try {
        const tmp =
          isCompound && scope.CompoundPath
            ? new scope.CompoundPath({ pathData: dStr, insert: false })
            : new scope.Path({ pathData: dStr, insert: false });
        try {
          const b = tmp.bounds;
          if (b && Number.isFinite(b.x)) {
            if (b.left < minX) minX = b.left;
            if (b.top < minY) minY = b.top;
            if (b.right > maxX) maxX = b.right;
            if (b.bottom > maxY) maxY = b.bottom;
          }
        } finally {
          tmp.remove?.();
        }
      } catch {
        // Ignore bounds fallback
      }
    };

    try {
      for (const overlay of params.overlays) {
        if (overlay.defsSvg?.trim()) {
          const cleanDef = overlay.defsSvg
            .trim()
            .replace(/^<defs\b[^>]*>/i, '')
            .replace(/<\/defs>\s*$/i, '')
            .replace(/<clipPath\b[\s\S]*?<\/clipPath>/gi, '')
            .replace(/\s+stop-opacity\s*=\s*["'][^"']*["']/gi, '')
            .trim();
          if (cleanDef && !seenDefs.has(cleanDef)) {
            seenDefs.add(cleanDef);
            defsParts.push(cleanDef);
          }
        }

        const inlineDefs = extractInlineDefsSvg(overlay.svg);
        if (inlineDefs) {
          const cleanInline = inlineDefs
            .replace(/<clipPath\b[\s\S]*?<\/clipPath>/gi, '')
            .replace(/\s+stop-opacity\s*=\s*["'][^"']*["']/gi, '')
            .trim();
          if (cleanInline && !seenDefs.has(cleanInline)) {
            seenDefs.add(cleanInline);
            defsParts.push(cleanInline);
          }
        }

        const capturedRefs = extractRawElementPaintRefs(overlay.svg);
        const fallbackInferred = extractPrimarySvgStyle(overlay.svg);
        const overlayItems = importInputToPathItems(scope, {
          d: overlay.d,
          svg: overlay.svg,
        });

        if (overlayItems.length === 0) {
          droppedCount++;
          continue;
        }

        for (let idx = 0; idx < overlayItems.length; idx++) {
          const item = overlayItems[idx];
          const captured = capturedRefs[idx];
          try {
            const rawFill =
              overlay.fill ??
              captured?.fill ??
              (item.fillColor && typeof item.fillColor.toCSS === 'function'
                ? item.fillColor.toCSS(true)
                : undefined) ??
              fallbackInferred.fill;
            const rawStroke =
              overlay.stroke ??
              captured?.stroke ??
              (item.strokeColor && typeof item.strokeColor.toCSS === 'function'
                ? item.strokeColor.toCSS(true)
                : undefined) ??
              fallbackInferred.stroke;
            const strokeWidth =
              overlay.strokeWidth ??
              (Number.isFinite(item.strokeWidth) && item.strokeWidth > 0
                ? item.strokeWidth
                : fallbackInferred.strokeWidth);

            const hasFill = Boolean(rawFill && rawFill.trim().toLowerCase() !== 'none');
            const isClosedFilled =
              hasFill &&
              (item.className === 'CompoundPath' || Boolean(item.closed) || (item.segments?.length ?? 0) >= 3);

            let resultD = '';
            let isCompound = false;
            let expandedToFill = false;

            if (operation === 'intersect') {
              const clipped = clipPaperItemToBoundary(scope, item, hostUnion, {
                isClosedFilled,
                strokeWidth,
              });
              if (!clipped || !clipped.d) {
                droppedCount++;
                continue;
              }
              resultD = clipped.d;
              isCompound = clipped.isCompound;
              expandedToFill = clipped.expandedToFill;
            } else {
              // subtract overlay - hostUnion (only valid for closed filled overlays)
              const work = item.clone({ insert: false });
              try {
                if (work.className === 'Path' && !work.closed && (work.segments?.length ?? 0) >= 3) {
                  work.closed = true;
                }
                if (typeof work.reorient === 'function') work.reorient();
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                let subtracted: any = null;
                try {
                  subtracted = work.subtract(hostUnion, { insert: false });
                } catch {
                  const nudged = hostUnion.clone({ insert: false });
                  try {
                    nudged.translate(new scope.Point(0.02, 0.02));
                    subtracted = work.subtract(nudged, { insert: false });
                  } finally {
                    nudged.remove?.();
                  }
                }
                if (!subtracted) {
                  droppedCount++;
                  continue;
                }
                try {
                  if (typeof subtracted.reorient === 'function') subtracted.reorient();
                  const dStr = (subtracted.pathData || '').trim();
                  const area = Math.abs(subtracted.area ?? 0);
                  const sb = subtracted.bounds;
                  if (!dStr || !sb || (area < 0.01 && (sb.width < 0.25 || sb.height < 0.25))) {
                    droppedCount++;
                    continue;
                  }
                  resultD = dStr;
                  isCompound =
                    subtracted.className === 'CompoundPath' && (subtracted.children?.length ?? 0) > 1;
                } finally {
                  subtracted.remove?.();
                }
              } finally {
                work.remove?.();
              }
            }

            // Optional artboard clamp so carved regions never bleed off-canvas
            if (artboardRect && resultD) {
              const tmpClamp =
                isCompound && scope.CompoundPath
                  ? new scope.CompoundPath({ pathData: resultD, insert: false })
                  : new scope.Path({ pathData: resultD, insert: false });
              try {
                const clamped = clipPaperItemToBoundary(scope, tmpClamp, artboardRect, {
                  isClosedFilled: expandedToFill || isClosedFilled,
                  strokeWidth: expandedToFill ? 0 : strokeWidth,
                });
                if (!clamped || !clamped.d) {
                  droppedCount++;
                  continue;
                }
                resultD = clamped.d;
                isCompound = clamped.isCompound;
                if (clamped.expandedToFill) expandedToFill = true;
              } finally {
                tmpClamp.remove?.();
              }
            }

            const finalClosed = /[Zz]\s*$/.test(resultD);
            const style: GeometryStyleOptions = {};
            if (expandedToFill) {
              style.fill =
                rawStroke && rawStroke.toLowerCase() !== 'none'
                  ? rawStroke
                  : rawFill && rawFill.toLowerCase() !== 'none'
                    ? rawFill
                    : '#1E293B';
            } else if (finalClosed) {
              style.fill = rawFill && rawFill.toLowerCase() !== 'none' ? rawFill : '#1E293B';
              if (rawStroke && rawStroke.toLowerCase() !== 'none' && !rawStroke.startsWith('url(')) {
                style.stroke = rawStroke;
                style.strokeWidth = strokeWidth ?? 2;
              }
            } else {
              style.fill = 'none';
              style.stroke =
                rawStroke && rawStroke.toLowerCase() !== 'none' && !rawStroke.startsWith('url(')
                  ? rawStroke
                  : rawFill && !rawFill.startsWith('url(') && rawFill.toLowerCase() !== 'none'
                    ? rawFill
                    : '#1E293B';
              style.strokeWidth = strokeWidth ?? 2;
            }
            if (isCompound || overlay.fillRule === 'evenodd') {
              style.fillRule = 'evenodd';
            }

            const extraAttrs: Record<string, string> = {};
            if (overlay.id && overlayItems.length === 1) extraAttrs.id = overlay.id;
            if (overlay.dataRole) extraAttrs['data-vm-role'] = overlay.dataRole;

            svgParts.push(buildPathElement(resultD, style, extraAttrs));
            paths.push(resultD);
            recordBounds(resultD, isCompound);
            carvedCount++;
          } finally {
            item.remove?.();
          }
        }
      }
    } finally {
      hostUnion.remove?.();
      artboardRect?.remove?.();
    }

    const bbox: GeometryBBox =
      Number.isFinite(minX) && Number.isFinite(minY) && maxX >= minX && maxY >= minY
        ? rectToBBox({ x: minX, y: minY, width: maxX - minX, height: maxY - minY })
        : { x: 0, y: 0, width: 0, height: 0 };

    return {
      svg: svgParts.join('\n'),
      ...(defsParts.length > 0 ? { defsSvg: defsParts.join('\n') } : {}),
      paths,
      carvedCount,
      droppedCount,
      bbox,
    };
  });
}

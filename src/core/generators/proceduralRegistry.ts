import { blendOverSolidHex, parseColorToRgba } from '../audit/stockAudit';

export type GeneratorId =
  | 'solid'
  | 'clean-gradient'
  | 'isometric-grid'
  | 'geometric-waves'
  | 'concentric-rings'
  | 'tech-mesh';

export interface GeneratorPalette {
  id: string;
  name: string;
  bg: string;
  primary: string;
  secondary: string;
  accent: string;
}

export interface GeneratorParams {
  generatorId: GeneratorId;
  seed: number;
  density: number; // 1 to 10
  angle: number; // 0 to 360
  palette: GeneratorPalette;
}

export interface GeneratorOutput {
  layerId: string;
  layerName: string;
  defsSvg?: string;
  innerSvg: string;
  backgroundColor: string;
}

export interface ProceduralGeneratorDef {
  id: GeneratorId;
  name: string;
  description: string;
  defaultLayerId: string;
  generate: (width: number, height: number, params: GeneratorParams) => GeneratorOutput;
}

export const STUDIO_PALETTES: GeneratorPalette[] = [
  {
    id: 'obsidian-cobalt',
    name: 'Obsidian Cobalt',
    bg: '#0E1320',
    primary: '#3B82F6',
    secondary: '#1E293B',
    accent: '#F97316',
  },
  {
    id: 'editorial-ivory',
    name: 'Editorial Ivory',
    bg: '#F4F1EA',
    primary: '#1E3A5F',
    secondary: '#D9D2C5',
    accent: '#D94E34',
  },
  {
    id: 'nordic-emerald',
    name: 'Nordic Emerald',
    bg: '#0B1917',
    primary: '#10B981',
    secondary: '#17332F',
    accent: '#F59E0B',
  },
  {
    id: 'swiss-crimson',
    name: 'Swiss Bauhaus',
    bg: '#13141A',
    primary: '#E63946',
    secondary: '#252936',
    accent: '#F4D35E',
  },
  {
    id: 'midnight-amber',
    name: 'Midnight Amber',
    bg: '#12101A',
    primary: '#F59E0B',
    secondary: '#262238',
    accent: '#38BDF8',
  },
];

/** Deterministic Mulberry32 PRNG */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Pre-blends a tint against background so generated SVGs are 100% solid hex (EPS-10 safe!) */
function solidTint(fgHex: string, alpha: number, bgHex: string): string {
  const parsed = parseColorToRgba(fgHex) ?? { r: 79, g: 124, b: 255, a: 1 };
  return blendOverSolidHex(parsed, alpha, bgHex);
}

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Exact Liang-Barsky 2D segment clipper to keep generated lines strictly inside [minX, maxX] x [minY, maxY] */
function clipLineToRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): [number, number, number, number] | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const p = [-dx, dx, -dy, dy];
  const q = [x1 - minX, maxX - x1, y1 - minY, maxY - y1];
  let u1 = 0;
  let u2 = 1;

  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return null;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) {
        if (t > u2) return null;
        if (t > u1) u1 = t;
      } else {
        if (t < u1) return null;
        if (t < u2) u2 = t;
      }
    }
  }

  const cx1 = x1 + u1 * dx;
  const cy1 = y1 + u1 * dy;
  const cx2 = x1 + u2 * dx;
  const cy2 = y1 + u2 * dy;
  if (Math.hypot(cx2 - cx1, cy2 - cy1) < 1) return null;
  return [cx1, cy1, cx2, cy2];
}

export const PROCEDURAL_GENERATORS: Record<GeneratorId, ProceduralGeneratorDef> = {
  solid: {
    id: 'solid',
    name: 'Solid Backdrop',
    description: 'Clean flat commercial background canvas with subtle precision frame.',
    defaultLayerId: 'BG_Solid',
    generate(width, height, { palette }) {
      const borderHex = solidTint(palette.primary, 0.18, palette.bg);
      const inset = Math.round(Math.min(width, height) * 0.04);
      return {
        layerId: 'BG_Solid',
        layerName: 'BG Solid',
        backgroundColor: palette.bg,
        innerSvg: `
          <rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}" />
          <rect x="${inset}" y="${inset}" width="${width - inset * 2}" height="${height - inset * 2}" fill="none" stroke="${borderHex}" stroke-width="${Math.max(2, Math.round(width * 0.0012))}" />
        `,
      };
    },
  },

  'clean-gradient': {
    id: 'clean-gradient',
    name: 'Clean Gradient',
    description: 'EPS-safe multi-stop linear gradient with zero alpha transparency.',
    defaultLayerId: 'BG_Gradient',
    generate(width, height, { palette, angle, seed }) {
      const gradId = `vm_grad_${seed}`;
      const rad = (angle * Math.PI) / 180;
      const x1 = r2(50 - Math.cos(rad) * 50);
      const y1 = r2(50 - Math.sin(rad) * 50);
      const x2 = r2(50 + Math.cos(rad) * 50);
      const y2 = r2(50 + Math.sin(rad) * 50);
      const midTone = solidTint(palette.primary, 0.32, palette.bg);
      const edgeTone = solidTint(palette.accent, 0.22, palette.secondary);

      return {
        layerId: 'BG_Gradient',
        layerName: 'BG Clean Gradient',
        backgroundColor: palette.bg,
        defsSvg: `
          <linearGradient id="${gradId}" x1="${x1}%" y1="${y1}%" x2="${x2}%" y2="${y2}%">
            <stop offset="0%" stop-color="${palette.bg}" />
            <stop offset="55%" stop-color="${midTone}" />
            <stop offset="100%" stop-color="${edgeTone}" />
          </linearGradient>
        `,
        innerSvg: `<rect x="0" y="0" width="${width}" height="${height}" fill="url(#${gradId})" />`,
      };
    },
  },

  'isometric-grid': {
    id: 'isometric-grid',
    name: 'Isometric Grid',
    description: 'Architectural 30° isometric matrix with seeded faceted highlight tiles.',
    defaultLayerId: 'BG_Isometric_Grid',
    generate(width, height, { palette, seed, density }) {
      const rand = mulberry32(seed);
      const step = Math.max(90, Math.round(Math.min(width, height) / (4 + density * 1.1)));
      const dx = step * Math.cos(Math.PI / 6);
      const dy = step * Math.sin(Math.PI / 6);
      const lineStroke = solidTint(palette.primary, 0.2, palette.bg);
      const vertStroke = solidTint(palette.secondary, 0.45, palette.bg);
      const strokeW = Math.max(2, Math.round(width * 0.0009));
      const lines: string[] = [];
      const tiles: string[] = [];

      const cols = Math.ceil(width / dx) + 2;
      const rows = Math.ceil(height / step) + 2;
      const spanX = height / Math.tan(Math.PI / 6);
      const extraCols = Math.ceil(spanX / dx) + 2;

      // Isometric diagonal lines clipped mathematically to [0, width] x [0, height]
      for (let i = -extraCols; i <= cols + extraCols; i++) {
        const xStart = i * dx;
        const pos = clipLineToRect(xStart, 0, xStart + spanX, height, 0, 0, width, height);
        if (pos) {
          lines.push(
            `<line x1="${r2(pos[0])}" y1="${r2(pos[1])}" x2="${r2(pos[2])}" y2="${r2(pos[3])}" stroke="${lineStroke}" stroke-width="${strokeW}" />`
          );
        }
        const neg = clipLineToRect(xStart, 0, xStart - spanX, height, 0, 0, width, height);
        if (neg) {
          lines.push(
            `<line x1="${r2(neg[0])}" y1="${r2(neg[1])}" x2="${r2(neg[2])}" y2="${r2(neg[3])}" stroke="${lineStroke}" stroke-width="${strokeW}" />`
          );
        }
      }

      // Vertical grid lines strictly within [0, width]
      for (let c = 0; c <= cols; c++) {
        const vx = c * dx;
        if (vx < 0 || vx > width) continue;
        lines.push(
          `<line x1="${r2(vx)}" y1="0" x2="${r2(vx)}" y2="${height}" stroke="${vertStroke}" stroke-width="${strokeW}" />`
        );
      }

      // Highlight isometric diamonds (strictly inside artboard bounds)
      const tileTop = solidTint(palette.primary, 0.34, palette.bg);
      const tileAccent = solidTint(palette.accent, 0.42, palette.bg);
      for (let c = 1; c < cols - 1; c++) {
        for (let r = 1; r < rows - 1; r++) {
          if (rand() > 0.87) {
            const cx = c * dx;
            const cy = r * step + (c % 2 === 0 ? 0 : dy);
            if (cx - dx < 0 || cx + dx > width || cy - dy < 0 || cy + dy > height) continue;
            const fill = rand() > 0.72 ? tileAccent : tileTop;
            const pts = `${r2(cx)},${r2(cy - dy)} ${r2(cx + dx)},${r2(cy)} ${r2(cx)},${r2(cy + dy)} ${r2(cx - dx)},${r2(cy)}`;
            tiles.push(`<polygon points="${pts}" fill="${fill}" />`);
          }
        }
      }

      return {
        layerId: 'BG_Isometric_Grid',
        layerName: 'BG Isometric Grid',
        backgroundColor: palette.bg,
        innerSvg: `
          <rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}" />
          ${lines.join('\n')}
          ${tiles.join('\n')}
        `,
      };
    },
  },

  'geometric-waves': {
    id: 'geometric-waves',
    name: 'Geometric Waves',
    description: 'Layered commercial stock harmonic wave ribbons with crisp solid fills.',
    defaultLayerId: 'BG_Geometric_Waves',
    generate(width, height, { palette, seed, density }) {
      const rand = mulberry32(seed);
      const waveCount = Math.max(3, Math.min(8, Math.round(2 + density * 0.6)));
      const paths: string[] = [];

      for (let w = 0; w < waveCount; w++) {
        const progress = (w + 1) / (waveCount + 1);
        const baseY = height * (0.28 + progress * 0.62);
        const amp = height * (0.05 + rand() * 0.08);
        const freq = 1 + Math.floor(rand() * 2);
        const phase = rand() * Math.PI * 2;
        const steps = 16;

        let d = `M 0 ${height} L 0 ${r2(baseY + Math.sin(phase) * amp)}`;
        for (let s = 1; s <= steps; s++) {
          const x = (width / steps) * s;
          const prevX = (width / steps) * (s - 1);
          const midX = (prevX + x) / 2;
          const y = baseY + Math.sin((s / steps) * Math.PI * 2 * freq + phase) * amp;
          const prevY = baseY + Math.sin(((s - 1) / steps) * Math.PI * 2 * freq + phase) * amp;
          d += ` C ${r2(midX)} ${r2(prevY)}, ${r2(midX)} ${r2(y)}, ${r2(x)} ${r2(y)}`;
        }
        d += ` L ${width} ${height} Z`;

        const tone =
          w === waveCount - 1
            ? solidTint(palette.accent, 0.35, palette.bg)
            : solidTint(palette.primary, 0.14 + progress * 0.32, palette.bg);
        paths.push(`<path d="${d}" fill="${tone}" />`);
      }

      return {
        layerId: 'BG_Geometric_Waves',
        layerName: 'BG Geometric Waves',
        backgroundColor: palette.bg,
        innerSvg: `
          <rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}" />
          ${paths.join('\n')}
        `,
      };
    },
  },

  'concentric-rings': {
    id: 'concentric-rings',
    name: 'Concentric Rings',
    description: 'Precision radial rings, orbital arcs, and focal geometry.',
    defaultLayerId: 'BG_Concentric_Rings',
    generate(width, height, { palette, seed, density }) {
      const rand = mulberry32(seed);
      const cx = r2(width * (0.35 + rand() * 0.3));
      const cy = r2(height * (0.35 + rand() * 0.3));
      const maxR = Math.min(width, height) * 0.44;
      const ringCount = Math.max(4, Math.min(14, Math.round(3 + density)));
      const elements: string[] = [];

      for (let i = 1; i <= ringCount; i++) {
        const radius = r2((maxR / ringCount) * i);
        const strokeColor =
          i % 3 === 0
            ? solidTint(palette.accent, 0.55, palette.bg)
            : solidTint(palette.primary, 0.18 + (i / ringCount) * 0.25, palette.bg);
        const sw = Math.max(2, Math.round(width * (i % 3 === 0 ? 0.0018 : 0.001)));
        const dash = i % 2 === 0 ? ` stroke-dasharray="${Math.round(radius * 0.18)} ${Math.round(radius * 0.09)}"` : '';
        elements.push(
          `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="${strokeColor}" stroke-width="${sw}"${dash} />`
        );

        // Orbital node dot on select rings
        if (i % 2 === 1) {
          const a = rand() * Math.PI * 2;
          const nx = r2(cx + Math.cos(a) * radius);
          const ny = r2(cy + Math.sin(a) * radius);
          const dotR = Math.max(6, Math.round(width * 0.0038));
          elements.push(
            `<circle cx="${nx}" cy="${ny}" r="${dotR}" fill="${i % 3 === 0 ? palette.accent : palette.primary}" />`
          );
        }
      }

      return {
        layerId: 'BG_Concentric_Rings',
        layerName: 'BG Concentric Rings',
        backgroundColor: palette.bg,
        innerSvg: `
          <rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}" />
          ${elements.join('\n')}
        `,
      };
    },
  },

  'tech-mesh': {
    id: 'tech-mesh',
    name: 'Tech Mesh',
    description: 'Connected geometric network graph with precision nodes and edges.',
    defaultLayerId: 'BG_Tech_Mesh',
    generate(width, height, { palette, seed, density }) {
      const rand = mulberry32(seed);
      const margin = Math.min(width, height) * 0.08;
      const nodeCount = Math.max(12, Math.min(48, Math.round(10 + density * 3.5)));
      const nodes: Array<{ x: number; y: number }> = [];

      for (let i = 0; i < nodeCount; i++) {
        nodes.push({
          x: r2(margin + rand() * (width - margin * 2)),
          y: r2(margin + rand() * (height - margin * 2)),
        });
      }

      const maxDist = Math.min(width, height) * (0.28 + (10 - density) * 0.012);
      const edgeStroke = solidTint(palette.primary, 0.28, palette.bg);
      const sw = Math.max(2, Math.round(width * 0.0009));
      const edges: string[] = [];

      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const dist = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y);
          if (dist < maxDist) {
            edges.push(
              `<line x1="${nodes[i].x}" y1="${nodes[i].y}" x2="${nodes[j].x}" y2="${nodes[j].y}" stroke="${edgeStroke}" stroke-width="${sw}" />`
            );
          }
        }
      }

      const dots = nodes.map((n, idx) => {
        const r = Math.max(6, Math.round(width * (idx % 5 === 0 ? 0.0045 : 0.0026)));
        const fill = idx % 5 === 0 ? palette.accent : palette.primary;
        return `<circle cx="${n.x}" cy="${n.y}" r="${r}" fill="${fill}" />`;
      });

      return {
        layerId: 'BG_Tech_Mesh',
        layerName: 'BG Tech Mesh',
        backgroundColor: palette.bg,
        innerSvg: `
          <rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}" />
          ${edges.join('\n')}
          ${dots.join('\n')}
        `,
      };
    },
  },
};

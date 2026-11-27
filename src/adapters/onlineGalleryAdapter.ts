import { sanitizeSvgMarkup } from '../core/document/svgEngine';
import { GalleryCollectionKind, OnlineAssetResult } from '../core/types';

export interface GallerySearchOptions {
  limit?: number;
  kind?: 'all' | GalleryCollectionKind;
}

export interface OnlineGalleryAdapter {
  search(query: string, limitOrOptions?: number | GallerySearchOptions): Promise<OnlineAssetResult[]>;
  downloadSvg(
    prefix: string,
    name: string
  ): Promise<{ svg: string; title: string; tags: string[] }>;
}

const FLAT_PREFIXES = ['lucide', 'tabler', 'solar', 'ph'] as const;
const COLOR_PREFIXES = ['fluent-emoji-flat', 'noto', 'openmoji'] as const;
const ALL_PREFIXES = [...COLOR_PREFIXES, ...FLAT_PREFIXES] as const;

const COLLECTION_META: Record<
  string,
  { label: string; license: string; kind: GalleryCollectionKind }
> = {
  lucide: { label: 'Lucide', license: 'ISC', kind: 'flat' },
  tabler: { label: 'Tabler', license: 'MIT', kind: 'flat' },
  solar: { label: 'Solar', license: 'CC BY 4.0', kind: 'flat' },
  ph: { label: 'Phosphor', license: 'MIT', kind: 'flat' },
  'fluent-emoji-flat': { label: 'Fluent Color', license: 'MIT', kind: 'color' },
  noto: { label: 'Noto Color', license: 'Apache 2.0', kind: 'color' },
  openmoji: { label: 'OpenMoji', license: 'CC BY-SA', kind: 'color' },
};

/** Built-in crisp fallback vectors (both flat and multi-color) */
const FALLBACK_VECTORS: Record<
  string,
  { title: string; kind: GalleryCollectionKind; tags: string[]; svg: string }
> = {
  'fluent-emoji-flat:rocket': {
    title: 'Rocket',
    kind: 'color',
    tags: ['space', 'rocket', 'fluent-emoji-flat'],
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="256" height="256"><path fill="#F97316" d="M6 26c1.5-4.5 4.2-6 6-6s-1.5 4.5-6 6Z"/><path fill="#EF4444" d="M9 17 4 19l2-6 5-1Z"/><path fill="#EF4444" d="M15 23l-2 5 6-2 1-5Z"/><path fill="#E2E8F0" d="M27 5c-5 0-11 3.5-15 8.5L18.5 20c5-4 8.5-10 8.5-15Z"/><path fill="#EF4444" d="M27 5c-2.6 0-5.4 1.1-8 2.8l5.2 5.2C25.9 10.4 27 7.6 27 5Z"/><circle cx="19.5" cy="12.5" r="2.7" fill="#38BDF8" stroke="#1E3A8A" stroke-width="1"/></svg>`,
  },
  'fluent-emoji-flat:gem-stone': {
    title: 'Gem Stone',
    kind: 'color',
    tags: ['diamond', 'gem', 'fluent-emoji-flat'],
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="256" height="256"><polygon points="8,6 24,6 29,13 16,28 3,13" fill="#38BDF8"/><polygon points="11,6 21,6 23,13 9,13" fill="#BAE6FD"/><polygon points="9,13 23,13 16,28" fill="#0284C7"/><polygon points="3,13 9,13 16,28" fill="#0EA5E9"/><polygon points="23,13 29,13 16,28" fill="#0369A1"/></svg>`,
  },
  'fluent-emoji-flat:ringed-planet': {
    title: 'Ringed Planet',
    kind: 'color',
    tags: ['planet', 'space', 'fluent-emoji-flat'],
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="256" height="256"><circle cx="16" cy="16" r="9" fill="#F59E0B"/><path d="M9 14c4-2 10-2 14 0" stroke="#D97706" stroke-width="2" fill="none"/><ellipse cx="16" cy="16" rx="14" ry="4.5" transform="rotate(-24 16 16)" fill="none" stroke="#38BDF8" stroke-width="2.2"/></svg>`,
  },
  'lucide:compass': {
    title: 'Compass',
    kind: 'flat',
    tags: ['navigation', 'explore', 'lucide'],
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="256" height="256" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>`,
  },
  'lucide:hexagon': {
    title: 'Hexagon',
    kind: 'flat',
    tags: ['geometry', 'shape', 'lucide'],
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="256" height="256" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>`,
  },
  'lucide:globe': {
    title: 'Globe',
    kind: 'flat',
    tags: ['world', 'orbit', 'lucide'],
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="256" height="256" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`,
  },
};

function formatAssetTitle(name: string): string {
  return name
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Replaces currentColor in raw SVG markup with an explicit solid hex color.
 */
export function normalizePreviewSvgColor(rawSvg: string, hexColor = '#E2E8F0'): string {
  return sanitizeSvgMarkup(rawSvg).replaceAll('currentColor', hexColor);
}

export class IconifyGalleryAdapter implements OnlineGalleryAdapter {
  private baseUrl = 'https://api.iconify.design';

  async search(
    query: string,
    limitOrOptions?: number | GallerySearchOptions
  ): Promise<OnlineAssetResult[]> {
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];

    const opts: GallerySearchOptions =
      typeof limitOrOptions === 'number'
        ? { limit: limitOrOptions, kind: 'all' }
        : limitOrOptions ?? {};

    const limit = Math.min(60, Math.max(6, opts.limit ?? 30));
    const kind = opts.kind ?? 'all';
    const prefixes =
      kind === 'flat'
        ? FLAT_PREFIXES
        : kind === 'color'
          ? COLOR_PREFIXES
          : ALL_PREFIXES;

    const url = `${this.baseUrl}/search?query=${encodeURIComponent(cleanQuery)}&prefixes=${prefixes.join(',')}&limit=${limit}`;

    try {
      const response = await fetch(url, { mode: 'cors' });
      if (!response.ok) {
        throw new Error(`Iconify API returned ${response.status}`);
      }
      const data = (await response.json()) as { icons?: string[] };
      const icons = Array.isArray(data.icons) ? data.icons : [];

      return icons
        .map((fullId) => {
          const [prefix, ...rest] = fullId.split(':');
          const name = rest.join(':');
          if (!prefix || !name) return null;
          const meta = COLLECTION_META[prefix] ?? {
            label: prefix,
            license: 'Open Source',
            kind: 'flat' as const,
          };
          // Exact Iconify SVG endpoint format: https://api.iconify.design/{prefix}/{name}.svg
          const baseSvgUrl = `${this.baseUrl}/${encodeURIComponent(prefix)}/${encodeURIComponent(name)}.svg`;
          const previewUrl =
            meta.kind === 'flat' ? `${baseSvgUrl}?color=%23E2E8F0` : baseSvgUrl;

          return {
            id: fullId,
            prefix,
            name,
            title: formatAssetTitle(name),
            collection: meta.label,
            kind: meta.kind,
            license: meta.license,
            previewUrl,
          } satisfies OnlineAssetResult;
        })
        .filter((item): item is OnlineAssetResult => item !== null);
    } catch {
      const lower = cleanQuery.toLowerCase();
      return Object.entries(FALLBACK_VECTORS)
        .filter(([key, val]) => {
          if (kind !== 'all' && val.kind !== kind) return false;
          return (
            key.includes(lower) ||
            val.title.toLowerCase().includes(lower) ||
            val.tags.some((t) => t.includes(lower))
          );
        })
        .map(([key, val]) => {
          const [prefix, name] = key.split(':');
          const meta = COLLECTION_META[prefix] ?? {
            label: prefix,
            license: 'Open Source',
            kind: val.kind,
          };
          const previewSvg = normalizePreviewSvgColor(val.svg, '#E2E8F0');
          return {
            id: key,
            prefix,
            name,
            title: val.title,
            collection: meta.label,
            kind: val.kind,
            license: meta.license,
            previewUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(previewSvg)}`,
          };
        });
    }
  }

  async downloadSvg(
    prefix: string,
    name: string
  ): Promise<{ svg: string; title: string; tags: string[] }> {
    const key = `${prefix}:${name}`;
    const url = `${this.baseUrl}/${encodeURIComponent(prefix)}/${encodeURIComponent(name)}.svg`;

    try {
      const response = await fetch(url, { mode: 'cors' });
      if (!response.ok) {
        throw new Error(`Failed to fetch ${key} (${response.status})`);
      }
      const rawSvg = await response.text();
      if (!rawSvg.includes('<svg')) {
        throw new Error(`Invalid SVG markup for ${key}`);
      }
      const cleaned = sanitizeSvgMarkup(rawSvg);
      return {
        svg: cleaned,
        title: formatAssetTitle(name),
        tags: [prefix, ...name.split(/[-_]+/).filter(Boolean)],
      };
    } catch (err) {
      const fallback = FALLBACK_VECTORS[key];
      if (fallback) {
        return {
          svg: fallback.svg,
          title: fallback.title,
          tags: fallback.tags,
        };
      }
      throw err instanceof Error ? err : new Error(`Could not fetch SVG for ${key}`);
    }
  }
}

export const defaultOnlineGalleryAdapter = new IconifyGalleryAdapter();

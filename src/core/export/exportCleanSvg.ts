import { parseSvgRoot, prepareExportSvg, serializeSvgRoot } from '../document/svgEngine';
import { ArtboardBackgroundMode } from '../types';

export interface CleanSvgExportOptions {
  backgroundMode: ArtboardBackgroundMode;
  backgroundColor: string;
  /** Defaults strictly to false so native SVG opacity and <clipPath> stay intact unless Microstock EPS-10 Safe mode is enabled */
  flattenOpacity?: boolean;
  includeHiddenLayers?: boolean;
  clipToArtboard?: boolean;
  /** When true, enforces commercial Microstock EPS-10 safety (clips to artboard and bakes alpha opacity/stops to opaque RGB). */
  microstockEps10Safe?: boolean;
}

/**
 * Strips all XML comments, generator/AI <metadata>/<desc>/<title> tags,
 * and every internal `data-vm-*` / editor / generator attribute from an SVG DOM tree
 * so the exported file is 100% pure standard SVG ready for Adobe Illustrator EPS-10.
 */
function scrubExportHygiene(svgString: string): string {
  const { doc, svg } = parseSvgRoot(svgString);

  // 1. Remove generator/AI metadata tags (<metadata>, <desc>, <title>)
  for (const metaTag of Array.from(svg.querySelectorAll('metadata, desc, title'))) {
    metaTag.remove();
  }

  // 2. Remove all XML comment nodes recursively (e.g., generator or AI comments)
  const removeComments = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 8 /* Node.COMMENT_NODE */) {
        child.parentNode?.removeChild(child);
      } else if (child.childNodes.length > 0) {
        removeComments(child);
      }
    }
  };
  removeComments(doc);

  // 3. Strip all internal data-vm-*, editor, generator, and redundant nested xmlns attributes
  for (const el of [svg, ...Array.from(svg.querySelectorAll('*'))]) {
    const isRoot = el === svg;
    for (const attr of Array.from(el.attributes)) {
      const lower = attr.name.toLowerCase();
      if (
        lower.startsWith('data-vm-') ||
        lower.startsWith('data-layer-') ||
        lower.startsWith('data-ai-') ||
        lower.startsWith('data-generator') ||
        lower.startsWith('inkscape:') ||
        lower.startsWith('sodipodi:') ||
        lower === 'xmlns:inkscape' ||
        lower === 'xmlns:sodipodi' ||
        lower === 'data-name' ||
        lower === 'data-locked' ||
        lower === 'data-selected' ||
        lower === 'generator' ||
        (!isRoot && (lower === 'xmlns' || lower === 'xmlns:svg'))
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }

  // XMLSerializer can re-emit redundant xmlns="http://www.w3.org/2000/svg" on nested elements
  // created via DOMParser fragments; strip them cleanly while preserving the root <svg xmlns="...">.
  const serialized = serializeSvgRoot(svg).replace(
    /(<(?!svg\b)[a-zA-Z][\w:-]*\b[^>]*?)\s+xmlns(?::svg)?\s*=\s*(?:"http:\/\/www\.w3\.org\/2000\/svg"|'http:\/\/www\.w3\.org\/2000\/svg')/gi,
    '$1'
  );

  return `<?xml version="1.0" encoding="UTF-8"?>\n${serialized}`;
}

/**
 * Single authoritative commercial SVG export pipeline for VectorMotion Studio.
 * Defaults `flattenOpacity` and `clipToArtboard` to `false` unless `microstockEps10Safe` is enabled,
 * strips all internal `data-vm-*` attributes, and emits zero generator/AI metadata tags or comments.
 */
export function exportCleanSvg(
  svgString: string,
  options: CleanSvgExportOptions
): string {
  const safeMode = options.microstockEps10Safe === true;
  const prepared = prepareExportSvg(svgString, {
    backgroundMode: options.backgroundMode,
    backgroundColor: options.backgroundColor,
    flattenOpacity: options.flattenOpacity ?? safeMode,
    includeHiddenLayers: options.includeHiddenLayers ?? false,
    clipToArtboard: options.clipToArtboard ?? safeMode,
  });

  return scrubExportHygiene(prepared);
}

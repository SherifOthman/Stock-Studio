import { parseSvgRoot, prepareExportSvg, serializeSvgRoot } from '../document/svgEngine';
import { ArtboardBackgroundMode } from '../types';

export interface CleanSvgExportOptions {
  backgroundMode: ArtboardBackgroundMode;
  backgroundColor: string;
  /** Defaults strictly to false so native SVG opacity and <clipPath> stay intact for Illustrator EPS-10 */
  flattenOpacity?: boolean;
  includeHiddenLayers?: boolean;
  clipToArtboard?: boolean;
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

  // 3. Strip all internal data-vm-*, editor, and generator attributes from every element
  for (const el of [svg, ...Array.from(svg.querySelectorAll('*'))]) {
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
        lower === 'generator'
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n${serializeSvgRoot(svg)}`;
}

/**
 * Single authoritative commercial SVG export pipeline for VectorMotion Studio.
 * Defaults `flattenOpacity` and `clipToArtboard` to `false`, strips all internal `data-vm-*`
 * attributes, and emits zero generator/AI metadata tags or comments.
 */
export function exportCleanSvg(
  svgString: string,
  options: CleanSvgExportOptions
): string {
  const prepared = prepareExportSvg(svgString, {
    backgroundMode: options.backgroundMode,
    backgroundColor: options.backgroundColor,
    flattenOpacity: options.flattenOpacity ?? false,
    includeHiddenLayers: options.includeHiddenLayers ?? false,
    clipToArtboard: options.clipToArtboard ?? false,
  });

  return scrubExportHygiene(prepared);
}

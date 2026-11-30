import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { extractLayers } from '../core/document/svgEngine';
import { StudioDocument } from '../core/types';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Shared guard used by Document Tabs & Project Gallery.
 * Returns true when a document has zero drawable artwork layers (empty canvas or only the default untouched BG_Backdrop rect),
 * allowing instant zero-nag close and delete without annoying confirmation dialogs.
 */
export function isDocumentEmpty(doc: StudioDocument): boolean {
  try {
    const layers = extractLayers(doc.svgString, doc.motions, doc.lockedLayers);
    if (layers.length === 0) return true;
    if (layers.length > 1) return false;
    const only = layers[0];
    if (only.id === 'BG_Backdrop' && only.childIds.length === 0 && only.elementCount <= 1) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

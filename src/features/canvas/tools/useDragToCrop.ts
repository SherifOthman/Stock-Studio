import React, { useCallback, useEffect, useState } from 'react';
import { defaultBrowserRenderAdapter } from '../../../adapters/renderAdapter';
import { SnapshotCropRegion, StudioDocument } from '../../../core/types';

export interface CropDraftSvg {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export interface NormalizedCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface UseDragToCropOptions {
  document: StudioDocument;
  clientToSvgCoords: (clientX: number, clientY: number) => { x: number; y: number };
  showToast: (message: string) => void;
}

async function copyPngDataUrlToClipboard(dataUrl: string): Promise<boolean> {
  if (!dataUrl || typeof navigator === 'undefined' || !navigator.clipboard?.write) {
    return false;
  }
  try {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    const pngBlob = blob.type === 'image/png' ? blob : new Blob([blob], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return true;
  } catch {
    return false;
  }
}

export function normalizeCropDraft(
  draft: CropDraftSvg,
  artboardWidth: number,
  artboardHeight: number
): NormalizedCropRect {
  const clampX = (v: number) => Math.max(0, Math.min(artboardWidth, v));
  const clampY = (v: number) => Math.max(0, Math.min(artboardHeight, v));
  const x1 = clampX(draft.startX);
  const x2 = clampX(draft.endX);
  const y1 = clampY(draft.startY);
  const y2 = clampY(draft.endY);
  const x = Math.round(Math.min(x1, x2));
  const y = Math.round(Math.min(y1, y2));
  const width = Math.round(Math.abs(x2 - x1));
  const height = Math.round(Math.abs(y2 - y1));
  return { x, y, width, height };
}

export function useDragToCrop({
  document,
  clientToSvgCoords,
  showToast,
}: UseDragToCropOptions) {
  const [isCropMode, setIsCropMode] = useState(false);
  const [cropDraft, setCropDraft] = useState<CropDraftSvg | null>(null);
  const [isCopyingPreview, setIsCopyingPreview] = useState(false);

  const cancelCropMode = useCallback(() => {
    setIsCropMode(false);
    setCropDraft(null);
  }, []);

  const toggleCropMode = useCallback(() => {
    setIsCropMode((prev) => {
      if (prev) {
        setCropDraft(null);
        return false;
      }
      return true;
    });
  }, []);

  // Press Esc to exit Drag-to-Crop mode immediately
  useEffect(() => {
    if (!isCropMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelCropMode();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isCropMode, cancelCropMode]);

  const copyFullPreview = useCallback(async () => {
    if (isCopyingPreview) return;
    setIsCopyingPreview(true);
    try {
      const dataUrl = await defaultBrowserRenderAdapter.renderSnapshotBase64(
        document,
        1280,
        undefined,
        { format: 'png', maxDim: 1280 }
      );
      const ok = await copyPngDataUrlToClipboard(dataUrl);
      if (ok) {
        showToast('Full preview copied (1280px PNG) — paste into Gemini!');
      } else {
        showToast('Clipboard write blocked — allow clipboard access or use Export');
      }
    } catch {
      showToast('Failed to render preview snapshot');
    } finally {
      setIsCopyingPreview(false);
    }
  }, [document, isCopyingPreview, showToast]);

  const handleCropPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isCropMode || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const pt = clientToSvgCoords(e.clientX, e.clientY);
      const clampedX = Math.max(0, Math.min(document.artboard.width, pt.x));
      const clampedY = Math.max(0, Math.min(document.artboard.height, pt.y));
      setCropDraft({
        startX: clampedX,
        startY: clampedY,
        endX: clampedX,
        endY: clampedY,
      });
    },
    [isCropMode, clientToSvgCoords, document.artboard.width, document.artboard.height]
  );

  const handleCropPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isCropMode || !cropDraft) return;
      e.preventDefault();
      e.stopPropagation();
      const pt = clientToSvgCoords(e.clientX, e.clientY);
      const clampedX = Math.max(0, Math.min(document.artboard.width, pt.x));
      const clampedY = Math.max(0, Math.min(document.artboard.height, pt.y));
      setCropDraft((prev) => (prev ? { ...prev, endX: clampedX, endY: clampedY } : null));
    },
    [isCropMode, cropDraft, clientToSvgCoords, document.artboard.width, document.artboard.height]
  );

  const handleCropPointerUp = useCallback(
    async (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isCropMode || !cropDraft) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if capture was already released
      }

      const pt = clientToSvgCoords(e.clientX, e.clientY);
      const finalRect = normalizeCropDraft(
        {
          ...cropDraft,
          endX: Math.max(0, Math.min(document.artboard.width, pt.x)),
          endY: Math.max(0, Math.min(document.artboard.height, pt.y)),
        },
        document.artboard.width,
        document.artboard.height
      );

      setCropDraft(null);
      setIsCropMode(false);

      if (finalRect.width < 8 || finalRect.height < 8) {
        showToast('Crop area too small — drag a wider region');
        return;
      }

      const crop: SnapshotCropRegion = {
        x: finalRect.x,
        y: finalRect.y,
        width: finalRect.width,
        height: finalRect.height,
      };

      setIsCopyingPreview(true);
      try {
        const dataUrl = await defaultBrowserRenderAdapter.renderSnapshotBase64(
          document,
          1280,
          crop,
          { format: 'png', maxDim: 1280 }
        );
        const ok = await copyPngDataUrlToClipboard(dataUrl);
        if (ok) {
          showToast('Cropped region copied — paste into Gemini!');
        } else {
          showToast('Clipboard write blocked — allow clipboard access in browser');
        }
      } catch {
        showToast('Failed to render cropped snapshot');
      } finally {
        setIsCopyingPreview(false);
      }
    },
    [isCropMode, cropDraft, clientToSvgCoords, document, showToast]
  );

  const normalizedDraft = cropDraft
    ? normalizeCropDraft(cropDraft, document.artboard.width, document.artboard.height)
    : null;

  return {
    isCropMode,
    isCopyingPreview,
    cropRect: normalizedDraft,
    toggleCropMode,
    cancelCropMode,
    copyFullPreview,
    handleCropPointerDown,
    handleCropPointerMove,
    handleCropPointerUp,
  };
}

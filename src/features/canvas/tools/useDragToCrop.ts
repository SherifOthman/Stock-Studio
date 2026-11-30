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
  /** Flush any in-progress 100ms Live Reveal animation so screenshots are never half-rendered */
  onBeforeCapture?: () => void;
  /** When true (e.g. Space key held), allow panning the canvas right inside Copy Zoom mode */
  isPanOverrideActive?: boolean;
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
  onBeforeCapture,
  isPanOverrideActive = false,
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
      onBeforeCapture?.();
      return true;
    });
  }, [onBeforeCapture]);

  // Press Esc to exit Copy Zoom mode immediately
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
    onBeforeCapture?.();
    setIsCopyingPreview(true);
    try {
      const dataUrl = await defaultBrowserRenderAdapter.renderSnapshotBase64(
        document,
        2048,
        undefined,
        { format: 'png', maxDim: 2048 }
      );
      const ok = await copyPngDataUrlToClipboard(dataUrl);
      if (ok) {
        showToast('Full preview copied (2048px PNG) — paste into Gemini!');
      } else {
        showToast('Clipboard write blocked — allow clipboard access or use Export');
      }
    } catch {
      showToast('Failed to render preview snapshot');
    } finally {
      setIsCopyingPreview(false);
    }
  }, [document, isCopyingPreview, showToast, onBeforeCapture]);

  /** Captures an explicit SVG region (used by 1-click "Capture Visible View" inside Copy Zoom mode) */
  const copyRegion = useCallback(
    async (crop: SnapshotCropRegion, label = 'Zoomed view') => {
      if (isCopyingPreview) return;
      onBeforeCapture?.();
      setCropDraft(null);
      setIsCropMode(false);
      setIsCopyingPreview(true);
      try {
        const clampedX = Math.max(0, Math.min(document.artboard.width - 1, Math.round(crop.x)));
        const clampedY = Math.max(0, Math.min(document.artboard.height - 1, Math.round(crop.y)));
        const clampedW = Math.max(
          8,
          Math.min(document.artboard.width - clampedX, Math.round(crop.width))
        );
        const clampedH = Math.max(
          8,
          Math.min(document.artboard.height - clampedY, Math.round(crop.height))
        );
        const dataUrl = await defaultBrowserRenderAdapter.renderSnapshotBase64(
          document,
          1536,
          { x: clampedX, y: clampedY, width: clampedW, height: clampedH },
          { format: 'png', maxDim: 1536 }
        );
        const ok = await copyPngDataUrlToClipboard(dataUrl);
        if (ok) {
          showToast(`${label} copied (${clampedW}×${clampedH}) — paste into Gemini!`);
        } else {
          showToast('Clipboard write blocked — allow clipboard access in browser');
        }
      } catch {
        showToast('Failed to render zoomed snapshot');
      } finally {
        setIsCopyingPreview(false);
      }
    },
    [document, isCopyingPreview, onBeforeCapture, showToast]
  );

  const handleCropPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      // Allow Space + Left-Drag or Middle-Mouse drag to bubble cleanly to CanvasStage for live panning!
      if (!isCropMode || e.button !== 0 || isPanOverrideActive) return;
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
    [
      isCropMode,
      isPanOverrideActive,
      clientToSvgCoords,
      document.artboard.width,
      document.artboard.height,
    ]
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

      if (finalRect.width < 8 || finalRect.height < 8) {
        showToast('Drag a region to capture — or hold Space + Drag to pan first');
        return;
      }

      await copyRegion(finalRect, 'Cropped region');
    },
    [
      isCropMode,
      cropDraft,
      clientToSvgCoords,
      document.artboard.width,
      document.artboard.height,
      copyRegion,
      showToast,
    ]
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
    copyRegion,
    handleCropPointerDown,
    handleCropPointerMove,
    handleCropPointerUp,
  };
}

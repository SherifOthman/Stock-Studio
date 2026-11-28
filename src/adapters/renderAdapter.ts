import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { buildAnimatedSvgFrame, prepareExportSvg } from '../core/document/svgEngine';
import { ArtboardBackgroundMode, SnapshotCropRegion, StudioDocument } from '../core/types';
import { StudioBridgeAdapter } from './bridgeAdapter';

export interface SvgExportOptions {
  filename: string;
  backgroundMode: ArtboardBackgroundMode;
  flattenOpacity: boolean;
  includeHiddenLayers: boolean;
}

export interface ImageExportOptions {
  filename: string;
  format: 'png' | 'jpg';
  resolutionPreset: '2k' | '4k' | 'native';
  backgroundMode: ArtboardBackgroundMode;
  quality?: number;
}

export interface VideoExportOptions {
  filename: string;
  resolutionPreset: '1080p' | '4k';
  fps: 30 | 60;
  duration: number;
  seamlessLoop: boolean;
  backgroundMode: ArtboardBackgroundMode;
  onProgress?: (progress: number, statusText: string) => void;
  signal?: AbortSignal;
}

export interface StudioRenderAdapter {
  readonly kind: 'browser' | 'native-desktop';
  readonly supportsProRes4444: boolean;
  exportSvg(doc: StudioDocument, options: SvgExportOptions): Promise<Blob>;
  exportImage(doc: StudioDocument, options: ImageExportOptions): Promise<Blob>;
  exportVideo(
    doc: StudioDocument,
    options: VideoExportOptions
  ): Promise<{ blob: Blob; mimeType: string; extension: string }>;
  renderSnapshotBase64(
    doc: StudioDocument,
    maxWidth?: number,
    crop?: SnapshotCropRegion
  ): Promise<string>;
}

function computeTargetDimensions(
  artboardWidth: number,
  artboardHeight: number,
  maxLongEdge: number
): { width: number; height: number } {
  const aspect = artboardWidth / artboardHeight;
  let w: number;
  let h: number;
  if (aspect >= 1) {
    w = maxLongEdge;
    h = Math.round(maxLongEdge / aspect);
  } else {
    h = maxLongEdge;
    w = Math.round(maxLongEdge * aspect);
  }
  // H.264 / WebCodecs requires even pixel dimensions
  return {
    width: w % 2 === 0 ? w : w - 1,
    height: h % 2 === 0 ? h : h - 1,
  };
}

function svgStringToImage(svgString: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to rasterize SVG frame onto canvas'));
    };
    img.src = url;
  });
}

async function drawSvgToCanvas(
  ctx: CanvasRenderingContext2D,
  svgString: string,
  width: number,
  height: number,
  backgroundMode: ArtboardBackgroundMode,
  backgroundColor: string
): Promise<void> {
  ctx.clearRect(0, 0, width, height);
  if (backgroundMode === 'solid') {
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, width, height);
  } else if (backgroundMode === 'black') {
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);
  } else if (backgroundMode === 'chroma-green') {
    ctx.fillStyle = '#00FF00';
    ctx.fillRect(0, 0, width, height);
  }

  const img = await svgStringToImage(svgString);
  ctx.drawImage(img, 0, 0, width, height);
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export class BrowserRenderAdapter implements StudioRenderAdapter {
  readonly kind = 'browser' as const;
  readonly supportsProRes4444 = false;

  async exportSvg(doc: StudioDocument, options: SvgExportOptions): Promise<Blob> {
    const prepared = prepareExportSvg(doc.svgString, {
      backgroundMode: options.backgroundMode,
      backgroundColor: doc.artboard.backgroundColor,
      flattenOpacity: options.flattenOpacity,
      includeHiddenLayers: options.includeHiddenLayers,
    });
    return new Blob([prepared], { type: 'image/svg+xml;charset=utf-8' });
  }

  async exportImage(doc: StudioDocument, options: ImageExportOptions): Promise<Blob> {
    const targetLongEdge =
      options.resolutionPreset === '2k'
        ? 2560
        : options.resolutionPreset === '4k'
          ? 3840
          : Math.max(doc.artboard.width, doc.artboard.height);

    const dims =
      options.resolutionPreset === 'native'
        ? { width: doc.artboard.width, height: doc.artboard.height }
        : computeTargetDimensions(doc.artboard.width, doc.artboard.height, targetLongEdge);

    const effectiveBg: ArtboardBackgroundMode =
      options.format === 'jpg' && options.backgroundMode === 'transparent'
        ? 'solid'
        : options.backgroundMode;

    const preparedSvg = prepareExportSvg(doc.svgString, {
      backgroundMode: effectiveBg,
      backgroundColor: doc.artboard.backgroundColor,
      flattenOpacity: false,
      includeHiddenLayers: false,
    });

    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not acquire 2D canvas context');

    await drawSvgToCanvas(
      ctx,
      preparedSvg,
      dims.width,
      dims.height,
      effectiveBg,
      doc.artboard.backgroundColor
    );

    const mime = options.format === 'jpg' ? 'image/jpeg' : 'image/png';
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Image encoding failed'));
        },
        mime,
        options.quality ?? 0.96
      );
    });
  }

  async renderSnapshotBase64(
    doc: StudioDocument,
    maxWidth = 1280,
    crop?: SnapshotCropRegion
  ): Promise<string> {
    const srcWidth = crop ? Math.max(1, crop.width) : doc.artboard.width;
    const srcHeight = crop ? Math.max(1, crop.height) : doc.artboard.height;
    const dims = computeTargetDimensions(srcWidth, srcHeight, maxWidth);
    let preparedSvg = prepareExportSvg(doc.svgString, {
      backgroundMode: doc.artboard.backgroundMode,
      backgroundColor: doc.artboard.backgroundColor,
      flattenOpacity: false,
      includeHiddenLayers: false,
    });

    if (crop) {
      preparedSvg = preparedSvg.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
        const cleaned = attrs
          .replace(/\s+viewBox\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+width\s*=\s*"[^"]*"/gi, '')
          .replace(/\s+height\s*=\s*"[^"]*"/gi, '');
        return `<svg${cleaned} viewBox="${crop.x} ${crop.y} ${srcWidth} ${srcHeight}" width="${dims.width}" height="${dims.height}">`;
      });
    }

    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    await drawSvgToCanvas(
      ctx,
      preparedSvg,
      dims.width,
      dims.height,
      doc.artboard.backgroundMode,
      doc.artboard.backgroundColor
    );
    return canvas.toDataURL('image/png');
  }

  async exportVideo(
    doc: StudioDocument,
    options: VideoExportOptions
  ): Promise<{ blob: Blob; mimeType: string; extension: string }> {
    const maxEdge = options.resolutionPreset === '4k' ? 3840 : 1920;
    const { width, height } = computeTargetDimensions(
      doc.artboard.width,
      doc.artboard.height,
      maxEdge
    );

    const supportsWebCodecs =
      typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';

    // Transparent alpha requires WebM VP9 alpha; opaque backgrounds prefer crisp WebCodecs H.264 MP4
    if (options.backgroundMode !== 'transparent' && supportsWebCodecs) {
      try {
        const mp4Blob = await this.encodeMp4WebCodecs(doc, width, height, options);
        return { blob: mp4Blob, mimeType: 'video/mp4', extension: 'mp4' };
      } catch (err) {
        if (options.signal?.aborted) throw err;
        // Fallback smoothly to MediaRecorder WebM if hardware H.264 encoder is unavailable
      }
    }

    const webmBlob = await this.encodeWebmMediaRecorder(doc, width, height, options);
    return { blob: webmBlob, mimeType: 'video/webm', extension: 'webm' };
  }

  private async encodeMp4WebCodecs(
    doc: StudioDocument,
    width: number,
    height: number,
    options: VideoExportOptions
  ): Promise<Blob> {
    const codecCandidates = ['avc1.640028', 'avc1.4d002a', 'avc1.42001f'];
    let selectedCodec: string | null = null;
    const bitrate = width >= 3000 ? 18_000_000 : 10_000_000;

    for (const codec of codecCandidates) {
      const check = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate,
        framerate: options.fps,
      });
      if (check.supported) {
        selectedCodec = codec;
        break;
      }
    }
    if (!selectedCodec) {
      throw new Error('No supported H.264 WebCodecs profile available');
    }

    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: {
        codec: 'avc',
        width,
        height,
      },
      fastStart: 'in-memory',
    });

    let encoderError: Error | null = null;
    const encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (e) => {
        encoderError = e instanceof Error ? e : new Error(String(e));
      },
    });

    encoder.configure({
      codec: selectedCodec,
      width,
      height,
      bitrate,
      framerate: options.fps,
    });

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D Canvas unavailable');

    const totalFrames = Math.max(1, Math.round(options.duration * options.fps));
    const frameDurationUs = Math.round(1_000_000 / options.fps);

    for (let i = 0; i < totalFrames; i++) {
      if (options.signal?.aborted) {
        encoder.close();
        throw new Error('Export cancelled');
      }
      if (encoderError) {
        encoder.close();
        throw encoderError;
      }

      const t = options.seamlessLoop
        ? i / totalFrames
        : totalFrames > 1
          ? i / (totalFrames - 1)
          : 0;

      const frameSvg = buildAnimatedSvgFrame(
        doc.svgString,
        doc.motions,
        t,
        options.seamlessLoop,
        options.backgroundMode,
        doc.artboard.backgroundColor
      );

      await drawSvgToCanvas(
        ctx,
        frameSvg,
        width,
        height,
        options.backgroundMode,
        doc.artboard.backgroundColor
      );

      const frame = new VideoFrame(canvas, {
        timestamp: i * frameDurationUs,
        duration: frameDurationUs,
      });

      const keyFrame = i % options.fps === 0;
      encoder.encode(frame, { keyFrame });
      frame.close();

      // Prevent encoder queue overflow on high resolutions
      while (encoder.encodeQueueSize > 8) {
        await new Promise((r) => setTimeout(r, 8));
      }

      options.onProgress?.(
        (i + 1) / totalFrames,
        `Encoding MP4 frame ${i + 1} / ${totalFrames}`
      );
    }

    await encoder.flush();
    encoder.close();
    muxer.finalize();

    return new Blob([target.buffer], { type: 'video/mp4' });
  }

  private async encodeWebmMediaRecorder(
    doc: StudioDocument,
    width: number,
    height: number,
    options: VideoExportOptions
  ): Promise<Blob> {
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('Browser video recording is not supported in this environment');
    }

    const mimeCandidates = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ];
    const mimeType =
      mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? 'video/webm';

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: options.backgroundMode === 'transparent' });
    if (!ctx) throw new Error('2D Canvas unavailable');

    const stream = canvas.captureStream(options.fps);
    const recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: width >= 3000 ? 16_000_000 : 8_000_000,
    });

    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunks.push(ev.data);
    };

    const stopped = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
      recorder.onerror = () => reject(new Error('MediaRecorder encoding failed'));
    });

    const totalFrames = Math.max(1, Math.round(options.duration * options.fps));
    const frameIntervalMs = 1000 / options.fps;

    recorder.start();

    for (let i = 0; i < totalFrames; i++) {
      if (options.signal?.aborted) {
        recorder.stop();
        throw new Error('Export cancelled');
      }

      const frameStart = performance.now();
      const t = options.seamlessLoop
        ? i / totalFrames
        : totalFrames > 1
          ? i / (totalFrames - 1)
          : 0;

      const frameSvg = buildAnimatedSvgFrame(
        doc.svgString,
        doc.motions,
        t,
        options.seamlessLoop,
        options.backgroundMode,
        doc.artboard.backgroundColor
      );

      await drawSvgToCanvas(
        ctx,
        frameSvg,
        width,
        height,
        options.backgroundMode,
        doc.artboard.backgroundColor
      );

      options.onProgress?.(
        (i + 1) / totalFrames,
        `Recording WebM frame ${i + 1} / ${totalFrames}`
      );

      const elapsed = performance.now() - frameStart;
      const waitMs = Math.max(4, frameIntervalMs - elapsed);
      await new Promise((r) => setTimeout(r, waitMs));
    }

    recorder.stop();
    return stopped;
  }
}

/**
 * Cleanly typed Desktop / Local Companion Render Adapter stub.
 * Automatically activates when `StudioBridgeAdapter` is connected to a Local Companion
 * Node.js server with Native FFmpeg (enabling 4K 60fps Apple ProRes 4444 MOV with alpha).
 */
export class NativeDesktopRenderAdapter implements StudioRenderAdapter {
  readonly kind = 'native-desktop' as const;
  readonly supportsProRes4444 = true;
  private bridge: StudioBridgeAdapter;
  private fallback: BrowserRenderAdapter;

  constructor(bridge: StudioBridgeAdapter, fallback: BrowserRenderAdapter) {
    this.bridge = bridge;
    this.fallback = fallback;
  }

  exportSvg(doc: StudioDocument, options: SvgExportOptions): Promise<Blob> {
    return this.fallback.exportSvg(doc, options);
  }

  exportImage(doc: StudioDocument, options: ImageExportOptions): Promise<Blob> {
    return this.fallback.exportImage(doc, options);
  }

  renderSnapshotBase64(
    doc: StudioDocument,
    maxWidth?: number,
    crop?: SnapshotCropRegion
  ): Promise<string> {
    return this.fallback.renderSnapshotBase64(doc, maxWidth, crop);
  }

  async exportVideo(
    doc: StudioDocument,
    options: VideoExportOptions
  ): Promise<{ blob: Blob; mimeType: string; extension: string }> {
    if (!this.bridge.isConnected()) {
      return this.fallback.exportVideo(doc, options);
    }

    options.onProgress?.(0.1, 'Dispatching 4K ProRes 4444 job to Local FFmpeg Companion...');
    const response = await this.bridge.requestNativeRender({
      document: doc,
      fps: options.fps,
      duration: options.duration,
      resolutionPreset: options.resolutionPreset,
      backgroundMode: options.backgroundMode,
      codec: 'prores_4444',
    });

    if (response.downloadUrl) {
      const res = await fetch(response.downloadUrl);
      const blob = await res.blob();
      options.onProgress?.(1, 'ProRes 4444 MOV ready');
      return { blob, mimeType: 'video/quicktime', extension: 'mov' };
    }

    return this.fallback.exportVideo(doc, options);
  }
}

export const defaultBrowserRenderAdapter = new BrowserRenderAdapter();

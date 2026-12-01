import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  Film,
  Image as ImageIcon,
  Link2,
  Unlink2,
  XCircle,
} from 'lucide-react';
import { ImageExportOptions, triggerBlobDownload } from '../../adapters/renderAdapter';
import { Button } from '../../components/ui/shadcn/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/shadcn/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/shadcn/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/shadcn/tabs';
import { StudioInput, StudioSwitch } from '../../components/ui/StudioControls';
import { ENABLE_MOTION_STUDIO } from '../../core/config/features';
import { ArtboardBackgroundMode } from '../../core/types';
import { useStudioStore } from '../../store/useStudioStore';

type ExportTab = 'svg' | 'image' | 'video';
type ImageResPreset = ImageExportOptions['resolutionPreset'];

export const ExportDialog: React.FC = () => {
  const open = useStudioStore((s) => s.exportOpen);
  const setOpen = useStudioStore((s) => s.setExportOpen);
  const mode = useStudioStore((s) => s.mode);
  const doc = useStudioStore((s) => s.document);
  const auditReport = useStudioStore((s) => s.auditReport);
  const playback = useStudioStore((s) => s.playback);
  const flushLiveReveal = useStudioStore((s) => s.flushLiveReveal);
  const getActiveRenderAdapter = useStudioStore((s) => s.getActiveRenderAdapter);

  const allowVideo = ENABLE_MOTION_STUDIO && mode === 'motion';
  const [tab, setTab] = useState<ExportTab>('svg');

  // SVG Options (Microstock EPS-10 Safe defaults clipToArtboard=true for stock safety)
  const [svgMicrostockSafe, setSvgMicrostockSafe] = useState(true);
  const [svgFlatten, setSvgFlatten] = useState(false);
  const [svgClipToArtboard, setSvgClipToArtboard] = useState(true);
  const [svgIncludeHidden, setSvgIncludeHidden] = useState(false);
  const [svgBgMode, setSvgBgMode] = useState<ArtboardBackgroundMode>('solid');

  // Image Options (1080p, 4K, 16 MP, Native, Custom W×H)
  const [imgFormat, setImgFormat] = useState<'png' | 'jpg'>('png');
  const [imgRes, setImgRes] = useState<ImageResPreset>('4k');
  const [jpgQuality, setJpgQuality] = useState<number>(96);
  const [customWidth, setCustomWidth] = useState<number>(doc.artboard.width);
  const [customHeight, setCustomHeight] = useState<number>(doc.artboard.height);
  const [lockAspect, setLockAspect] = useState(true);
  const [imgBgMode, setImgBgMode] = useState<ArtboardBackgroundMode>('solid');

  // Video Options (Motion Studio only)
  const [vidRes, setVidRes] = useState<'1080p' | '4k'>('1080p');
  const [vidFps, setVidFps] = useState<30 | 60>(playback.fps);
  const [vidDuration, setVidDuration] = useState<number>(playback.duration);
  const [vidSeamless, setVidSeamless] = useState<boolean>(playback.seamlessLoop);
  const [vidBgMode, setVidBgMode] = useState<ArtboardBackgroundMode>('solid');

  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const artboardRatio = useMemo(
    () => doc.artboard.width / Math.max(1, doc.artboard.height),
    [doc.artboard.width, doc.artboard.height]
  );

  useEffect(() => {
    if (open) {
      setCustomWidth(doc.artboard.width);
      setCustomHeight(doc.artboard.height);
      setStatusText(null);
      setErrorText(null);
    }
  }, [open, doc.artboard.width, doc.artboard.height]);

  useEffect(() => {
    if (!allowVideo && tab === 'video') {
      setTab('svg');
    }
  }, [allowVideo, tab]);

  const resolvedImageDims = useMemo(() => {
    const aspect = artboardRatio;
    if (imgRes === 'custom') {
      return {
        w: Math.max(64, Math.min(8192, Math.round(customWidth || doc.artboard.width))),
        h: Math.max(64, Math.min(8192, Math.round(customHeight || doc.artboard.height))),
      };
    }
    if (imgRes === 'native') {
      return { w: doc.artboard.width, h: doc.artboard.height };
    }
    if (imgRes === '16mp') {
      const targetPixels = 16_000_000;
      const w = Math.max(64, Math.round(Math.sqrt(targetPixels * aspect)));
      const h = Math.max(64, Math.round(w / aspect));
      return { w, h };
    }
    const maxEdge = imgRes === '4k' ? 3840 : imgRes === '2k' ? 2560 : 1920;
    if (aspect >= 1) {
      return { w: maxEdge, h: Math.max(64, Math.round(maxEdge / aspect)) };
    }
    return { w: Math.max(64, Math.round(maxEdge * aspect)), h: maxEdge };
  }, [imgRes, customWidth, customHeight, doc.artboard.width, doc.artboard.height, artboardRatio]);

  const safeBaseName =
    doc.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'vectormotion-asset';

  const handleExportSvg = async () => {
    flushLiveReveal();
    setBusy(true);
    setErrorText(null);
    setStatusText('Building clean SVG...');
    try {
      const adapter = getActiveRenderAdapter();
      const effectiveFlatten = svgMicrostockSafe ? true : svgFlatten;
      const effectiveClip = svgMicrostockSafe ? true : svgClipToArtboard;
      const blob = await adapter.exportSvg(doc, {
        filename: `${safeBaseName}.svg`,
        backgroundMode: svgBgMode,
        flattenOpacity: effectiveFlatten,
        includeHiddenLayers: svgIncludeHidden,
        clipToArtboard: effectiveClip,
      });
      triggerBlobDownload(blob, `${safeBaseName}.svg`);
      setStatusText(`Saved ${safeBaseName}.svg`);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'SVG export failed');
    } finally {
      setBusy(false);
    }
  };

  const handleExportImage = async () => {
    flushLiveReveal();
    setBusy(true);
    setErrorText(null);
    const suffix =
      imgRes === 'custom' ? `${resolvedImageDims.w}x${resolvedImageDims.h}` : imgRes;
    setStatusText(
      `Rendering ${resolvedImageDims.w}×${resolvedImageDims.h} ${imgFormat.toUpperCase()}...`
    );
    try {
      const adapter = getActiveRenderAdapter();
      const blob = await adapter.exportImage(doc, {
        filename: `${safeBaseName}-${suffix}.${imgFormat}`,
        format: imgFormat,
        resolutionPreset: imgRes,
        customWidth: imgRes === 'custom' ? resolvedImageDims.w : undefined,
        customHeight: imgRes === 'custom' ? resolvedImageDims.h : undefined,
        backgroundMode: imgFormat === 'jpg' && imgBgMode === 'transparent' ? 'solid' : imgBgMode,
        quality: imgFormat === 'jpg' ? jpgQuality / 100 : undefined,
      });
      triggerBlobDownload(blob, `${safeBaseName}-${suffix}.${imgFormat}`);
      setStatusText(`Saved ${safeBaseName}-${suffix}.${imgFormat}`);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Image export failed');
    } finally {
      setBusy(false);
    }
  };

  const handleExportVideo = async () => {
    flushLiveReveal();
    setBusy(true);
    setProgress(0);
    setErrorText(null);
    setStatusText('Encoding video...');
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const adapter = getActiveRenderAdapter();
      const result = await adapter.exportVideo(doc, {
        filename: `${safeBaseName}-${vidRes}`,
        resolutionPreset: vidRes,
        fps: vidFps,
        duration: vidDuration,
        seamlessLoop: vidSeamless,
        backgroundMode: vidBgMode,
        signal: controller.signal,
        onProgress: (p, label) => {
          setProgress(p);
          setStatusText(label);
        },
      });
      triggerBlobDownload(
        result.blob,
        `${safeBaseName}-${vidRes}-${vidFps}fps.${result.extension}`
      );
      setStatusText(`Saved ${safeBaseName}-${vidRes}-${vidFps}fps.${result.extension}`);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Video export failed');
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  const handleCustomWidthChange = (raw: string) => {
    const val = parseInt(raw, 10);
    if (!Number.isFinite(val)) return;
    setCustomWidth(val);
    if (lockAspect && val > 0) {
      setCustomHeight(Math.max(64, Math.round(val / artboardRatio)));
    }
  };

  const handleCustomHeightChange = (raw: string) => {
    const val = parseInt(raw, 10);
    if (!Number.isFinite(val)) return;
    setCustomHeight(val);
    if (lockAspect && val > 0) {
      setCustomWidth(Math.max(64, Math.round(val * artboardRatio)));
    }
  };

  const hasWebCodecs = typeof VideoEncoder !== 'undefined';

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) setOpen(next);
      }}
    >
      <DialogContent className="max-w-lg p-0">
        <DialogHeader>
          <DialogTitle>Export Artwork</DialogTitle>
          <DialogDescription className="font-mono tabular-nums text-[11px]">
            {doc.name} · {doc.artboard.width}×{doc.artboard.height}
          </DialogDescription>
        </DialogHeader>

        <div className="p-5 flex flex-col gap-4">
          <Tabs
            value={tab}
            onValueChange={(v) => {
              if (busy) return;
              setTab(v as ExportTab);
              setErrorText(null);
              setStatusText(null);
            }}
          >
            <TabsList className={`w-full grid ${allowVideo ? 'grid-cols-3' : 'grid-cols-2'}`}>
              <TabsTrigger value="svg">
                <FileCode2 className="w-3.5 h-3.5" />
                Clean SVG
              </TabsTrigger>
              <TabsTrigger value="image">
                <ImageIcon className="w-3.5 h-3.5" />
                PNG / JPG
              </TabsTrigger>
              {allowVideo && (
                <TabsTrigger value="video">
                  <Film className="w-3.5 h-3.5" />
                  Video
                </TabsTrigger>
              )}
            </TabsList>

            {/* TAB 1: Clean SVG */}
            <TabsContent value="svg" className="mt-4 flex flex-col gap-3">
              {(() => {
                const rasterRiskCount = auditReport.issues.filter(
                  (i) => i.code === 'EPS10_RASTER_RISK'
                ).length;
                const bleedCount = auditReport.issues.filter(
                  (i) => i.code === 'ARTBOARD_BLEED_CLIP_OR_RECT'
                ).length;
                return (
                  <div
                    className={`rounded-md border px-3 py-2 flex flex-col gap-1 text-xs font-medium ${
                      auditReport.status === 'PASS'
                        ? 'bg-[#0F241D] border-[#1D5440] text-[#6EE7B7]'
                        : auditReport.status === 'WARN'
                          ? 'bg-[#251E11] border-[#59441C] text-[#FCD34D]'
                          : 'bg-[#2A151B] border-[#5C2332] text-[#FCA5A5]'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      {auditReport.status === 'PASS' ? (
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                      ) : auditReport.status === 'WARN' ? (
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                      ) : (
                        <XCircle className="w-4 h-4 shrink-0" />
                      )}
                      <span>Stock Audit: {auditReport.status}</span>
                    </div>
                    {(rasterRiskCount > 0 || bleedCount > 0) && (
                      <div className="text-[11px] font-normal opacity-90 pl-6">
                        {rasterRiskCount > 0
                          ? `${rasterRiskCount} EPS-10 alpha-gradient raster trigger(s) detected — Microstock EPS-10 Safe will bake them opaque.`
                          : null}
                        {rasterRiskCount > 0 && bleedCount > 0 ? ' ' : null}
                        {bleedCount > 0
                          ? `${bleedCount} artboard bleed element(s) — Clip to Artboard will contain bounds.`
                          : null}
                      </div>
                    )}
                  </div>
                );
              })()}

              <div className="flex flex-col gap-3 bg-[#151A25] border border-[#222A3C] rounded-lg p-3.5">
                <div className="flex items-center justify-between gap-4 pb-2.5 border-b border-[#222A3C]">
                  <div className="flex flex-col">
                    <span className="text-xs font-semibold text-[#E6ECF8]">
                      Microstock EPS-10 Safe
                    </span>
                    <span className="text-[11px] text-[#7D89A6]">
                      Clips to artboard &amp; bakes alpha gradients to 100% opaque vectors
                    </span>
                  </div>
                  <StudioSwitch
                    checked={svgMicrostockSafe}
                    onCheckedChange={(checked) => {
                      setSvgMicrostockSafe(checked);
                      if (checked) {
                        setSvgClipToArtboard(true);
                        setSvgFlatten(true);
                      }
                    }}
                    aria-label="Microstock EPS-10 Safe"
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <span className="text-xs text-[#E6ECF8]">Backdrop</span>
                  <Select
                    value={svgBgMode}
                    onValueChange={(v) => setSvgBgMode(v as ArtboardBackgroundMode)}
                  >
                    <SelectTrigger aria-label="SVG Backdrop" className="w-44 h-7 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="solid">Solid Artboard</SelectItem>
                      <SelectItem value="transparent">Transparent (No BG)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex items-center justify-between pt-2.5 border-t border-[#222A3C]">
                  <span className="text-xs text-[#E6ECF8]">
                    Flatten Opacity (EPS-10 Solid RGB)
                  </span>
                  <StudioSwitch
                    checked={svgMicrostockSafe || svgFlatten}
                    onCheckedChange={(checked) => {
                      setSvgFlatten(checked);
                      if (!checked) setSvgMicrostockSafe(false);
                    }}
                    aria-label="Flatten Opacity"
                  />
                </div>

                <div className="flex items-center justify-between pt-2.5 border-t border-[#222A3C]">
                  <span className="text-xs text-[#E6ECF8]">Clip to Artboard</span>
                  <StudioSwitch
                    checked={svgMicrostockSafe || svgClipToArtboard}
                    onCheckedChange={(checked) => {
                      setSvgClipToArtboard(checked);
                      if (!checked) setSvgMicrostockSafe(false);
                    }}
                    aria-label="Clip to Artboard"
                  />
                </div>

                <div className="flex items-center justify-between pt-2.5 border-t border-[#222A3C]">
                  <span className="text-xs text-[#E6ECF8]">Include Hidden Layers</span>
                  <StudioSwitch
                    checked={svgIncludeHidden}
                    onCheckedChange={setSvgIncludeHidden}
                    aria-label="Include Hidden Layers"
                  />
                </div>
              </div>

              <Button
                variant="default"
                size="md"
                disabled={busy}
                onClick={() => void handleExportSvg()}
              >
                <Download className="w-4 h-4" />
                Download Clean SVG
              </Button>
            </TabsContent>

            {/* TAB 2: Flexible Raster PNG / JPG */}
            <TabsContent value="image" className="mt-4 flex flex-col gap-3">
              <div className="grid grid-cols-2 gap-3 bg-[#151A25] border border-[#222A3C] rounded-lg p-3.5">
                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] text-[#8B97B4]">Format</span>
                  <Select
                    value={imgFormat}
                    onValueChange={(v) => {
                      const fmt = v as 'png' | 'jpg';
                      setImgFormat(fmt);
                      if (fmt === 'jpg' && imgBgMode === 'transparent') {
                        setImgBgMode('solid');
                      }
                    }}
                  >
                    <SelectTrigger aria-label="Image Format">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="png">PNG (Lossless / Alpha)</SelectItem>
                      <SelectItem value="jpg">JPG (96% Quality)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] text-[#8B97B4]">Resolution</span>
                  <Select
                    value={imgRes}
                    onValueChange={(v) => setImgRes(v as ImageResPreset)}
                  >
                    <SelectTrigger aria-label="Image Resolution">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="1080p">1080p HD (1920px)</SelectItem>
                      <SelectItem value="4k">4K UHD (3840px)</SelectItem>
                      <SelectItem value="16mp">16 MP Stock</SelectItem>
                      <SelectItem value="native">
                        Native ({doc.artboard.width}×{doc.artboard.height})
                      </SelectItem>
                      <SelectItem value="custom">Custom W × H...</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {imgRes === 'custom' && (
                  <div className="col-span-2 flex items-end gap-2 pt-1">
                    <div className="flex-1 flex flex-col gap-1">
                      <span className="text-[10px] text-[#7D89A6]">Width (px)</span>
                      <StudioInput
                        type="number"
                        min={64}
                        max={8192}
                        value={customWidth}
                        onChange={(e) => handleCustomWidthChange(e.target.value)}
                        aria-label="Custom Export Width"
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <Button
                      variant={lockAspect ? 'secondary' : 'ghost'}
                      size="icon-sm"
                      onClick={() => setLockAspect((v) => !v)}
                      title={lockAspect ? 'Aspect ratio locked' : 'Aspect ratio unlocked'}
                      aria-label={lockAspect ? 'Unlock aspect ratio' : 'Lock aspect ratio'}
                    >
                      {lockAspect ? (
                        <Link2 className="w-3.5 h-3.5 text-[#60A5FA]" />
                      ) : (
                        <Unlink2 className="w-3.5 h-3.5" />
                      )}
                    </Button>
                    <div className="flex-1 flex flex-col gap-1">
                      <span className="text-[10px] text-[#7D89A6]">Height (px)</span>
                      <StudioInput
                        type="number"
                        min={64}
                        max={8192}
                        value={customHeight}
                        onChange={(e) => handleCustomHeightChange(e.target.value)}
                        aria-label="Custom Export Height"
                        className="font-mono tabular-nums"
                      />
                    </div>
                  </div>
                )}

                <div className="col-span-2 flex flex-col gap-1.5">
                  <span className="text-[11px] text-[#8B97B4]">Backdrop</span>
                  <Select
                    value={imgFormat === 'jpg' && imgBgMode === 'transparent' ? 'solid' : imgBgMode}
                    onValueChange={(v) => setImgBgMode(v as ArtboardBackgroundMode)}
                  >
                    <SelectTrigger aria-label="Image Backdrop">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="solid">Solid Artboard</SelectItem>
                      {imgFormat === 'png' && (
                        <SelectItem value="transparent">Transparent Alpha</SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                </div>

                {imgFormat === 'jpg' && (
                  <div className="col-span-2 flex flex-col gap-1.5 pt-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[#8B97B4]">JPG Quality</span>
                      <span className="font-mono tabular-nums text-[#E6ECF8]">{jpgQuality}%</span>
                    </div>
                    <input
                      type="range"
                      min={60}
                      max={100}
                      step={1}
                      value={jpgQuality}
                      onChange={(e) => setJpgQuality(Number(e.target.value))}
                      aria-label="JPG Compression Quality"
                      className="studio-range w-full"
                    />
                  </div>
                )}

                <div className="col-span-2 pt-2 border-t border-[#222A3C] flex items-center justify-between text-[11px] text-[#7D89A6]">
                  <span>Output Dimensions</span>
                  <span className="font-mono tabular-nums text-[#E6ECF8]">
                    {resolvedImageDims.w} × {resolvedImageDims.h} px (
                    {((resolvedImageDims.w * resolvedImageDims.h) / 1_000_000).toFixed(1)} MP)
                  </span>
                </div>
              </div>

              <Button
                variant="default"
                size="md"
                disabled={busy}
                onClick={() => void handleExportImage()}
              >
                <Download className="w-4 h-4" />
                Export {resolvedImageDims.w}×{resolvedImageDims.h} {imgFormat.toUpperCase()}
              </Button>
            </TabsContent>

            {/* TAB 3: Video (Only when ENABLE_MOTION_STUDIO && mode === 'motion') */}
            {allowVideo && (
              <TabsContent value="video" className="mt-4 flex flex-col gap-3">
                <div className="grid grid-cols-2 gap-3 bg-[#151A25] border border-[#222A3C] rounded-lg p-3.5">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] text-[#8B97B4]">Resolution</span>
                    <Select
                      value={vidRes}
                      onValueChange={(v) => setVidRes(v as '1080p' | '4k')}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="1080p">1080p HD</SelectItem>
                        <SelectItem value="4k">4K UHD</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] text-[#8B97B4]">Frame Rate</span>
                    <Select
                      value={String(vidFps)}
                      onValueChange={(v) => setVidFps(Number(v) as 30 | 60)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="30">30 fps</SelectItem>
                        <SelectItem value="60">60 fps</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] text-[#8B97B4]">Duration</span>
                    <Select
                      value={String(vidDuration)}
                      onValueChange={(v) => setVidDuration(Number(v))}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {[3, 5, 8, 10, 15].map((s) => (
                          <SelectItem key={s} value={String(s)}>
                            {s}s
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] text-[#8B97B4]">Backdrop</span>
                    <Select
                      value={vidBgMode}
                      onValueChange={(v) => setVidBgMode(v as ArtboardBackgroundMode)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="solid">Solid (MP4)</SelectItem>
                        <SelectItem value="black">Black #000000</SelectItem>
                        <SelectItem value="chroma-green">Chroma #00FF00</SelectItem>
                        <SelectItem value="transparent">Alpha (WebM)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="col-span-2 flex items-center justify-between pt-2 border-t border-[#222A3C]">
                    <span className="text-xs text-[#E6ECF8]">Seamless Loop</span>
                    <StudioSwitch
                      checked={vidSeamless}
                      onCheckedChange={setVidSeamless}
                      aria-label="Seamless Loop"
                    />
                  </div>

                  <div className="col-span-2 text-[11px] text-[#7D89A6] font-mono">
                    Encoder:{' '}
                    <span className="text-[#CBD5E1]">
                      {vidBgMode === 'transparent'
                        ? 'WebM VP9 Alpha'
                        : hasWebCodecs
                          ? 'WebCodecs H.264 MP4'
                          : 'MediaRecorder WebM'}
                    </span>
                  </div>
                </div>

                {busy && (
                  <div className="flex flex-col gap-1.5">
                    <div className="h-1.5 rounded-full bg-[#1A1F2E] overflow-hidden">
                      <div
                        style={{ width: `${Math.round(progress * 100)}%` }}
                        className="h-full bg-[#3B82F6] transition-all duration-150"
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-[#9BA6C0] font-mono tabular-nums">
                      <span>{statusText}</span>
                      <span>{Math.round(progress * 100)}%</span>
                    </div>
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <Button
                    variant="default"
                    size="md"
                    className="flex-1"
                    disabled={busy}
                    onClick={() => void handleExportVideo()}
                  >
                    <Film className="w-4 h-4" />
                    {busy ? 'Rendering...' : 'Export Video'}
                  </Button>
                  {busy && (
                    <Button
                      variant="destructive"
                      size="md"
                      onClick={() => abortRef.current?.abort()}
                    >
                      Cancel
                    </Button>
                  )}
                </div>
              </TabsContent>
            )}
          </Tabs>

          {!busy && statusText && (
            <div className="text-xs text-[#6EE7B7] bg-[#0F241D] border border-[#1D5440] rounded-md px-3 py-2">
              {statusText}
            </div>
          )}

          {errorText && (
            <div className="text-xs text-[#FCA5A5] bg-[#2A151B] border border-[#5C2332] rounded-md px-3 py-2">
              {errorText}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};

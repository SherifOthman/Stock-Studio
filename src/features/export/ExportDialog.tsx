import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  Film,
  Image as ImageIcon,
  XCircle,
} from 'lucide-react';
import { triggerBlobDownload } from '../../adapters/renderAdapter';
import { Button, CustomSelect, Modal, Switch } from '../../components/ui/Primitives';
import { ArtboardBackgroundMode } from '../../core/types';
import { useStudioStore } from '../../store/useStudioStore';

type ExportTab = 'svg' | 'image' | 'video';

export const ExportDialog: React.FC = () => {
  const open = useStudioStore((s) => s.exportOpen);
  const setOpen = useStudioStore((s) => s.setExportOpen);
  const mode = useStudioStore((s) => s.mode);
  const doc = useStudioStore((s) => s.document);
  const auditReport = useStudioStore((s) => s.auditReport);
  const playback = useStudioStore((s) => s.playback);
  const getActiveRenderAdapter = useStudioStore((s) => s.getActiveRenderAdapter);

  const [tab, setTab] = useState<ExportTab>('svg');

  // SVG Options
  const [svgFlatten, setSvgFlatten] = useState(false);
  const [svgClipToArtboard, setSvgClipToArtboard] = useState(false);
  const [svgIncludeHidden, setSvgIncludeHidden] = useState(false);
  const [svgBgMode, setSvgBgMode] = useState<ArtboardBackgroundMode>('solid');

  // Image Options
  const [imgFormat, setImgFormat] = useState<'png' | 'jpg'>('png');
  const [imgRes, setImgRes] = useState<'2k' | '4k' | 'native'>('4k');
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

  // Enforce strict Vector Studio isolation whenever mode or modal open state changes
  useEffect(() => {
    if (mode === 'vector') {
      if (tab === 'video') setTab('svg');
      if (svgBgMode === 'black' || svgBgMode === 'chroma-green') setSvgBgMode('solid');
      if (imgBgMode === 'black' || imgBgMode === 'chroma-green') setImgBgMode('solid');
    }
  }, [mode, open, tab, svgBgMode, imgBgMode]);

  const safeBaseName =
    doc.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'vectormotion-asset';

  const handleExportSvg = async () => {
    setBusy(true);
    setErrorText(null);
    setStatusText('Building SVG...');
    try {
      const adapter = getActiveRenderAdapter();
      const blob = await adapter.exportSvg(doc, {
        filename: `${safeBaseName}.svg`,
        backgroundMode: svgBgMode,
        flattenOpacity: svgFlatten,
        includeHiddenLayers: svgIncludeHidden,
        clipToArtboard: svgClipToArtboard,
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
    setBusy(true);
    setErrorText(null);
    setStatusText(`Rendering ${imgRes.toUpperCase()} ${imgFormat.toUpperCase()}...`);
    try {
      const adapter = getActiveRenderAdapter();
      const blob = await adapter.exportImage(doc, {
        filename: `${safeBaseName}-${imgRes}.${imgFormat}`,
        format: imgFormat,
        resolutionPreset: imgRes,
        backgroundMode: imgBgMode,
      });
      triggerBlobDownload(blob, `${safeBaseName}-${imgRes}.${imgFormat}`);
      setStatusText(`Saved ${safeBaseName}-${imgRes}.${imgFormat}`);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Image export failed');
    } finally {
      setBusy(false);
    }
  };

  const handleExportVideo = async () => {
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

  const hasWebCodecs = typeof VideoEncoder !== 'undefined';

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) setOpen(false);
      }}
      title="Export"
      subtitle={`${doc.name} · ${doc.artboard.width}×${doc.artboard.height}`}
      maxWidthClass="max-w-lg"
    >
      <div className="flex flex-col gap-4">
        {/* Format Tabs (Strictly isolated: hide Stock Video in Vector Studio) */}
        <div
          className={`grid ${
            mode === 'motion' ? 'grid-cols-3' : 'grid-cols-2'
          } gap-1 p-1 bg-[#0B0D12] border border-[#242B3D] rounded-lg`}
        >
          {(mode === 'motion'
            ? [
                { id: 'svg' as const, label: 'SVG Vector', icon: <FileCode2 className="w-3.5 h-3.5" /> },
                { id: 'image' as const, label: '4K Image', icon: <ImageIcon className="w-3.5 h-3.5" /> },
                { id: 'video' as const, label: 'Stock Video', icon: <Film className="w-3.5 h-3.5" /> },
              ]
            : [
                { id: 'svg' as const, label: 'SVG Vector', icon: <FileCode2 className="w-3.5 h-3.5" /> },
                { id: 'image' as const, label: '4K Image', icon: <ImageIcon className="w-3.5 h-3.5" /> },
              ]
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={busy}
              onClick={() => {
                setTab(item.id);
                setErrorText(null);
                setStatusText(null);
              }}
              className={`h-8 rounded-md text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                tab === item.id
                  ? 'bg-[#1A2236] text-white border border-[#4F7CFF]/50'
                  : 'text-[#8B97B4] hover:text-white'
              }`}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>

        {/* TAB 1: Commercial SVG */}
        {tab === 'svg' && (
          <div className="flex flex-col gap-3">
            <div
              className={`rounded-md border px-3 py-2 flex items-center gap-2 text-xs font-medium ${
                auditReport.status === 'PASS'
                  ? 'bg-[#0F241D] border-[#1D5440] text-[#6EE7B7]'
                  : auditReport.status === 'WARN'
                    ? 'bg-[#251E11] border-[#59441C] text-[#FCD34D]'
                    : 'bg-[#2A151B] border-[#5C2332] text-[#FCA5A5]'
              }`}
            >
              {auditReport.status === 'PASS' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : auditReport.status === 'WARN' ? (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              ) : (
                <XCircle className="w-4 h-4 shrink-0" />
              )}
              <span>Stock Audit: {auditReport.status}</span>
            </div>

            <div className="flex flex-col gap-3 bg-[#151924] border border-[#242B3D] rounded-lg p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-xs text-[#E6ECF8]">Flatten Opacity (EPS-10 Solid RGB)</span>
                <Switch checked={svgFlatten} onChange={setSvgFlatten} />
              </div>

              <div className="flex items-center justify-between pt-2.5 border-t border-[#242B3D] gap-4">
                <span className="text-xs text-[#E6ECF8]">Backdrop</span>
                <CustomSelect
                  ariaLabel="SVG Backdrop"
                  align="right"
                  value={svgBgMode}
                  options={
                    mode === 'motion'
                      ? [
                          { value: 'solid', label: 'Solid Artboard' },
                          { value: 'transparent', label: 'Transparent (No BG)' },
                          { value: 'black', label: 'Pure Black' },
                        ]
                      : [
                          { value: 'solid', label: 'Solid Artboard' },
                          { value: 'transparent', label: 'Transparent (No BG)' },
                        ]
                  }
                  onChange={setSvgBgMode}
                  className="w-44"
                />
              </div>

              <div className="flex items-center justify-between pt-2.5 border-t border-[#242B3D]">
                <span className="text-xs text-[#E6ECF8]">Clip to Artboard</span>
                <Switch checked={svgClipToArtboard} onChange={setSvgClipToArtboard} />
              </div>

              <div className="flex items-center justify-between pt-2.5 border-t border-[#242B3D]">
                <span className="text-xs text-[#E6ECF8]">Include Hidden Layers</span>
                <Switch checked={svgIncludeHidden} onChange={setSvgIncludeHidden} />
              </div>
            </div>

            <Button variant="primary" size="md" disabled={busy} onClick={() => void handleExportSvg()}>
              <Download className="w-4 h-4" />
              Download SVG
            </Button>
          </div>
        )}

        {/* TAB 2: Image */}
        {tab === 'image' && (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3 bg-[#151924] border border-[#242B3D] rounded-lg p-3.5">
              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] text-[#8B97B4]">Resolution</span>
                <CustomSelect
                  ariaLabel="Image Resolution"
                  value={imgRes}
                  options={[
                    { value: '4k', label: '4K UHD', meta: '3840px' },
                    { value: '2k', label: '2K QHD', meta: '2560px' },
                    {
                      value: 'native',
                      label: 'Native',
                      meta: `${doc.artboard.width}×${doc.artboard.height}`,
                    },
                  ]}
                  onChange={setImgRes}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] text-[#8B97B4]">Format</span>
                <CustomSelect
                  ariaLabel="Image Format"
                  align="right"
                  value={imgFormat}
                  options={[
                    { value: 'png', label: 'PNG (Alpha)' },
                    { value: 'jpg', label: 'JPG (96%)' },
                  ]}
                  onChange={(fmt) => {
                    setImgFormat(fmt);
                    if (fmt === 'jpg' && imgBgMode === 'transparent') {
                      setImgBgMode('solid');
                    }
                  }}
                />
              </div>

              <div className="col-span-2 flex flex-col gap-1.5">
                <span className="text-[11px] text-[#8B97B4]">Backdrop</span>
                <CustomSelect
                  ariaLabel="Image Backdrop"
                  value={imgBgMode}
                  options={
                    mode === 'motion'
                      ? imgFormat === 'png'
                        ? [
                            { value: 'solid', label: 'Solid Artboard' },
                            { value: 'transparent', label: 'Transparent Alpha' },
                            { value: 'black', label: 'Pure Black (#000000)' },
                            { value: 'chroma-green', label: 'Chroma Green (#00FF00)' },
                          ]
                        : [
                            { value: 'solid', label: 'Solid Artboard' },
                            { value: 'black', label: 'Pure Black (#000000)' },
                            { value: 'chroma-green', label: 'Chroma Green (#00FF00)' },
                          ]
                      : imgFormat === 'png'
                        ? [
                            { value: 'solid', label: 'Solid Artboard' },
                            { value: 'transparent', label: 'Transparent Alpha' },
                          ]
                        : [{ value: 'solid', label: 'Solid Artboard' }]
                  }
                  onChange={setImgBgMode}
                />
              </div>
            </div>

            <Button variant="primary" size="md" disabled={busy} onClick={() => void handleExportImage()}>
              <Download className="w-4 h-4" />
              Export {imgRes.toUpperCase()} {imgFormat.toUpperCase()}
            </Button>
          </div>
        )}

        {/* TAB 3: Stock Video (Motion Studio only) */}
        {mode === 'motion' && tab === 'video' && (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3 bg-[#151924] border border-[#242B3D] rounded-lg p-3.5">
              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] text-[#8B97B4]">Resolution</span>
                <CustomSelect
                  ariaLabel="Video Resolution"
                  value={vidRes}
                  options={[
                    { value: '1080p', label: '1080p HD' },
                    { value: '4k', label: '4K UHD' },
                  ]}
                  onChange={setVidRes}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] text-[#8B97B4]">Frame Rate</span>
                <CustomSelect
                  ariaLabel="Video FPS"
                  align="right"
                  value={String(vidFps)}
                  options={[
                    { value: '30', label: '30 fps' },
                    { value: '60', label: '60 fps' },
                  ]}
                  onChange={(v) => setVidFps(Number(v) as 30 | 60)}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] text-[#8B97B4]">Duration</span>
                <CustomSelect
                  ariaLabel="Video Duration"
                  value={String(vidDuration)}
                  options={[3, 5, 8, 10, 15].map((s) => ({ value: String(s), label: `${s}s` }))}
                  onChange={(v) => setVidDuration(Number(v))}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] text-[#8B97B4]">Backdrop</span>
                <CustomSelect
                  ariaLabel="Video Backdrop"
                  align="right"
                  value={vidBgMode}
                  options={[
                    { value: 'solid', label: 'Solid (MP4)' },
                    { value: 'black', label: 'Black #000000' },
                    { value: 'chroma-green', label: 'Chroma #00FF00' },
                    { value: 'transparent', label: 'Alpha (WebM)' },
                  ]}
                  onChange={setVidBgMode}
                />
              </div>

              <div className="col-span-2 flex items-center justify-between pt-2 border-t border-[#242B3D]">
                <span className="text-xs text-[#E6ECF8]">Seamless Loop</span>
                <Switch checked={vidSeamless} onChange={setVidSeamless} />
              </div>

              <div className="col-span-2 text-[11px] text-[#7D89A6] font-mono">
                Encoder:{' '}
                <span className="text-[#C5CFE4]">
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
                    className="h-full bg-[#4F7CFF] transition-all duration-150"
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
                variant="primary"
                size="md"
                className="flex-1"
                disabled={busy}
                onClick={() => void handleExportVideo()}
              >
                <Film className="w-4 h-4" />
                {busy ? 'Rendering...' : 'Export Video'}
              </Button>
              {busy && (
                <Button variant="danger" size="md" onClick={() => abortRef.current?.abort()}>
                  Cancel
                </Button>
              )}
            </div>
          </div>
        )}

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
    </Modal>
  );
};

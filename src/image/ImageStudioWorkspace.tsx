import React, { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  FolderOpen,
  Grid2x2,
  Images,
  Loader2,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  X,
  XCircle,
} from 'lucide-react';
import { Button } from '../components/ui/shadcn/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/shadcn/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/shadcn/tabs';
import { ImageCatalogModal } from './ImageCatalogModal';
import { ImageExportDialog } from './ImageExportDialog';
import { ImageLiveStage } from './ImageLiveStage';
import { ImageStudioHeader } from './ImageStudioHeader';
import { ImageTabsBar } from './ImageTabsBar';
import {
  IMAGE_DIMENSION_PRESETS,
  type ImageBackgroundMode,
  type ImageDimensionPreset,
  type ImageInspectorTab,
} from './types';
import { useImageStudioStore } from './useImageStudioStore';

const BACKGROUND_OPTIONS: Array<{
  id: ImageBackgroundMode;
  label: string;
  swatchStyle: React.CSSProperties;
}> = [
  { id: 'studio', label: 'Studio', swatchStyle: { background: 'linear-gradient(135deg, #1E3A8A, #0B1120)' } },
  { id: 'black', label: 'Black', swatchStyle: { background: '#000000' } },
  {
    id: 'transparent',
    label: 'Alpha PNG',
    swatchStyle: {
      backgroundImage:
        'linear-gradient(45deg, #475569 25%, transparent 25%), linear-gradient(-45deg, #475569 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #475569 75%), linear-gradient(-45deg, transparent 75%, #475569 75%)',
      backgroundSize: '8px 8px',
      backgroundPosition: '0 0, 0 4px, 4px -4px, -4px 0px',
      backgroundColor: '#1E293B',
    },
  },
];

export const ImageStudioWorkspace: React.FC = () => {
  const initBridge = useImageStudioStore((s) => s.initBridge);
  const scene = useImageStudioStore((s) => s.scene);
  const settings = useImageStudioStore((s) => s.settings);
  const audit = useImageStudioStore((s) => s.audit);
  const rightPanelTab = useImageStudioStore((s) => s.rightPanelTab);
  const showRightPanel = useImageStudioStore((s) => s.showRightPanel);
  const bridgeHealth = useImageStudioStore((s) => s.bridgeHealth);
  const bridgeStatus = useImageStudioStore((s) => s.bridgeStatus);
  const mcpActivity = useImageStudioStore((s) => s.mcpActivity);
  const activeMcpTool = useImageStudioStore((s) => s.activeMcpTool);
  const shotsBanner = useImageStudioStore((s) => s.shotsBanner);
  const showCheckerboard = useImageStudioStore((s) => s.showCheckerboard);
  const toastMessage = useImageStudioStore((s) => s.toastMessage);
  const toastActionLabel = useImageStudioStore((s) => s.toastActionLabel);
  const toastActionKind = useImageStudioStore((s) => s.toastActionKind);

  const updateSettings = useImageStudioStore((s) => s.updateSettings);
  const setRightPanelTab = useImageStudioStore((s) => s.setRightPanelTab);
  const toggleCheckerboard = useImageStudioStore((s) => s.toggleCheckerboard);
  const runAudit = useImageStudioStore((s) => s.runAudit);
  const startRender = useImageStudioStore((s) => s.startRender);
  const openOutputFolder = useImageStudioStore((s) => s.openOutputFolder);
  const dismissShotsBanner = useImageStudioStore((s) => s.dismissShotsBanner);
  const clearToast = useImageStudioStore((s) => s.clearToast);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    initBridge();
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [initBridge]);

  const isWsConnected = bridgeHealth.wsConnected || bridgeStatus === 'connected';

  return (
    <div
      data-testid="image-studio-workspace"
      className="h-screen w-screen bg-[#0D0F14] text-[#E6ECF8] flex flex-col overflow-hidden"
    >
      <ImageStudioHeader />
      <ImageTabsBar />

      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <ImageLiveStage />

          {/* Clean Variant SeedPhase Scrubber */}
          <div className="h-10 shrink-0 border-t border-[#181E2C] bg-[#0B0E15] px-4 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-[11px] text-[#8B97B4]">
              <span className="font-mono text-[#67E8F9]">Variation Phase</span>
              <input
                type="range"
                min={0}
                max={6.283}
                step={0.05}
                disabled={!scene}
                value={settings.seedPhase}
                onChange={(e) => updateSettings({ seedPhase: Number(e.target.value) })}
                className="w-40 accent-[#06B6D4] cursor-pointer"
              />
              <span className="font-mono tabular-nums text-[10.5px] text-[#CBD5E1]">
                {settings.seedPhase.toFixed(2)} rad
              </span>
              <button
                type="button"
                disabled={!scene}
                onClick={() => updateSettings({ seedPhase: 0 })}
                className="p-1 rounded hover:bg-[#171E2E] text-[#64748B] hover:text-white cursor-pointer"
                title="Reset phase"
              >
                <RotateCcw className="w-3 h-3" />
              </button>
            </div>

            <div className="flex items-center gap-2">
              {settings.backgroundMode === 'transparent' && (
                <Button
                  size="sm"
                  variant={showCheckerboard ? 'secondary' : 'outline'}
                  onClick={toggleCheckerboard}
                  className="h-7 gap-1 px-2 text-[11px]"
                >
                  <Grid2x2 className="w-3 h-3 text-[#22D3EE]" />
                  Checker
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={!scene}
                onClick={() => void startRender('draft')}
                className="h-7 gap-1.5 px-2.5 text-[11px]"
              >
                <Images className="w-3 h-3 text-[#22D3EE]" />
                Capture Preview
              </Button>
            </div>
          </div>
        </div>

        {/* Right 2-Tab Inspector (Stage | MCP) matching Video Studio UX */}
        {showRightPanel && (
          <aside
            aria-label="Image Studio Inspector"
            className="w-[284px] shrink-0 border-l border-[#1E2536] bg-[#10141C] flex flex-col overflow-hidden select-none"
          >
            <Tabs
              value={rightPanelTab}
              onValueChange={(v) => setRightPanelTab(v as ImageInspectorTab)}
              className="flex-1 min-h-0 flex flex-col"
            >
              <TabsList className="h-9 shrink-0 grid grid-cols-2 rounded-none border-b border-[#1D2333] bg-[#0C0F16] p-1">
                <TabsTrigger value="stage" className="text-[11px] gap-1.5">
                  <SlidersHorizontal className="w-3 h-3" />
                  <span>Stage</span>
                  {audit.status === 'fail' && <span className="w-1.5 h-1.5 rounded-full bg-[#F87171]" />}
                  {audit.status === 'pass' && <span className="w-1.5 h-1.5 rounded-full bg-[#34D399]" />}
                </TabsTrigger>
                <TabsTrigger value="mcp" className="text-[11px] gap-1.5">
                  <Activity className="w-3 h-3" />
                  <span>MCP</span>
                  {activeMcpTool && <span className="w-1.5 h-1.5 rounded-full bg-[#22D3EE] animate-pulse" />}
                </TabsTrigger>
              </TabsList>

              <TabsContent value="stage" className="flex-1 min-h-0 overflow-y-auto studio-scroll m-0 p-3.5 space-y-3.5">
                <div>
                  <label className="block text-[10.5px] text-[#8B97B4] mb-1.5">
                    Background Mode
                  </label>
                  <div className="grid grid-cols-3 gap-1.5">
                    {BACKGROUND_OPTIONS.map((bg) => {
                      const active = settings.backgroundMode === bg.id;
                      return (
                        <button
                          key={bg.id}
                          type="button"
                          onClick={() => updateSettings({ backgroundMode: bg.id })}
                          className={`h-7 px-2 rounded border text-[10.5px] font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                            active
                              ? 'bg-[#162238] border-[#38BDF8]/70 text-white'
                              : 'bg-[#0B0E14] border-[#1F2636] text-[#94A3B8] hover:border-[#2E3A54] hover:text-[#E6ECF8]'
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            style={bg.swatchStyle}
                            className="w-3 h-3 rounded-xs border border-white/20 shrink-0"
                          />
                          <span className="truncate">{bg.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label className="block text-[10.5px] text-[#8B97B4] mb-1.5">
                    Dimensions Preset
                  </label>
                  <Select
                    value={settings.preset}
                    onValueChange={(v) => updateSettings({ preset: v as ImageDimensionPreset })}
                  >
                    <SelectTrigger aria-label="Dimensions Preset">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {(Object.keys(IMAGE_DIMENSION_PRESETS) as Array<Exclude<ImageDimensionPreset, 'custom'>>).map(
                        (k) => (
                          <SelectItem key={k} value={k}>
                            {IMAGE_DIMENSION_PRESETS[k].shortLabel} ({IMAGE_DIMENSION_PRESETS[k].aspectLabel})
                          </SelectItem>
                        )
                      )}
                      <SelectItem value="custom">Custom Dimensions</SelectItem>
                    </SelectContent>
                  </Select>
                  {settings.preset !== 'custom' && (
                    <p className="mt-1.5 text-[10.5px] text-[#8B97B4] leading-snug">
                      {IMAGE_DIMENSION_PRESETS[settings.preset].usage}
                    </p>
                  )}
                </div>

                {settings.preset === 'custom' && (
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[10px] text-[#8B97B4] mb-1">Width (px)</label>
                      <input
                        type="number"
                        min={1280}
                        max={12000}
                        value={settings.width}
                        onChange={(e) => updateSettings({ preset: 'custom', width: Number(e.target.value) })}
                        className="w-full h-7 px-2 rounded-md bg-[#090C12] border border-[#242B3D] font-mono text-[11px] text-[#E6ECF8] focus:outline-none focus:border-[#38BDF8]"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-[#8B97B4] mb-1">Height (px)</label>
                      <input
                        type="number"
                        min={1280}
                        max={12000}
                        value={settings.height}
                        onChange={(e) => updateSettings({ preset: 'custom', height: Number(e.target.value) })}
                        className="w-full h-7 px-2 rounded-md bg-[#090C12] border border-[#242B3D] font-mono text-[11px] text-[#E6ECF8] focus:outline-none focus:border-[#38BDF8]"
                      />
                    </div>
                  </div>
                )}

                <div className="rounded-lg border border-[#1D2538] bg-[#0B0E15] p-2.5 flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#64748B] inline-flex items-center gap-1">
                      <ShieldCheck className="w-3.5 h-3.5 text-[#22D3EE]" /> Image Audit
                    </span>
                    <button
                      type="button"
                      disabled={!scene}
                      onClick={() => void runAudit()}
                      className="text-[10.5px] text-[#22D3EE] hover:underline cursor-pointer disabled:opacity-40"
                    >
                      Run Audit
                    </button>
                  </div>

                  <div className="text-[11px] text-[#CBD5E1]">{audit.summary}</div>

                  {audit.checks && audit.checks.length > 0 && (
                    <div className="flex flex-col gap-1 border-t border-[#182032] pt-2">
                      {audit.checks.map((c) => (
                        <div key={c.id} className="flex items-start justify-between gap-2 text-[10.5px]">
                          <span className="text-[#94A3B8] truncate" title={c.detail}>
                            {c.label}
                          </span>
                          <span
                            className={`font-mono uppercase shrink-0 inline-flex items-center gap-0.5 ${
                              c.status === 'pass'
                                ? 'text-[#34D399]'
                                : c.status === 'fail'
                                  ? 'text-[#F87171]'
                                  : c.status === 'warn'
                                    ? 'text-[#FBBF24]'
                                    : 'text-[#64748B]'
                            }`}
                          >
                            {c.status === 'pass' && <CheckCircle2 className="w-2.5 h-2.5" />}
                            {c.status === 'fail' && <XCircle className="w-2.5 h-2.5" />}
                            {c.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </TabsContent>

              <TabsContent value="mcp" className="flex-1 overflow-y-auto p-3 flex flex-col gap-2.5 m-0">
                <div className="rounded-lg border border-[#1D2538] bg-[#0B0E15] p-2.5 text-[11px]">
                  <div className="font-semibold text-[#E6ECF8]">Isolated Image MCP (Port 4130)</div>
                  <div className="mt-1 font-mono text-[10.5px] text-[#67E8F9] break-all">
                    {bridgeHealth.tunnelUrl ? `${bridgeHealth.tunnelUrl}/mcp` : 'http://127.0.0.1:4130/mcp'}
                  </div>
                  <div className="mt-1 text-[10.5px] text-[#8B97B4]">
                    Bridge: {isWsConnected ? 'Connected' : 'Offline'} • Passcode in .env.image-mcp
                  </div>
                </div>

                {mcpActivity.length === 0 ? (
                  <div className="text-[11px] text-[#64748B] text-center py-6">
                    No Image MCP calls yet in this session.
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {mcpActivity.map((item) => (
                      <div key={item.id} className="rounded-md border border-[#1B2335] bg-[#0B0E15] p-2 text-[10.5px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-[#E2E8F0] truncate">{item.tool}</span>
                          {item.status === 'running' ? (
                            <Loader2 className="w-3 h-3 text-[#22D3EE] animate-spin shrink-0" />
                          ) : (
                            <span className="text-[9.5px] text-[#64748B] shrink-0">
                              {Math.max(0, Math.round((now - item.timestamp) / 1000))}s ago
                            </span>
                          )}
                        </div>
                        <div className="text-[#8B97B4] truncate mt-0.5">{item.summary}</div>
                      </div>
                    ))}
                  </div>
                )}
              </TabsContent>
            </Tabs>
          </aside>
        )}
      </div>

      {shotsBanner && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[125] flex items-center gap-3 px-3.5 py-2 rounded-lg bg-[#11151C]/96 border border-[#38BDF8]/60 shadow-[0_14px_40px_rgba(0,0,0,0.72)] text-xs text-[#F8FAFC]"
        >
          <Images className="w-4 h-4 text-[#22D3EE] shrink-0" />
          <span className="font-medium whitespace-nowrap">
            AI prepared {shotsBanner.count} inspection file{shotsBanner.count === 1 ? '' : 's'}
          </span>
          <Button
            size="sm"
            onClick={() => void openOutputFolder('drafts')}
            className="h-6 px-2.5 text-[11px] bg-[#0891B2] hover:bg-[#06B6D4] text-white"
          >
            <FolderOpen className="w-3.5 h-3.5 mr-1" /> Open Folder
          </Button>
          <button type="button" onClick={dismissShotsBanner} className="p-0.5 text-[#94A3B8] hover:text-white cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[160] flex items-center gap-2 rounded-md border border-[#38BDF8]/55 bg-[#11151C]/95 px-3.5 py-1.5 text-xs font-medium text-[#F8FAFC] shadow-[0_12px_36px_rgba(0,0,0,0.68)]"
        >
          <span>{toastMessage}</span>
          {toastActionLabel && toastActionKind && (
            <Button size="sm" onClick={() => void openOutputFolder(toastActionKind)} className="h-6 px-2 text-[11px]">
              {toastActionLabel}
            </Button>
          )}
          <button type="button" onClick={clearToast} className="text-[#64748B] hover:text-white cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <ImageCatalogModal />
      <ImageExportDialog />
    </div>
  );
};

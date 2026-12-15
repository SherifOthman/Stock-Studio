import { backgroundOptions } from '../utils/stageCaptureAndBgLock';
import { InspectorPanel } from '../components/ui/InspectorPanel';
import { CrossStudioExportDock } from '../components/ui/CrossStudioProgressPill';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Images,
  Loader2,
  Lock,
  ShieldCheck,
  SlidersHorizontal,
  X,
  XCircle,
} from 'lucide-react';
import { Button } from '../components/ui/shadcn/button';
import { detectLockedBackgroundMode } from '../utils/stageCaptureAndBgLock';
import { openUnifiedReviewFolder } from '../utils/unifiedBackup';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/shadcn/select';
import { ImageCatalogModal } from './ImageCatalogModal';
import { ImageExportDialog } from './ImageExportDialog';
import { ImageLiveStage } from './ImageLiveStage';
import { ImageStudioHeader } from './ImageStudioHeader';
import { ImageTabsBar } from './ImageTabsBar';
import {
  IMAGE_DIMENSION_PRESETS,
  type ImageBackgroundMode,
  type ImageDimensionPreset,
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
    label: 'Alpha',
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
  const showRightPanel = useImageStudioStore((s) => s.showRightPanel);
  const mcpDrawerOpen = useImageStudioStore((s) => s.mcpDrawerOpen);
  const setMcpDrawerOpen = useImageStudioStore((s) => s.setMcpDrawerOpen);
  const toggleMcpDrawer = useImageStudioStore((s) => s.toggleMcpDrawer);
  const bridgeHealth = useImageStudioStore((s) => s.bridgeHealth);
  const bridgeStatus = useImageStudioStore((s) => s.bridgeStatus);
  const mcpActivity = useImageStudioStore((s) => s.mcpActivity);
  const activeMcpTool = useImageStudioStore((s) => s.activeMcpTool);
  const shotsBanner = useImageStudioStore((s) => s.shotsBanner);
  const toastMessage = useImageStudioStore((s) => s.toastMessage);
  const toastActionLabel = useImageStudioStore((s) => s.toastActionLabel);
  const toastActionKind = useImageStudioStore((s) => s.toastActionKind);

  const updateSettings = useImageStudioStore((s) => s.updateSettings);
  const runAudit = useImageStudioStore((s) => s.runAudit);
  const openOutputFolder = useImageStudioStore((s) => s.openOutputFolder);
  const dismissShotsBanner = useImageStudioStore((s) => s.dismissShotsBanner);
  const clearToast = useImageStudioStore((s) => s.clearToast);

  const [auditExpanded, setAuditExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [opaqueKey, setOpaqueKey] = useState('');
  const previewKey = scene ? [scene.sceneId, scene.updatedAt, settings.seedPhase, settings.width, settings.height].join('/') : '';
  const opaque = Boolean(previewKey && previewKey === opaqueKey);
  const fixedBackground = opaque && !/backgroundMode|isTransparent|isPureBlack|supportedBackgroundModes|lockedBackgroundMode/.test(scene?.code ?? '');
  const bgLock = useMemo(
    () => detectLockedBackgroundMode(scene?.code),
    [scene?.code]
  );

  useEffect(() => {
    initBridge();
  }, [initBridge]);

  useEffect(() => {
    if (!mcpDrawerOpen || mcpActivity.length === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [mcpDrawerOpen, mcpActivity.length]);

  useEffect(() => {
    if (!mcpDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMcpDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mcpDrawerOpen, setMcpDrawerOpen]);

  const isWsConnected = bridgeHealth.wsConnected || bridgeStatus === 'connected';

  const checks = audit.checks ?? [];
  const passCount = checks.filter((c) => c.status === 'pass').length;
  const issueCount = checks.filter((c) => c.status === 'fail' || c.status === 'warn').length;
  const auditHeadline =
    audit.status === 'pass'
      ? checks.length > 0
        ? `PASS ${passCount}/${checks.length}`
        : 'PASS'
      : audit.status === 'fail'
        ? issueCount > 0
          ? `FAIL · ${issueCount} issue${issueCount === 1 ? '' : 's'}`
          : 'FAIL'
        : audit.status === 'warn'
          ? issueCount > 0
            ? `WARN · ${issueCount} note${issueCount === 1 ? '' : 's'}`
            : 'WARN'
          : 'Pending';

  return (
    <div
      data-testid="image-studio-workspace"
      className="h-screen w-screen bg-[#0D0F14] text-[#E6ECF8] flex flex-col overflow-hidden relative"
    >
      <ImageStudioHeader />
      <ImageTabsBar />

      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <ImageLiveStage previewKey={previewKey} onOpaque={setOpaqueKey} opaque={opaque} />
        </div>

        {/* Decluttered Right Inspector: Stage always primary, collapsible 1-line Audit, MCP in secondary drawer */}
        {showRightPanel && (
          <InspectorPanel label="Image Studio Inspector">
            <div className="h-9 shrink-0 px-3 border-b border-[#1D2333] bg-[#0C0F16] flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#E2E8F0]">
                <SlidersHorizontal className="w-3.5 h-3.5 text-[#22D3EE]" />
                <span>Stage</span>
              </div>

              <button
                type="button"
                onClick={toggleMcpDrawer}
                title="Open Image MCP Activity Drawer"
                aria-expanded={mcpDrawerOpen}
                className={`h-6 px-2 rounded border text-[10.5px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                  mcpDrawerOpen
                    ? 'bg-[#122634] border-[#22D3EE]/60 text-[#67E8F9]'
                    : 'bg-[#0B0E14] border-[#1E2638] text-[#8B97B4] hover:text-white hover:border-[#2E3A54]'
                }`}
              >
                {activeMcpTool ? (
                  <Loader2 className="w-3 h-3 text-[#22D3EE] animate-spin" />
                ) : (
                  <Activity className="w-3 h-3" />
                )}
                <span>MCP</span>
                {mcpActivity.length > 0 && (
                  <span className="font-mono text-[9.5px] text-[#67E8F9]">
                    {mcpActivity.length}
                  </span>
                )}
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-3.5 space-y-3.5">
              <div>
                <label className="flex items-center justify-between text-[10.5px] text-[#8B97B4] mb-1.5">
                  <span>Background Mode</span>
                  {bgLock.lockedMode && (
                    <span
                      title={bgLock.reason ?? undefined}
                      className="inline-flex items-center gap-1 text-[10px] text-[#FBBF24]"
                    >
                      <Lock className="w-2.5 h-2.5" />
                      <span>Locked</span>
                    </span>
                  )}
                </label>
                {fixedBackground && !bgLock.lockedMode ? (
                  <p className="text-xs text-slate-300">Background built into artwork</p>
                ) : <div className="flex gap-1.5 [&>button]:flex-1">
                  {backgroundOptions(BACKGROUND_OPTIONS, scene?.code, bgLock.lockedMode).filter(bg => !opaque || bg.id !== 'transparent' || bgLock.lockedMode === 'transparent').map((bg) => {
                    const active = settings.backgroundMode === bg.id;
                    const lockedOut = Boolean(bgLock.lockedMode && bgLock.lockedMode !== bg.id);
                    return (
                      <button
                        key={bg.id}
                        type="button"
                        disabled={lockedOut}
                        title={lockedOut ? bgLock.reason ?? 'Locked by scene compositing mode' : bg.label}
                        onClick={() => updateSettings({ backgroundMode: bg.id })}
                        className={`h-7 px-2 rounded border text-[10.5px] font-medium inline-flex items-center justify-center gap-1.5 transition-colors ${
                          lockedOut
                            ? 'bg-[#090C11] border-[#171C28] text-[#475569] opacity-45 cursor-not-allowed'
                            : active
                              ? 'bg-[#112A36] border-[#22D3EE]/70 text-white cursor-pointer'
                              : 'bg-[#0B0E14] border-[#1F2636] text-[#94A3B8] hover:border-[#2E3A54] hover:text-[#E6ECF8] cursor-pointer'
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
                </div>}
                {opaque && <p className="mt-2 text-[11px] text-amber-300">No transparency detected in this preview. The scene draws its own background.</p>}
                {bgLock.reason && (
                  <p className="mt-1 text-[10px] text-[#94A3B8] leading-snug">{bgLock.reason}</p>
                )}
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
                    {(
                      Object.keys(IMAGE_DIMENSION_PRESETS) as Array<
                        Exclude<ImageDimensionPreset, 'custom'>
                      >
                    ).map((k) => (
                      <SelectItem key={k} value={k}>
                        {IMAGE_DIMENSION_PRESETS[k].shortLabel} (
                        {IMAGE_DIMENSION_PRESETS[k].aspectLabel})
                      </SelectItem>
                    ))}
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
                      min={2000}
                      max={10000}
                      value={settings.width}
                      onChange={(e) =>
                        updateSettings({ preset: 'custom', width: Number(e.target.value) })
                      }
                      className="w-full h-7 px-2 rounded-md bg-[#090C12] border border-[#242B3D] font-mono text-[11px] text-[#E6ECF8] focus:outline-none focus:border-[#22D3EE]"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] text-[#8B97B4] mb-1">Height (px)</label>
                    <input
                      type="number"
                      min={2000}
                      max={10000}
                      value={settings.height}
                      onChange={(e) =>
                        updateSettings({ preset: 'custom', height: Number(e.target.value) })
                      }
                      className="w-full h-7 px-2 rounded-md bg-[#090C12] border border-[#242B3D] font-mono text-[11px] text-[#E6ECF8] focus:outline-none focus:border-[#22D3EE]"
                    />
                  </div>
                </div>
              )}

              {/* Compact 1-Line Expandable Audit Summary */}
              <div className="pt-2.5 border-t border-[#1D2434]">
                <div className="rounded-lg border border-[#1D2538] bg-[#0B0E15] overflow-hidden">
                  <div className="flex items-center justify-between gap-1.5 px-2.5 py-2">
                    <button
                      type="button"
                      onClick={() => setAuditExpanded((v) => !v)}
                      aria-expanded={auditExpanded}
                      className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer group"
                    >
                      {auditExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 text-[#64748B] group-hover:text-white shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-[#64748B] group-hover:text-white shrink-0" />
                      )}
                      {audit.status === 'pass' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-[#34D399] shrink-0" />
                      ) : audit.status === 'fail' ? (
                        <XCircle className="w-3.5 h-3.5 text-[#F87171] shrink-0" />
                      ) : audit.status === 'warn' ? (
                        <AlertTriangle className="w-3.5 h-3.5 text-[#FBBF24] shrink-0" />
                      ) : (
                        <ShieldCheck className="w-3.5 h-3.5 text-[#64748B] shrink-0" />
                      )}
                      <span className="text-[10.5px] font-medium text-[#94A3B8] shrink-0">
                        Audit
                      </span>
                      <span
                        className={`text-[10.5px] font-mono font-semibold truncate ${
                          audit.status === 'pass'
                            ? 'text-[#34D399]'
                            : audit.status === 'fail'
                              ? 'text-[#FCA5A5]'
                              : audit.status === 'warn'
                                ? 'text-[#FCD34D]'
                                : 'text-[#64748B]'
                        }`}
                      >
                        {auditHeadline}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={!scene}
                      onClick={() => void runAudit()}
                      className="px-1.5 py-0.5 rounded text-[10px] font-medium text-[#22D3EE] hover:bg-[#132635] cursor-pointer disabled:opacity-40 shrink-0"
                    >
                      Run
                    </button>
                  </div>

                  {auditExpanded && (
                    <div className="px-2.5 pb-2.5 pt-1.5 border-t border-[#182032] space-y-2">
                      <p className="text-[10.5px] text-[#94A3B8] leading-snug">{audit.summary}</p>
                      {checks.length > 0 && (
                        <div className="flex flex-col gap-1 pt-1 border-t border-[#161D2C]">
                          {checks.map((c) => (
                            <div
                              key={c.id}
                              className="flex items-start justify-between gap-2 text-[10px]"
                            >
                              <span className="text-[#CBD5E1] truncate" title={c.detail}>
                                {c.label}
                              </span>
                              <span
                                className={`font-mono uppercase shrink-0 ${
                                  c.status === 'pass'
                                    ? 'text-[#34D399]'
                                    : c.status === 'fail'
                                      ? 'text-[#F87171]'
                                      : c.status === 'warn'
                                        ? 'text-[#FBBF24]'
                                        : 'text-[#64748B]'
                                }`}
                              >
                                {c.status}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </InspectorPanel>
        )}

        {/* Secondary MCP Activity Log Drawer (Never auto-opens; opens on demand only) */}
        {mcpDrawerOpen && (
          <div
            role="dialog"
            aria-label="Image MCP Activity Drawer"
            className="absolute top-0 right-0 bottom-0 z-40 w-[320px] max-w-[90vw] bg-[#0F141E] border-l border-[#233049] shadow-[-16px_0_48px_rgba(0,0,0,0.72)] flex flex-col overflow-hidden"
          >
            <div className="h-9 px-3 border-b border-[#1D2538] bg-[#0B0F17] flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                {activeMcpTool ? (
                  <Loader2 className="w-3.5 h-3.5 text-[#22D3EE] animate-spin shrink-0" />
                ) : (
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      isWsConnected ? 'bg-[#34D399]' : 'bg-[#64748B]'
                    }`}
                  />
                )}
                <span className="text-[11.5px] font-semibold text-[#F1F5F9] truncate">
                  {activeMcpTool ? `AI: ${activeMcpTool}` : 'Image MCP Activity'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMcpDrawerOpen(false)}
                aria-label="Close MCP Drawer"
                className="p-1 rounded text-[#8B97B4] hover:text-white hover:bg-[#1B2438] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-3 flex flex-col gap-2.5">
              <div className="rounded-lg border border-[#1D2538] bg-[#0B0E15] p-2.5 text-[11px]">
                <div className="font-semibold text-[#E6ECF8]">Isolated Image MCP (Port 4130)</div>
                <div className="mt-1 font-mono text-[10.5px] text-[#67E8F9] break-all">
                  {bridgeHealth.tunnelUrl
                    ? `${bridgeHealth.tunnelUrl}/mcp`
                    : 'http://127.0.0.1:4130/mcp'}
                </div>
                <div className="mt-1 text-[10.5px] text-[#8B97B4]">
                  Bridge: {isWsConnected ? 'Connected' : 'Offline'} · Passcode in .env.image-mcp
                </div>
              </div>

              {mcpActivity.length === 0 ? (
                <div className="text-[11px] text-[#64748B] text-center py-8 flex flex-col items-center gap-2">
                  <Activity className="w-5 h-5 text-[#334155]" />
                  <span>No Image MCP calls yet in this session.</span>
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {mcpActivity.map((item) => (
                    <div
                      key={item.id}
                      className="rounded-md border border-[#1B2335] bg-[#0B0E15] p-2 text-[10.5px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-[#E2E8F0] truncate">
                          {item.tool}
                        </span>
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
            </div>
            <CrossStudioExportDock />
          </div>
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
            onClick={() => void openUnifiedReviewFolder()}
            className="h-6 px-2.5 text-[11px] bg-[#0891B2] hover:bg-[#06B6D4] text-white"
          >
            <FolderOpen className="w-3.5 h-3.5 mr-1" /> Open Folder
          </Button>
          <button
            type="button"
            onClick={dismissShotsBanner}
            className="p-0.5 text-[#94A3B8] hover:text-white cursor-pointer"
          >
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
            <Button
              size="sm"
              onClick={() => void openOutputFolder(toastActionKind)}
              className="h-6 px-2 text-[11px]"
            >
              {toastActionLabel}
            </Button>
          )}
          <button
            type="button"
            onClick={clearToast}
            className="text-[#64748B] hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <ImageCatalogModal />
      <ImageExportDialog opaque={opaque && settings.backgroundMode === 'transparent'} />
    </div>
  );
};

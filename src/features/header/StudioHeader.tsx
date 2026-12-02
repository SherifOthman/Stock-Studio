import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  Code2,
  Download,
  Eraser,
  FileCode2,
  FileJson,
  FilePlus2,
  Film,
  FolderOpen,
  Keyboard,
  LayoutGrid,
  PanelRight,
  PenTool,
  Plug,
  PlugZap,
  Redo2,
  Sparkles,
  Undo2,
  Upload,
} from 'lucide-react';
import { triggerBlobDownload } from '../../adapters/renderAdapter';
import { StudioTooltip } from '../../components/ui/Primitives';
import { Button } from '../../components/ui/shadcn/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/shadcn/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/shadcn/select';
import { StudioDivider, StudioSwitch } from '../../components/ui/StudioControls';
import { ENABLE_MOTION_STUDIO } from '../../core/config/features';
import { ARTBOARD_PRESETS, ArtboardPresetId } from '../../core/types';
import { STUDIO_SHORTCUTS } from '../../core/utils/shortcuts';
import { useStudioStore } from '../../store/useStudioStore';
import { ShortcutsPopover } from './ShortcutsModal';

export const StudioHeader: React.FC = () => {
  const mode = useStudioStore((s) => s.mode);
  const setMode = useStudioStore((s) => s.setMode);
  const artboard = useStudioStore((s) => s.document.artboard);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const resetViewport = useStudioStore((s) => s.resetViewport);
  const createDocumentTab = useStudioStore((s) => s.createDocumentTab);
  const importSvgAsNewTab = useStudioStore((s) => s.importSvgAsNewTab);
  const exportBackupJson = useStudioStore((s) => s.exportBackupJson);
  const importBackupJson = useStudioStore((s) => s.importBackupJson);
  const showToast = useStudioStore((s) => s.showToast);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);
  const canUndo = useStudioStore((s) => s.historyPast.length > 0);
  const canRedo = useStudioStore((s) => s.historyFuture.length > 0);
  const bridgeStatus = useStudioStore((s) => s.bridgeStatus);
  const bridgeDetail = useStudioStore((s) => s.bridgeDetail);
  const bridgeHealth = useStudioStore((s) => s.bridgeHealth);
  const toggleBridgeConnection = useStudioStore((s) => s.toggleBridgeConnection);
  const liveRevealEnabled = useStudioStore((s) => s.liveRevealEnabled);
  const liveRevealDelayMs = useStudioStore((s) => s.liveRevealDelayMs);
  const hiddenRevealCount = useStudioStore((s) => s.hiddenRevealLayerIds.length);
  const setLiveRevealEnabled = useStudioStore((s) => s.setLiveRevealEnabled);
  const setLiveRevealDelayMs = useStudioStore((s) => s.setLiveRevealDelayMs);
  const flushLiveReveal = useStudioStore((s) => s.flushLiveReveal);
  const setRawSvgOpen = useStudioStore((s) => s.setRawSvgOpen);
  const setExportOpen = useStudioStore((s) => s.setExportOpen);
  const galleryOpen = useStudioStore((s) => s.galleryOpen);
  const setGalleryOpen = useStudioStore((s) => s.setGalleryOpen);
  const galleryProjectCount = useStudioStore((s) => s.galleryProjects.length);
  const shortcutsOpen = useStudioStore((s) => s.shortcutsOpen);
  const setShortcutsOpen = useStudioStore((s) => s.setShortcutsOpen);
  const tabs = useStudioStore((s) => s.tabs);
  const activeTabId = useStudioStore((s) => s.activeTabId);
  const followAiLive = useStudioStore((s) => s.followAiLive);
  const aiLastActivity = useStudioStore((s) => s.aiLastActivity);
  const setFollowAiLive = useStudioStore((s) => s.setFollowAiLive);
  const jumpToAiActiveTab = useStudioStore((s) => s.jumpToAiActiveTab);
  const showRightDock = useStudioStore((s) => s.showRightDock);
  const toggleRightDock = useStudioStore((s) => s.toggleRightDock);

  const [widthDraft, setWidthDraft] = useState(String(artboard.width));
  const [heightDraft, setHeightDraft] = useState(String(artboard.height));
  const cancelNextBlurRef = useRef(false);
  const svgFileInputRef = useRef<HTMLInputElement>(null);
  const jsonFileInputRef = useRef<HTMLInputElement>(null);
  const shortcutsAnchorRef = useRef<HTMLDivElement>(null);

  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    setWidthDraft(String(artboard.width));
    setHeightDraft(String(artboard.height));
  }, [artboard.width, artboard.height]);

  useEffect(() => {
    if (!bridgeHealth.wsConnected || !bridgeHealth.lastMcpRequestAt) return;
    const timer = setInterval(() => setNowTick(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [bridgeHealth.wsConnected, bridgeHealth.lastMcpRequestAt]);

  const { presetOptions, activePresetValue } = useMemo(() => {
    const targetCategory = ENABLE_MOTION_STUDIO && mode === 'motion' ? 'video' : 'stock';
    const basePresets = (Object.keys(ARTBOARD_PRESETS) as ArtboardPresetId[])
      .map((key) => ARTBOARD_PRESETS[key])
      .filter((p) => p.category === targetCategory);

    const exactMatch = basePresets.find(
      (p) => p.width === artboard.width && p.height === artboard.height
    );

    const opts: Array<{ value: ArtboardPresetId | 'custom'; label: string }> = basePresets.map(
      (p) => ({
        value: p.id,
        label: p.label,
      })
    );

    if (!exactMatch) {
      opts.push({
        value: 'custom',
        label: `Custom (${artboard.width}×${artboard.height})`,
      });
    }

    return {
      presetOptions: opts,
      activePresetValue: (exactMatch ? exactMatch.id : 'custom') as ArtboardPresetId | 'custom',
    };
  }, [mode, artboard.width, artboard.height]);

  const megapixels = (artboard.width * artboard.height) / 1_000_000;

  const handleArtboardChange = async (preset: string) => {
    if (preset === 'custom') return;
    await dispatchCommand(
      { type: 'set_artboard', preset: preset as ArtboardPresetId, recenterLayers: true },
      'ui'
    );
    resetViewport();
  };

  const commitArtboardDimensions = async (rawW: string, rawH: string) => {
    if (cancelNextBlurRef.current) {
      cancelNextBlurRef.current = false;
      return;
    }
    const parsedW = parseInt(rawW, 10);
    const parsedH = parseInt(rawH, 10);
    const nextW = Number.isFinite(parsedW)
      ? Math.max(100, Math.min(10000, parsedW))
      : artboard.width;
    const nextH = Number.isFinite(parsedH)
      ? Math.max(100, Math.min(10000, parsedH))
      : artboard.height;
    setWidthDraft(String(nextW));
    setHeightDraft(String(nextH));
    if (nextW === artboard.width && nextH === artboard.height) return;
    await dispatchCommand({ type: 'set_artboard', width: nextW, height: nextH }, 'ui');
    resetViewport();
  };

  const handleImportSvgFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;

    let imported = 0;
    for (const file of files) {
      try {
        const text = await file.text();
        if (!text.includes('<svg')) continue;
        importSvgAsNewTab(file.name, text);
        imported++;
      } catch {
        // Continue processing remaining files
      }
    }
    if (imported === 0) {
      showToast('Selected file is not a valid SVG');
    }
  };

  const handleBackupWorkspace = async () => {
    try {
      const json = await exportBackupJson();
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const stamp = new Date().toISOString().slice(0, 10);
      triggerBlobDownload(blob, `vectormotion-backup-${stamp}.json`);
      showToast('Workspace JSON backup downloaded');
    } catch {
      showToast('Failed to export workspace backup');
    }
  };

  const handleRestoreWorkspace = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const summary = await importBackupJson(text);
      showToast(
        `Restored ${summary.projectsImported} project(s) & ${summary.assetsImported} asset(s)`
      );
    } catch {
      showToast('Invalid workspace backup JSON');
    }
  };

  const handleClearCanvas = async () => {
    await dispatchCommand({ type: 'clear_canvas' }, 'ui');
    showToast('Canvas cleared');
  };

  const isWsConnected = bridgeHealth.wsConnected || bridgeStatus === 'connected';
  const isTunnelActive = isWsConnected && bridgeHealth.tunnelActive;
  const bridgeState: 'live' | 'local-only' | 'connecting' | 'offline' =
    isWsConnected && isTunnelActive
      ? 'live'
      : isWsConnected && !isTunnelActive
        ? 'local-only'
        : bridgeStatus === 'connecting'
          ? 'connecting'
          : 'offline';

  const bridgeLabel =
    bridgeState === 'live'
      ? 'Bridge Live'
      : bridgeState === 'local-only'
        ? 'Local Only — Tunnel Down'
        : bridgeState === 'connecting'
          ? 'Connecting'
          : 'Bridge Offline';

  const formatElapsed = (ts: number | null): string => {
    if (!ts) return 'no MCP calls yet';
    const sec = Math.max(0, Math.round((nowTick - ts) / 1000));
    if (sec < 5) return 'just now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    return `${hr}h ${min % 60}m ago`;
  };

  const bridgeTooltip =
    bridgeState === 'live'
      ? `${bridgeHealth.tunnelUrl ?? 'Public HTTPS tunnel active'} · Last MCP call: ${formatElapsed(bridgeHealth.lastMcpRequestAt)}`
      : bridgeState === 'local-only'
        ? `Local WebSocket connected (ws://localhost:4110), but ngrok public tunnel is down — remote MCP cannot reach Studio until tunnel restarts. Last MCP call: ${formatElapsed(bridgeHealth.lastMcpRequestAt)}`
        : bridgeState === 'connecting'
          ? 'Connecting to ws://localhost:4110...'
          : `${bridgeDetail || 'Local MCP companion offline'} · ws://localhost:4110 (click to reconnect)`;

  return (
    <header className="h-11 shrink-0 bg-[#10141C] border-b border-[#1F2636] px-2.5 flex items-center justify-between gap-3 select-none relative z-30">
      {/* Left: Brand + File Menu (includes Import SVG) + Gallery + Undo/Redo */}
      <div className="flex items-center gap-2 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <div className="w-6 h-6 rounded-md bg-[#3B82F6] flex items-center justify-center shrink-0">
            <svg
              viewBox="0 0 24 24"
              className="w-4 h-4 text-white"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
            >
              <polygon points="12 3 21 19 3 19" strokeLinejoin="round" />
              <circle cx="12" cy="14" r="2.2" fill="currentColor" stroke="none" />
            </svg>
          </div>
          <span className="text-sm font-semibold tracking-tight text-[#F8FAFC] whitespace-nowrap shrink-0">
            VectorMotion Studio
          </span>
        </div>

        <StudioDivider orientation="vertical" className="h-5" />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="xs" className="px-2 text-[#CBD5E1] hover:text-white">
              <FolderOpen className="w-3.5 h-3.5" />
              <span>File</span>
              <ChevronDown className="w-3 h-3 opacity-70" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => createDocumentTab()}>
              <FilePlus2 className="w-3.5 h-3.5 text-[#8B97B4]" />
              <span>New Blank Tab</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => svgFileInputRef.current?.click()}>
              <FileCode2 className="w-3.5 h-3.5 text-[#60A5FA]" />
              <span>Import .svg as New Tab...</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setRawSvgOpen(true)}>
              <Code2 className="w-3.5 h-3.5 text-[#93C5FD]" />
              <span>View Raw SVG...</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void handleClearCanvas()}>
              <Eraser className="w-3.5 h-3.5 text-[#FBBF24]" />
              <span>Clear Canvas</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void handleBackupWorkspace()}>
              <FileJson className="w-3.5 h-3.5 text-[#8B97B4]" />
              <span>Backup Workspace (.json)</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => jsonFileInputRef.current?.click()}>
              <Upload className="w-3.5 h-3.5 text-[#8B97B4]" />
              <span>Restore Backup (.json)...</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <input
          ref={svgFileInputRef}
          type="file"
          accept=".svg,image/svg+xml"
          multiple
          className="hidden"
          onChange={(e) => void handleImportSvgFile(e)}
        />
        <input
          ref={jsonFileInputRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => void handleRestoreWorkspace(e)}
        />

        <StudioTooltip content="Open Auto-Saved Project Gallery" side="bottom">
          <Button
            variant={galleryOpen ? 'default' : 'secondary'}
            size="xs"
            onClick={() => setGalleryOpen(true)}
            className="px-2.5 shrink-0"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            <span>Gallery</span>
            <span className="text-[11px] font-mono tabular-nums text-[#93C5FD]">
              {galleryProjectCount}
            </span>
          </Button>
        </StudioTooltip>

        <StudioDivider orientation="vertical" className="h-4" />

        <div className="flex items-center gap-0.5 shrink-0">
          <StudioTooltip content="Undo" shortcut={STUDIO_SHORTCUTS.undo()} side="bottom">
            <Button
              variant="ghost"
              size="icon"
              onClick={undo}
              disabled={!canUndo}
              aria-label="Undo"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>
          <StudioTooltip content="Redo" shortcut={STUDIO_SHORTCUTS.redo()} side="bottom">
            <Button
              variant="ghost"
              size="icon"
              onClick={redo}
              disabled={!canRedo}
              aria-label="Redo"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>
        </div>
      </div>

      {/* Center: Artboard Preset + Dimensions */}
      <div className="flex items-center gap-2 shrink-0">
        {ENABLE_MOTION_STUDIO && (
          <div
            role="tablist"
            aria-label="Studio Mode"
            className="flex items-center p-0.5 rounded-md bg-[#0B0E14] border border-[#1F2636]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'vector'}
              onClick={() => setMode('vector')}
              className={`h-7 px-2.5 rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                mode === 'vector'
                  ? 'bg-[#1A2131] text-white'
                  : 'text-[#8B97B4] hover:text-[#E6ECF8]'
              }`}
            >
              <PenTool className="w-3.5 h-3.5" />
              Vector
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'motion'}
              onClick={() => setMode('motion')}
              className={`h-7 px-2.5 rounded text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                mode === 'motion'
                  ? 'bg-[#1A2131] text-white'
                  : 'text-[#8B97B4] hover:text-[#E6ECF8]'
              }`}
            >
              <Film className="w-3.5 h-3.5" />
              Motion
            </button>
          </div>
        )}

        <div className="flex items-center gap-1.5 shrink-0">
          <Select value={activePresetValue} onValueChange={(v) => void handleArtboardChange(v)}>
            <SelectTrigger aria-label="Artboard Preset" className="w-40 h-7 text-[11px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {presetOptions.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <div className="hidden lg:flex items-center gap-1 bg-[#0B0E14] border border-[#242B3D] rounded-md h-7 px-1.5">
            <label className="flex items-center gap-1 text-[10px] text-[#6F7C9B]">
              <span>W</span>
              <input
                type="number"
                min={100}
                max={10000}
                step={1}
                aria-label="Artboard Width"
                value={widthDraft}
                onChange={(e) => setWidthDraft(e.target.value)}
                onBlur={() => void commitArtboardDimensions(widthDraft, heightDraft)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  } else if (e.key === 'Escape') {
                    cancelNextBlurRef.current = true;
                    setWidthDraft(String(artboard.width));
                    e.currentTarget.blur();
                  }
                }}
                className="w-11 bg-transparent text-[11px] font-mono tabular-nums text-[#E6ECF8] focus:outline-none focus:text-white [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
            </label>
            <span className="text-[10px] text-[#4C5875]">×</span>
            <label className="flex items-center gap-1 text-[10px] text-[#6F7C9B]">
              <span>H</span>
              <input
                type="number"
                min={100}
                max={10000}
                step={1}
                aria-label="Artboard Height"
                value={heightDraft}
                onChange={(e) => setHeightDraft(e.target.value)}
                onBlur={() => void commitArtboardDimensions(widthDraft, heightDraft)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  } else if (e.key === 'Escape') {
                    cancelNextBlurRef.current = true;
                    setHeightDraft(String(artboard.height));
                    e.currentTarget.blur();
                  }
                }}
                className="w-11 bg-transparent text-[11px] font-mono tabular-nums text-[#E6ECF8] focus:outline-none focus:text-white [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
            </label>
          </div>

          <span className="hidden xl:inline text-[11px] font-mono tabular-nums text-[#7D89A6] whitespace-nowrap px-0.5">
            {megapixels.toFixed(1)} MP
          </span>
        </div>
      </div>

      {/* Right: MCP Live Status & Live Reveal | Primary Export CTA | Workspace Utilities (Shortcuts, Inspector) */}
      <div className="flex items-center gap-2 shrink-0">
        <StudioTooltip content={bridgeTooltip} side="bottom">
          <button
            type="button"
            onClick={toggleBridgeConnection}
            className={`h-7 px-2.5 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              bridgeState === 'live'
                ? 'bg-[#0F241B] border-[#1E5B42] text-[#34D399]'
                : bridgeState === 'local-only'
                  ? 'bg-[#2B210E] border-[#664A18] text-[#FBBF24]'
                  : bridgeState === 'connecting'
                    ? 'bg-[#0E1119] border-[#242B3D] text-[#8B97B4] hover:text-[#E6ECF8]'
                    : 'bg-[#251518] border-[#532B30] text-[#F87171]'
            }`}
          >
            {bridgeState === 'live' ? (
              <PlugZap className="w-3.5 h-3.5 text-[#34D399]" />
            ) : bridgeState === 'local-only' ? (
              <AlertTriangle className="w-3.5 h-3.5 text-[#FBBF24]" />
            ) : (
              <Plug className="w-3.5 h-3.5" />
            )}
            <span>{bridgeLabel}</span>
          </button>
        </StudioTooltip>

        {/* Follow AI Live Viewport Toggle + Background Tab Activity Badge */}
        {(() => {
          const aiActivityTab = aiLastActivity
            ? tabs.find((t) => t.id === aiLastActivity.tabId)
            : undefined;
          const aiActivityTabName =
            aiActivityTab?.document.name ?? aiLastActivity?.tabName ?? null;
          const showBackgroundBadge =
            !followAiLive &&
            Boolean(aiActivityTab) &&
            Boolean(aiActivityTabName) &&
            aiLastActivity?.tabId !== activeTabId;

          return (
            <div className="inline-flex items-center gap-1 shrink-0">
              <StudioTooltip
                content={
                  followAiLive
                    ? 'Follow AI is ON — viewport switches automatically when AI creates or updates tabs (click to pause)'
                    : 'Follow AI is OFF — browse or edit any tab freely while AI works silently in the background (click to follow live)'
                }
                side="bottom"
              >
                <button
                  type="button"
                  role="switch"
                  aria-checked={followAiLive}
                  aria-label="Follow AI"
                  onClick={() => setFollowAiLive(!followAiLive)}
                  className={`h-7 px-2.5 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    followAiLive
                      ? 'bg-[#2563EB] border-[#3B82F6] text-white hover:bg-[#1D4ED8] shadow-xs'
                      : 'bg-[#1E2534] border-[#334155] text-[#CBD5E1] hover:bg-[#273145] hover:text-white'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      followAiLive
                        ? 'bg-[#93C5FD] ring-2 ring-[#93C5FD]/40 animate-pulse'
                        : 'bg-[#64748B]'
                    }`}
                  />
                  <span>Follow AI</span>
                </button>
              </StudioTooltip>

              {showBackgroundBadge && aiActivityTabName && (
                <StudioTooltip
                  content={`AI is editing "${aiActivityTabName}" in the background — click to jump once without enabling Follow AI`}
                  side="bottom"
                >
                  <button
                    type="button"
                    onClick={jumpToAiActiveTab}
                    aria-label={`Jump to AI active tab ${aiActivityTabName}`}
                    className="h-7 max-w-[156px] px-2 rounded-md border border-[#3B82F6]/45 bg-[#13203A] hover:bg-[#1A2D52] text-[#BFDBFE] hover:text-white text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
                  >
                    <span
                      aria-hidden="true"
                      className="w-1.5 h-1.5 rounded-full bg-[#60A5FA] animate-pulse shrink-0"
                    />
                    <span className="truncate">{aiActivityTabName}</span>
                  </button>
                </StudioTooltip>
              )}
            </div>
          );
        })()}

        <div className="hidden md:inline-flex items-center h-7 rounded-md border border-[#1F2636] bg-[#0C1018] text-[11px] text-[#9BA6C0] hover:border-[#2C374F] transition-colors">
          <StudioTooltip
            content={`Progressive Live Draw playback (${liveRevealDelayMs}ms/layer, non-blocking — auto-flushes on Copy or Export)`}
            side="bottom"
          >
            <label className="inline-flex items-center gap-1.5 h-full px-2 cursor-pointer">
              <Sparkles
                className={`w-3 h-3 ${liveRevealEnabled ? 'text-[#60A5FA]' : 'text-[#55607A]'}`}
              />
              <span className="whitespace-nowrap">Live Reveal</span>
              <StudioSwitch
                checked={liveRevealEnabled}
                onCheckedChange={setLiveRevealEnabled}
                aria-label="Toggle Live Draw Reveal"
              />
            </label>
          </StudioTooltip>

          {liveRevealEnabled && (
            <>
              <span className="h-3.5 w-px bg-[#1F2636]" />
              <select
                aria-label="Live Reveal Delay"
                value={String(liveRevealDelayMs)}
                onChange={(e) => setLiveRevealDelayMs(Number(e.target.value))}
                className="h-full bg-transparent pl-1.5 pr-1 text-[10px] font-mono tabular-nums text-[#93C5FD] focus:outline-none cursor-pointer"
              >
                <option value="60" className="bg-[#0F131C] text-[#E6ECF8]">60ms</option>
                <option value="120" className="bg-[#0F131C] text-[#E6ECF8]">120ms</option>
                <option value="200" className="bg-[#0F131C] text-[#E6ECF8]">200ms</option>
                <option value="350" className="bg-[#0F131C] text-[#E6ECF8]">350ms</option>
              </select>
            </>
          )}

          {hiddenRevealCount > 0 && (
            <StudioTooltip content="Click to reveal all remaining layers immediately" side="bottom">
              <button
                type="button"
                onClick={flushLiveReveal}
                className="h-5 mr-1 px-1.5 rounded bg-[#1D4ED8]/30 border border-[#3B82F6]/40 text-[10px] font-mono tabular-nums text-[#93C5FD] hover:bg-[#1D4ED8]/50 cursor-pointer"
              >
                +{hiddenRevealCount}
              </button>
            </StudioTooltip>
          )}
        </div>

        <StudioDivider orientation="vertical" className="h-4" />

        <Button variant="default" size="xs" onClick={() => setExportOpen(true)} className="px-3">
          <Download className="w-3.5 h-3.5" />
          Export
        </Button>

        <StudioDivider orientation="vertical" className="h-4" />

        <div className="flex items-center gap-0.5 shrink-0">
          <div ref={shortcutsAnchorRef} className="relative">
            <StudioTooltip content="Keyboard Shortcuts" shortcut="?" side="bottom">
              <Button
                variant={shortcutsOpen ? 'secondary' : 'ghost'}
                size="icon"
                onClick={() => setShortcutsOpen(!shortcutsOpen)}
                aria-label="Keyboard Shortcuts"
                aria-expanded={shortcutsOpen}
              >
                <Keyboard className="w-3.5 h-3.5" />
              </Button>
            </StudioTooltip>
            <ShortcutsPopover anchorRef={shortcutsAnchorRef} />
          </div>

          <StudioTooltip
            content={showRightDock ? 'Hide Inspector' : 'Show Inspector'}
            shortcut="Tab"
            side="bottom"
          >
            <Button
              variant={showRightDock ? 'secondary' : 'ghost'}
              size="icon"
              onClick={toggleRightDock}
              aria-label={showRightDock ? 'Hide Inspector' : 'Show Inspector'}
              aria-pressed={showRightDock}
            >
              <PanelRight className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>
        </div>
      </div>
    </header>
  );
};

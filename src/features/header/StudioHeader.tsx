import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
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
  MoreHorizontal,
  PanelRight,
  PenTool,
  Plug,
  PlugZap,
  Sparkles,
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
import { useStudioStore } from '../../store/useStudioStore';
import { WorkspaceModeSwitch } from '../../video/WorkspaceModeSwitch';
import {
  getDesktopNotificationPermission,
  isStudioAlertsEnabled,
  requestDesktopNotificationPermission,
  setStudioAlertsEnabled,
} from '../../utils/studioNotifications';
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
  const [alertsEnabled, setAlertsEnabled] = useState(() => isStudioAlertsEnabled());
  const [notifPerm, setNotifPerm] = useState(() => getDesktopNotificationPermission());

  const handleToggleAlerts = async () => {
    if (!alertsEnabled) {
      setStudioAlertsEnabled(true);
      setAlertsEnabled(true);
      if (notifPerm === 'default') {
        const perm = await requestDesktopNotificationPermission();
        setNotifPerm(perm);
      }
      showToast('AI Sound & Desktop Alerts ON');
      return;
    }
    if (notifPerm === 'default') {
      const perm = await requestDesktopNotificationPermission();
      setNotifPerm(perm);
      if (perm === 'granted') {
        showToast('Windows Desktop Notifications enabled');
        return;
      }
    }
    setStudioAlertsEnabled(false);
    setAlertsEnabled(false);
    showToast('AI Sound & Desktop Alerts muted');
  };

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
      const res = await triggerBlobDownload(blob, `vectormotion-backup-${stamp}.json`);
      if (res.saved) {
        showToast(`Saved ${res.filename}`);
      }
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
      ? 'Live'
      : bridgeState === 'local-only'
        ? 'Local Only'
        : bridgeState === 'connecting'
          ? 'Connecting'
          : 'Offline';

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
      ? `Bridge Live · ${bridgeHealth.tunnelUrl ?? 'Public HTTPS tunnel active'} · Last MCP call: ${formatElapsed(bridgeHealth.lastMcpRequestAt)}`
      : bridgeState === 'local-only'
        ? `Local MCP Connected (ws://localhost:4110) · Remote tunnel inactive · Last MCP call: ${formatElapsed(bridgeHealth.lastMcpRequestAt)}`
        : bridgeState === 'connecting'
          ? 'Connecting to ws://localhost:4110...'
          : `${bridgeDetail || 'Local MCP companion offline'} · ws://localhost:4110 (click to reconnect)`;

  return (
    <header className="h-11 shrink-0 bg-[#10141C] border-b border-[#1F2636] px-2.5 grid grid-cols-[1fr_auto_1fr] items-center gap-2 select-none relative z-30">
      {/* Left: Brand Icon + File + Gallery + Artboard Size Controls */}
      <div className="flex items-center gap-1.5 min-w-0 justify-self-start">
        <StudioTooltip content="VectorMotion Studio" side="bottom">
          <div
            aria-label="VectorMotion Studio"
            className="w-7 h-7 rounded-md bg-gradient-to-br from-[#3B82F6] to-[#1D4ED8] flex items-center justify-center shrink-0 shadow-xs"
          >
            <svg
              viewBox="0 0 24 24"
              className="w-4 h-4 text-white"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.3"
            >
              <polygon points="12 3.2 20.8 19.2 3.2 19.2" strokeLinejoin="round" />
              <circle cx="12" cy="14.2" r="2.2" fill="currentColor" stroke="none" />
            </svg>
          </div>
        </StudioTooltip>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="xs" className="px-2 text-[#CBD5E1] hover:text-white shrink-0">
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
            className="px-2 shrink-0"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Gallery</span>
            <span className="text-[11px] font-mono tabular-nums text-[#93C5FD]">
              {galleryProjectCount}
            </span>
          </Button>
        </StudioTooltip>

        <StudioDivider orientation="vertical" className="h-4 hidden md:block" />

        {ENABLE_MOTION_STUDIO && (
          <div
            role="tablist"
            aria-label="Studio Mode"
            className="hidden lg:flex items-center p-0.5 rounded-md bg-[#0B0E14] border border-[#1F2636]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'vector'}
              onClick={() => setMode('vector')}
              className={`h-6 px-2 rounded text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap cursor-pointer transition-colors ${
                mode === 'vector'
                  ? 'bg-[#1A2131] text-white'
                  : 'text-[#8B97B4] hover:text-[#E6ECF8]'
              }`}
            >
              <PenTool className="w-3 h-3" />
              Vector
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'motion'}
              onClick={() => setMode('motion')}
              className={`h-6 px-2 rounded text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap cursor-pointer transition-colors ${
                mode === 'motion'
                  ? 'bg-[#1A2131] text-white'
                  : 'text-[#8B97B4] hover:text-[#E6ECF8]'
              }`}
            >
              <Film className="w-3 h-3" />
              Motion
            </button>
          </div>
        )}

        <div className="hidden md:flex items-center gap-1.5 min-w-0">
          <Select value={activePresetValue} onValueChange={(v) => void handleArtboardChange(v)}>
            <SelectTrigger aria-label="Artboard Preset" className="w-32 xl:w-36 h-7 text-[11px]">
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

          <div className="hidden 2xl:flex items-center gap-1 bg-[#0B0E14] border border-[#242B3D] rounded-md h-7 px-1.5 shrink-0">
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
        </div>
      </div>

      {/* Center: Prominent Studio Mode Switcher (SVG Studio | Video Studio) */}
      <div className="justify-self-center">
        <WorkspaceModeSwitch />
      </div>

      {/* Right: Bridge Status | Follow AI | Export | More Options Menu | Inspector Toggle */}
      <div className="flex items-center gap-1.5 shrink-0 justify-self-end">
        <StudioTooltip content={bridgeTooltip} side="bottom">
          <button
            type="button"
            onClick={toggleBridgeConnection}
            className={`h-7 px-2 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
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
                  className={`h-7 px-2 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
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
                    className="h-7 max-w-[132px] px-2 rounded-md border border-[#3B82F6]/45 bg-[#13203A] hover:bg-[#1A2D52] text-[#BFDBFE] hover:text-white text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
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

        <StudioDivider orientation="vertical" className="h-4" />

        <Button variant="default" size="xs" onClick={() => setExportOpen(true)} className="px-2.5">
          <Download className="w-3.5 h-3.5" />
          <span>Export</span>
        </Button>

        <div className="flex items-center gap-0.5 shrink-0">
          {/* Overflow / Studio Options Menu (Live Reveal, compact W×H, Shortcuts) */}
          <div ref={shortcutsAnchorRef} className="relative">
            <DropdownMenu>
              <StudioTooltip content="Studio Options & Shortcuts" side="bottom">
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Studio Options"
                    className="relative"
                  >
                    <MoreHorizontal className="w-4 h-4" />
                    {(liveRevealEnabled || hiddenRevealCount > 0) && (
                      <span
                        aria-hidden="true"
                        className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[#60A5FA]"
                      />
                    )}
                  </Button>
                </DropdownMenuTrigger>
              </StudioTooltip>
              <DropdownMenuContent align="end" className="w-64 p-1.5">
                {/* Live Draw Reveal Controls */}
                <div className="px-2 py-1.5 flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs text-[#E6ECF8]">
                      <Sparkles
                        className={`w-3.5 h-3.5 ${liveRevealEnabled ? 'text-[#60A5FA]' : 'text-[#64748B]'}`}
                      />
                      <span>Live Reveal</span>
                    </div>
                    <StudioSwitch
                      checked={liveRevealEnabled}
                      onCheckedChange={setLiveRevealEnabled}
                      aria-label="Toggle Live Draw Reveal"
                    />
                  </div>

                  {liveRevealEnabled && (
                    <div className="flex items-center justify-between gap-2 pl-5">
                      <span className="text-[11px] text-[#8B97B4]">Step Delay</span>
                      <select
                        aria-label="Live Reveal Delay"
                        value={String(liveRevealDelayMs)}
                        onChange={(e) => setLiveRevealDelayMs(Number(e.target.value))}
                        className="h-6 rounded bg-[#0B0E14] border border-[#242B3D] px-1.5 text-[11px] font-mono tabular-nums text-[#93C5FD] focus:outline-none cursor-pointer"
                      >
                        <option value="60" className="bg-[#0F131C] text-[#E6ECF8]">60ms</option>
                        <option value="120" className="bg-[#0F131C] text-[#E6ECF8]">120ms</option>
                        <option value="200" className="bg-[#0F131C] text-[#E6ECF8]">200ms</option>
                        <option value="350" className="bg-[#0F131C] text-[#E6ECF8]">350ms</option>
                      </select>
                    </div>
                  )}

                  {hiddenRevealCount > 0 && (
                    <button
                      type="button"
                      onClick={flushLiveReveal}
                      className="w-full h-6 px-2 rounded bg-[#1D4ED8]/25 border border-[#3B82F6]/40 text-[11px] font-medium text-[#93C5FD] hover:bg-[#1D4ED8]/45 transition-colors cursor-pointer"
                    >
                      Reveal Remaining (+{hiddenRevealCount})
                    </button>
                  )}
                </div>

                {/* Custom Artboard Dimensions on smaller screens (< xl) */}
                <div className="xl:hidden">
                  <DropdownMenuSeparator />
                  <div className="px-2 py-1.5 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-[11px] text-[#8B97B4]">
                      <span>Artboard Size</span>
                      <span className="font-mono tabular-nums text-[#93C5FD]">
                        {megapixels.toFixed(1)} MP
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <label className="flex-1 flex items-center gap-1 bg-[#0B0E14] border border-[#242B3D] rounded px-1.5 h-7 text-[10px] text-[#6F7C9B]">
                        <span>W</span>
                        <input
                          type="number"
                          min={100}
                          max={10000}
                          step={1}
                          aria-label="Artboard Width Compact"
                          value={widthDraft}
                          onChange={(e) => setWidthDraft(e.target.value)}
                          onBlur={() => void commitArtboardDimensions(widthDraft, heightDraft)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') e.currentTarget.blur();
                          }}
                          className="w-full bg-transparent text-[11px] font-mono tabular-nums text-[#E6ECF8] focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                      </label>
                      <span className="text-[10px] text-[#4C5875]">×</span>
                      <label className="flex-1 flex items-center gap-1 bg-[#0B0E14] border border-[#242B3D] rounded px-1.5 h-7 text-[10px] text-[#6F7C9B]">
                        <span>H</span>
                        <input
                          type="number"
                          min={100}
                          max={10000}
                          step={1}
                          aria-label="Artboard Height Compact"
                          value={heightDraft}
                          onChange={(e) => setHeightDraft(e.target.value)}
                          onBlur={() => void commitArtboardDimensions(widthDraft, heightDraft)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') e.currentTarget.blur();
                          }}
                          className="w-full bg-transparent text-[11px] font-mono tabular-nums text-[#E6ECF8] focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                      </label>
                    </div>
                  </div>
                </div>

                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setShortcutsOpen(!shortcutsOpen)}>
                  <Keyboard className="w-3.5 h-3.5 text-[#8B97B4]" />
                  <span>Keyboard Shortcuts</span>
                  <span className="ml-auto text-[10px] font-mono text-[#64748B]">?</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <ShortcutsPopover anchorRef={shortcutsAnchorRef} />
          </div>

          <StudioTooltip
            content={
              !alertsEnabled
                ? 'AI Alerts muted (click to enable sound + Windows notifications)'
                : notifPerm === 'granted'
                  ? 'AI Sound & Windows Notifications ON (click to mute)'
                  : 'Sound Alerts ON — click to also enable Windows Desktop Notifications'
            }
            side="bottom"
          >
            <Button
              variant={alertsEnabled ? 'ghost' : 'secondary'}
              size="icon"
              onClick={() => void handleToggleAlerts()}
              aria-label="Toggle AI Notifications"
              aria-pressed={alertsEnabled}
              className={
                alertsEnabled
                  ? notifPerm === 'granted'
                    ? 'text-[#34D399]'
                    : 'text-[#FBBF24]'
                  : 'text-[#64748B]'
              }
            >
              {alertsEnabled ? (
                <Bell className="w-3.5 h-3.5" />
              ) : (
                <BellOff className="w-3.5 h-3.5" />
              )}
            </Button>
          </StudioTooltip>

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

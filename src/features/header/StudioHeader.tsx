import { StudioUtilities } from '../../components/ui/StudioUtilities';
import { StudioNavigation } from '../../components/ui/StudioNavigation';
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
  BookOpen,
  CheckCircle2,
  Code2,
  Download,
  Eraser,
  FileCode2,
  FilePlus2,
  Film,
  FolderOpen,
  HardDriveDownload,
  Images,
  Keyboard,
  MoreHorizontal,
  PanelRight,
  PenTool,
  Plug,
  PlugZap,
  Sparkles,
} from 'lucide-react';
import { StudioTooltip } from '../../components/ui/Primitives';
import { Button } from '../../components/ui/shadcn/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/shadcn/dropdown-menu';
import { StudioDivider, StudioSwitch } from '../../components/ui/StudioControls';
import { ENABLE_MOTION_STUDIO } from '../../core/config/features';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../video/useWorkspaceStore';
import { WorkspaceModeSwitch } from '../../video/WorkspaceModeSwitch';
import {
  getDesktopNotificationPermission,
  isStudioAlertsEnabled,
  requestDesktopNotificationPermission,
  setStudioAlertsEnabled,
} from '../../utils/studioNotifications';
import { exportCleanSvg, sanitizeExportBaseName } from '../../core/export/exportCleanSvg';
import { CrossStudioProgressPill } from '../../components/ui/CrossStudioProgressPill';
import {
  openSvgExportsFolder,
  openUnifiedReviewFolder,
  saveSvgExportDirect,
} from '../../utils/unifiedBackup';
import { ShortcutsPopover } from './ShortcutsModal';

export const StudioHeader: React.FC = () => {
  const mode = useStudioStore((s) => s.mode);
  const setMode = useStudioStore((s) => s.setMode);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const createDocumentTab = useStudioStore((s) => s.createDocumentTab);
  const importSvgAsNewTab = useStudioStore((s) => s.importSvgAsNewTab);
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
  const activeDocument = useStudioStore((s) => s.document);
  const markTabExported = useStudioStore((s) => s.markTabExported);
  const followAiLive = useStudioStore((s) => s.followAiLive);
  const inspectionBanner = useStudioStore((s) => s.inspectionBanner);
  const aiLastActivity = useStudioStore((s) => s.aiLastActivity);
  const setFollowAiLive = useStudioStore((s) => s.setFollowAiLive);
  const jumpToAiActiveTab = useStudioStore((s) => s.jumpToAiActiveTab);
  const showRightDock = useStudioStore((s) => s.showRightDock);
  const toggleRightDock = useStudioStore((s) => s.toggleRightDock);
  const setBackupDialogOpen = useWorkspaceStore((s) => s.setBackupDialogOpen);
  const followAiGlobal = useWorkspaceStore((s) => s.followAiGlobal);
  const isFollowAiOn = followAiGlobal && followAiLive;

  const svgFileInputRef = useRef<HTMLInputElement>(null);
  const shortcutsAnchorRef = useRef<HTMLDivElement>(null);

  const [nowTick, setNowTick] = useState(() => Date.now());
  const [alertsEnabled, setAlertsEnabled] = useState(() => isStudioAlertsEnabled());
  const [notifPerm, setNotifPerm] = useState(() => getDesktopNotificationPermission());
  const [batchExporting, setBatchExporting] = useState(false);

  const readySvgTabs = tabs.filter((t) => t.status === 'ready');
  const readyTabsCount = readySvgTabs.length;

  const handleBatchExportReadyTabs = async () => {
    if (batchExporting || readySvgTabs.length === 0) return;
    setBatchExporting(true);
    let exportedCount = 0;
    try {
      for (const tab of readySvgTabs) {
        const doc = tab.id === activeTabId ? activeDocument : tab.document;
        const cleanSvg = exportCleanSvg(doc.svgString, {
          backgroundMode: doc.artboard.backgroundMode,
          backgroundColor: doc.artboard.backgroundColor,
          flattenOpacity: false,
          includeHiddenLayers: false,
          clipToArtboard: true,
        });
        const safeName = sanitizeExportBaseName(doc.name, 'vectormotion-artwork');
        const blob = new Blob([cleanSvg], { type: 'image/svg+xml;charset=utf-8' });
        const res = await saveSvgExportDirect(blob, `${safeName}.svg`);
        if (res.saved) {
          markTabExported(tab.id);
          exportedCount += 1;
        }
      }
      if (exportedCount > 0) {
        showToast(`Batch-exported ${exportedCount} READY SVG${exportedCount === 1 ? '' : 's'} to Inbox`);
      } else {
        showToast('Batch export finished (0 saved)');
      }
    } catch {
      showToast('Failed during SVG batch export');
    } finally {
      setBatchExporting(false);
    }
  };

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
    if (!bridgeHealth.wsConnected || !bridgeHealth.lastMcpRequestAt) return;
    const timer = setInterval(() => setNowTick(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [bridgeHealth.wsConnected, bridgeHealth.lastMcpRequestAt]);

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
        ? 'Local'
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
      ? `SVG MCP Live · ${bridgeHealth.tunnelUrl ?? 'Public HTTPS tunnel active'} · Last MCP call: ${formatElapsed(bridgeHealth.lastMcpRequestAt)}`
      : bridgeState === 'local-only'
        ? `Local SVG MCP Connected (ws://localhost:4110) · Last MCP call: ${formatElapsed(bridgeHealth.lastMcpRequestAt)}`
        : bridgeState === 'connecting'
          ? 'Connecting to SVG MCP on ws://localhost:4110...'
          : `${bridgeDetail || 'SVG MCP offline'} · ws://localhost:4110 (click to reconnect)`;

  return (
    <header className="studio-header">
      {/* Left: Brand Icon + Catalog + Import SVG */}
      <div className="flex items-center gap-1.5 min-w-0 justify-self-start">
        <StudioTooltip content="VectorMotion SVG Studio" side="bottom">
          <div
            aria-label="VectorMotion SVG Studio"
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
        <StudioNavigation />

        <StudioTooltip content="Open Auto-Saved SVG Project Catalog" side="bottom">
          <Button
            variant={galleryOpen ? 'default' : 'secondary'}
            size="xs"
            onClick={() => setGalleryOpen(true)}
            className="px-2 shrink-0"
          >
            <BookOpen className="w-3.5 h-3.5 text-[#60A5FA]" />
            <span className="hidden sm:inline">Catalog</span>
            <span className="text-[11px] font-mono tabular-nums text-[#93C5FD]">
              {galleryProjectCount}
            </span>
          </Button>
        </StudioTooltip>

        <StudioTooltip content="Import .svg file(s) as new editable Studio tab" side="bottom">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => svgFileInputRef.current?.click()}
            className="px-2 text-[#CBD5E1] hover:text-white shrink-0 border border-transparent hover:border-[#242B3D]"
          >
            <FileCode2 className="w-3.5 h-3.5 text-[#60A5FA]" />
            <span className="hidden md:inline">Import SVG</span>
          </Button>
        </StudioTooltip>

        <input
          ref={svgFileInputRef}
          type="file"
          accept=".svg,image/svg+xml"
          multiple
          className="hidden"
          onChange={(e) => void handleImportSvgFile(e)}
        />

        {ENABLE_MOTION_STUDIO && (
          <>
            <StudioDivider orientation="vertical" className="h-4 hidden lg:block" />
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
          </>
        )}
      </div>

      {/* Center: Studio Mode Switcher */}
      <div className="studio-switcher">
        <WorkspaceModeSwitch />
      </div>

      {/* Right: Connection | Follow AI | Export | Studio Options | Utility Icons */}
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
                  isFollowAiOn
                    ? 'Follow AI is ON — automatically switches studios & active AI tabs'
                    : 'Follow AI is OFF — browse any studio/tab freely while AI works in background'
                }
                side="bottom"
              >
                <button
                  type="button"
                  role="switch"
                  aria-checked={isFollowAiOn}
                  aria-label="Follow AI"
                  onClick={() => setFollowAiLive(!isFollowAiOn)}
                  className={`h-7 px-2 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    isFollowAiOn
                      ? 'bg-[#2563EB] border-[#3B82F6] text-white hover:bg-[#1D4ED8] shadow-xs'
                      : 'bg-[#1E2534] border-[#334155] text-[#CBD5E1] hover:bg-[#273145] hover:text-white'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      isFollowAiOn ? 'bg-[#BAE6FD]' : 'bg-[#64748B]'
                    }`}
                  />
                  <span className="hidden xl:inline">Follow AI</span>
                </button>
              </StudioTooltip>

              {showBackgroundBadge && aiActivityTabName && (
                <StudioTooltip
                  content={`AI is editing "${aiActivityTabName}" in the background — click to jump once`}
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
                      className="w-1.5 h-1.5 rounded-full bg-[#60A5FA] shrink-0"
                    />
                    <span className="truncate">{aiActivityTabName}</span>
                  </button>
                </StudioTooltip>
              )}
            </div>
          );
        })()}

        <StudioDivider orientation="vertical" className="h-4" />

        {readyTabsCount > 0 && (
          <StudioTooltip
            content={`Batch-export all ${readyTabsCount} READY SVG tab${readyTabsCount === 1 ? '' : 's'} to Inbox`}
            side="bottom"
          >
            <Button
              variant="secondary"
              size="xs"
              disabled={batchExporting}
              onClick={() => void handleBatchExportReadyTabs()}
              className="px-2 whitespace-nowrap shrink-0 border-[#10B981]/50 bg-[#0D261D] hover:bg-[#123629] text-[#6EE7B7] hover:text-white"
            >
              <CheckCircle2 className="w-3.5 h-3.5 text-[#34D399]" />
              <span>Ready</span>
              <span className="font-mono tabular-nums text-[10.5px] text-[#A7F3D0]">
                {readyTabsCount}
              </span>
            </Button>
          </StudioTooltip>
        )}

        <Button
          variant="default"
          size="xs"
          onClick={() => setExportOpen(true)}
          className="px-2.5 whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export</span>
        </Button>

        <CrossStudioProgressPill currentStudio="svg" />

        <div className="flex items-center gap-0.5 shrink-0 bg-[#0B0E15] border border-[#1E2536] rounded-md p-0.5">
          <StudioUtilities>
          <StudioTooltip content="Open Unified Review Folder (Max 10 inspection shots)" side="bottom">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void openUnifiedReviewFolder()}
              aria-label="Open Review Folder"
              className="h-6 w-6 text-[#8B97B4] hover:text-[#60A5FA] relative"
            >
              <Images className="w-3.5 h-3.5 text-[#60A5FA]" />
              {inspectionBanner && (
                <span aria-hidden="true" className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[#60A5FA]" />
              )}
            </Button>
          </StudioTooltip>

          <StudioTooltip content="Open Exported SVGs Folder (D:\Stock Content\_INBOX\VectorMotion\SVG)" side="bottom">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void openSvgExportsFolder()}
              aria-label="Open Exports Folder"
              className="h-6 w-6 text-[#8B97B4] hover:text-[#34D399]"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[#34D399]" />
            </Button>
          </StudioTooltip>

          <StudioTooltip content="Unified Backup & Restore (All 3 Studios)" side="bottom">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setBackupDialogOpen(true)}
              aria-label="Unified Backup"
              className="h-6 w-6 text-[#8B97B4] hover:text-[#60A5FA]"
            >
              <HardDriveDownload className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>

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
              className={`h-6 w-6 ${
                alertsEnabled
                  ? notifPerm === 'granted'
                    ? 'text-[#34D399]'
                    : 'text-[#FBBF24]'
                  : 'text-[#64748B]'
              }`}
            >
              {alertsEnabled ? (
                <Bell className="w-3.5 h-3.5" />
              ) : (
                <BellOff className="w-3.5 h-3.5" />
              )}
            </Button>
          </StudioTooltip>

          </StudioUtilities>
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
              className="h-6 w-6"
            >
              <PanelRight className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>

          {/* Studio Options Menu (Document actions, Live Reveal, Shortcuts) */}
          <div ref={shortcutsAnchorRef} className="relative">
            <DropdownMenu>
              <StudioTooltip content="Studio Options & Shortcuts" side="bottom">
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Studio Options"
                    className="h-6 w-6 relative"
                  >
                    <MoreHorizontal className="w-3.5 h-3.5" />
                    {(liveRevealEnabled || hiddenRevealCount > 0) && (
                      <span
                        aria-hidden="true"
                        className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[#60A5FA]"
                      />
                    )}
                  </Button>
                </DropdownMenuTrigger>
              </StudioTooltip>
              <DropdownMenuContent align="end" className="w-60 p-1.5">
                <DropdownMenuItem onSelect={() => createDocumentTab()}>
                  <FilePlus2 className="w-3.5 h-3.5 text-[#8B97B4]" />
                  <span>New Blank Tab</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setRawSvgOpen(true)}>
                  <Code2 className="w-3.5 h-3.5 text-[#93C5FD]" />
                  <span>View Raw SVG...</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void handleClearCanvas()}>
                  <Eraser className="w-3.5 h-3.5 text-[#FBBF24]" />
                  <span>Clear Canvas</span>
                </DropdownMenuItem>

                <DropdownMenuSeparator />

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
        </div>
      </div>
    </header>
  );
};

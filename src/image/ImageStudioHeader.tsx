import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
  BookOpen,
  CheckCircle2,
  Download,
  FolderOpen,
  HardDriveDownload,
  Images,
  Loader2,
  PanelRight,
  Plug,
  PlugZap,
} from 'lucide-react';
import { StudioTooltip } from '../components/ui/Primitives';
import { Button } from '../components/ui/shadcn/button';
import { StudioDivider } from '../components/ui/StudioControls';
import {
  getDesktopNotificationPermission,
  isStudioAlertsEnabled,
  requestDesktopNotificationPermission,
  setStudioAlertsEnabled,
} from '../utils/studioNotifications';
import { useWorkspaceStore } from '../video/useWorkspaceStore';
import { WorkspaceModeSwitch } from '../video/WorkspaceModeSwitch';
import { useImageStudioStore } from './useImageStudioStore';

export const ImageStudioHeader: React.FC = () => {
  const bridgeStatus = useImageStudioStore((s) => s.bridgeStatus);
  const bridgeDetail = useImageStudioStore((s) => s.bridgeDetail);
  const bridgeHealth = useImageStudioStore((s) => s.bridgeHealth);
  const activeMcpTool = useImageStudioStore((s) => s.activeMcpTool);
  const renderJob = useImageStudioStore((s) => s.renderJob);
  const exportQueue = useImageStudioStore((s) => s.exportQueue);
  const exportSubmitting = useImageStudioStore((s) => s.exportSubmitting);
  const tabs = useImageStudioStore((s) => s.tabs);
  const artifacts = useImageStudioStore((s) => s.artifacts);
  const scene = useImageStudioStore((s) => s.scene);
  const catalogOpen = useImageStudioStore((s) => s.catalogOpen);
  const catalogCount = useImageStudioStore((s) => s.catalogCount);
  const followAiLive = useImageStudioStore((s) => s.followAiLive);
  const toggleFollowAiLive = useImageStudioStore((s) => s.toggleFollowAiLive);
  const toggleBridgeConnection = useImageStudioStore((s) => s.toggleBridgeConnection);
  const setCatalogOpen = useImageStudioStore((s) => s.setCatalogOpen);
  const openExportDialog = useImageStudioStore((s) => s.openExportDialog);
  const enqueueReadyTabs = useImageStudioStore((s) => s.enqueueReadyTabs);
  const toggleMcpDrawer = useImageStudioStore((s) => s.toggleMcpDrawer);
  const openOutputFolder = useImageStudioStore((s) => s.openOutputFolder);
  const showRightPanel = useImageStudioStore((s) => s.showRightPanel);
  const toggleRightPanel = useImageStudioStore((s) => s.toggleRightPanel);
  const showToast = useImageStudioStore((s) => s.showToast);
  const setBackupDialogOpen = useWorkspaceStore((s) => s.setBackupDialogOpen);
  const followAiGlobal = useWorkspaceStore((s) => s.followAiGlobal);
  const isFollowAiOn = followAiGlobal && followAiLive;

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
      showToast('AI & Inspection Alerts ON');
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
    showToast('AI & Inspection Alerts muted');
  };

  useEffect(() => {
    if (!bridgeHealth.wsConnected || !bridgeHealth.lastMcpRequestAt) return;
    const timer = setInterval(() => setNowTick(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [bridgeHealth.wsConnected, bridgeHealth.lastMcpRequestAt]);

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

  const isWsConnected = bridgeHealth.wsConnected || bridgeStatus === 'connected';
  const isTunnelActive = isWsConnected && bridgeHealth.tunnelActive;
  const readyTabsCount = tabs.filter((t) => t.status === 'ready' && t.hasScene).length;
  const activeQueueJobs = exportQueue.filter(
    (q) => q.status === 'rendering' || q.status === 'queued'
  );
  const completedInBatch = exportQueue.filter((q) => q.status === 'complete').length;
  const totalInBatch = completedInBatch + activeQueueJobs.length;
  const currentBatchIndex = Math.min(totalInBatch, completedInBatch + 1);
  const activeRenderingJob = activeQueueJobs.find((q) => q.status === 'rendering');
  const hasMcpActivity = Boolean(activeMcpTool);
  const hasShots = Boolean(artifacts.previewImagePath || artifacts.previewImageUrl);

  const bridgeState: 'live' | 'local-only' | 'connecting' | 'offline' =
    isWsConnected && isTunnelActive
      ? 'live'
      : isWsConnected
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

  const bridgeTooltip =
    bridgeState === 'live'
      ? `Image MCP Live · ${bridgeHealth.tunnelUrl ?? 'Public HTTPS tunnel active'} · Last MCP call: ${formatElapsed(bridgeHealth.lastMcpRequestAt)} (click to open MCP log)`
      : bridgeState === 'local-only'
        ? `Local Image MCP Connected (ws://localhost:4130) · Last MCP call: ${formatElapsed(bridgeHealth.lastMcpRequestAt)} (click to open MCP log)`
        : bridgeState === 'connecting'
          ? 'Connecting to Image MCP on ws://localhost:4130...'
          : `${bridgeDetail || 'Image MCP offline'} · ws://localhost:4130 (click to reconnect)`;

  return (
    <header className="h-11 shrink-0 bg-[#10141C] border-b border-[#1F2636] px-2.5 grid grid-cols-[1fr_auto_1fr] items-center gap-2 select-none relative z-30">
      {/* Left: Brand Icon + Saved Image Catalog */}
      <div className="flex items-center gap-1.5 min-w-0 justify-self-start">
        <StudioTooltip content="VectorMotion Image Studio" side="bottom">
          <div
            aria-label="VectorMotion Image Studio"
            className="w-7 h-7 rounded-md bg-gradient-to-br from-[#0891B2] to-[#0E7490] flex items-center justify-center shrink-0 shadow-xs"
          >
            <svg
              viewBox="0 0 24 24"
              className="w-4 h-4 text-white"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
            >
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <circle cx="8.5" cy="9.5" r="1.5" />
              <path d="m21 15-4.5-4.5L9 18" />
            </svg>
          </div>
        </StudioTooltip>

        <StudioTooltip content="Browse Saved Image Catalog & Backups" side="bottom">
          <Button
            variant={catalogOpen ? 'default' : 'secondary'}
            size="xs"
            onClick={() => setCatalogOpen(!catalogOpen)}
            className="px-2 shrink-0"
          >
            <BookOpen className="w-3.5 h-3.5 text-[#22D3EE]" />
            <span className="hidden sm:inline">Catalog</span>
            <span className="text-[11px] font-mono tabular-nums text-[#67E8F9]">
              {catalogCount}
            </span>
          </Button>
        </StudioTooltip>
      </div>

      {/* Center: Studio Mode Switcher */}
      <div className="justify-self-center">
        <WorkspaceModeSwitch />
      </div>

      {/* Right: Connection | Progress | Follow AI | Shots & Exports | Export Ready | Export | Utility Icons */}
      <div className="flex items-center gap-1.5 shrink-0 justify-self-end">
        <StudioTooltip content={bridgeTooltip} side="bottom">
          <button
            type="button"
            onClick={() => {
              if (isWsConnected) {
                toggleMcpDrawer();
              } else {
                toggleBridgeConnection();
              }
            }}
            className={`h-7 px-2 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              hasMcpActivity
                ? 'bg-[#0C2636] border-[#22D3EE]/70 text-[#A5F3FC]'
                : bridgeState === 'live'
                  ? 'bg-[#0F241B] border-[#1E5B42] text-[#34D399]'
                  : bridgeState === 'local-only'
                    ? 'bg-[#2B210E] border-[#664A18] text-[#FBBF24]'
                    : bridgeState === 'connecting'
                      ? 'bg-[#0E1119] border-[#242B3D] text-[#8B97B4] hover:text-[#E6ECF8]'
                      : 'bg-[#251518] border-[#532B30] text-[#F87171]'
            }`}
          >
            {hasMcpActivity ? (
              <Loader2 className="w-3.5 h-3.5 text-[#22D3EE] animate-spin shrink-0" />
            ) : bridgeState === 'live' ? (
              <PlugZap className="w-3.5 h-3.5 text-[#34D399] shrink-0" />
            ) : bridgeState === 'local-only' ? (
              <AlertTriangle className="w-3.5 h-3.5 text-[#FBBF24] shrink-0" />
            ) : (
              <Plug className="w-3.5 h-3.5 shrink-0" />
            )}
            <span>{bridgeLabel}</span>
          </button>
        </StudioTooltip>

        {(activeRenderingJob || activeQueueJobs.length > 0 || renderJob.status === 'drafting') && (
          <StudioTooltip content="Monitor Active High-Res Image Export Queue" side="bottom">
            <button
              type="button"
              onClick={() => openExportDialog('monitor')}
              className="h-7 px-2 rounded-md border border-[#22D3EE]/55 bg-[#0C2636] hover:bg-[#10344A] text-[11px] font-mono tabular-nums text-[#67E8F9] hover:text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Loader2 className="w-3 h-3 text-[#22D3EE] animate-spin shrink-0" />
              <span>
                {activeRenderingJob
                  ? totalInBatch > 1
                    ? `Export ${currentBatchIndex}/${totalInBatch}`
                    : 'Exporting...'
                  : activeQueueJobs.length > 0
                    ? `Queue (${activeQueueJobs.length})`
                    : 'Preview...'}
              </span>
            </button>
          </StudioTooltip>
        )}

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
            onClick={toggleFollowAiLive}
            className={`h-7 px-2 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              isFollowAiOn
                ? 'bg-[#0891B2] border-[#22D3EE]/80 text-white hover:bg-[#0E7490] shadow-xs'
                : 'bg-[#1E2534] border-[#334155] text-[#CBD5E1] hover:bg-[#273145] hover:text-white'
            }`}
          >
            <span
              aria-hidden="true"
              className={`w-2 h-2 rounded-full shrink-0 ${
                isFollowAiOn ? 'bg-[#A5F3FC]' : 'bg-[#64748B]'
              }`}
            />
            <span className="hidden xl:inline">Follow AI</span>
          </button>
        </StudioTooltip>

        <StudioDivider orientation="vertical" className="h-4" />

        {readyTabsCount > 0 && (
          <StudioTooltip
            content={`Batch-export all ${readyTabsCount} READY image tab${readyTabsCount === 1 ? '' : 's'} sequentially`}
            side="bottom"
          >
            <Button
              variant="secondary"
              size="xs"
              disabled={exportSubmitting}
              onClick={() => void enqueueReadyTabs()}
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
          disabled={!scene}
          onClick={() => openExportDialog('setup')}
          className="px-2.5 whitespace-nowrap shrink-0 bg-[#0891B2] hover:bg-[#06B6D4] text-white"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export</span>
        </Button>

        <div className="flex items-center gap-0.5 shrink-0 bg-[#0B0E15] border border-[#1E2536] rounded-md p-0.5">
          <StudioTooltip content="Open Image Inspection Shots Folder" side="bottom">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void openOutputFolder('drafts')}
              aria-label="Open Inspection Shots Folder"
              className="h-6 w-6 text-[#8B97B4] hover:text-[#22D3EE] relative"
            >
              <Images className="w-3.5 h-3.5 text-[#22D3EE]" />
              {hasShots && (
                <span aria-hidden="true" className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[#22D3EE]" />
              )}
            </Button>
          </StudioTooltip>

          <StudioTooltip content="Open Exported High-Res Images Folder (6K–10K)" side="bottom">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void openOutputFolder('exports')}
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
              className="h-6 w-6 text-[#8B97B4] hover:text-[#22D3EE]"
            >
              <HardDriveDownload className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>

          <StudioTooltip
            content={
              !alertsEnabled
                ? 'AI Alerts muted (click to enable sound + Windows notifications)'
                : notifPerm === 'granted'
                  ? 'Sound & Windows Notifications ON (click to mute)'
                  : 'Sound Alerts ON — click to enable Windows Desktop Notifications'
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
              {alertsEnabled ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
            </Button>
          </StudioTooltip>

          <StudioTooltip
            content={showRightPanel ? 'Hide Inspector' : 'Show Inspector'}
            side="bottom"
          >
            <Button
              variant={showRightPanel ? 'secondary' : 'ghost'}
              size="icon"
              onClick={toggleRightPanel}
              aria-label={showRightPanel ? 'Hide Inspector' : 'Show Inspector'}
              aria-pressed={showRightPanel}
              className="h-6 w-6"
            >
              <PanelRight className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>
        </div>
      </div>
    </header>
  );
};

import React, { useState } from 'react';
import {
  Bell,
  BellOff,
  BookOpen,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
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
import { WorkspaceModeSwitch } from '../video/WorkspaceModeSwitch';
import { useImageStudioStore } from './useImageStudioStore';

export const ImageStudioHeader: React.FC = () => {
  const bridgeStatus = useImageStudioStore((s) => s.bridgeStatus);
  const bridgeHealth = useImageStudioStore((s) => s.bridgeHealth);
  const activeMcpTool = useImageStudioStore((s) => s.activeMcpTool);
  const exportQueue = useImageStudioStore((s) => s.exportQueue);
  const scene = useImageStudioStore((s) => s.scene);
  const catalogOpen = useImageStudioStore((s) => s.catalogOpen);
  const catalogCount = useImageStudioStore((s) => s.catalogCount);
  const followAiLive = useImageStudioStore((s) => s.followAiLive);
  const toggleFollowAiLive = useImageStudioStore((s) => s.toggleFollowAiLive);
  const toggleBridgeConnection = useImageStudioStore((s) => s.toggleBridgeConnection);
  const setCatalogOpen = useImageStudioStore((s) => s.setCatalogOpen);
  const openExportDialog = useImageStudioStore((s) => s.openExportDialog);
  const setRightPanelTab = useImageStudioStore((s) => s.setRightPanelTab);
  const openOutputFolder = useImageStudioStore((s) => s.openOutputFolder);
  const showRightPanel = useImageStudioStore((s) => s.showRightPanel);
  const toggleRightPanel = useImageStudioStore((s) => s.toggleRightPanel);
  const showToast = useImageStudioStore((s) => s.showToast);

  const [alertsEnabled, setAlertsEnabled] = useState(() => isStudioAlertsEnabled());
  const [notifPerm, setNotifPerm] = useState(() => getDesktopNotificationPermission());

  const handleToggleAlerts = async () => {
    if (!alertsEnabled) {
      setStudioAlertsEnabled(true);
      setAlertsEnabled(true);
      if (notifPerm === 'default') setNotifPerm(await requestDesktopNotificationPermission());
      showToast('Image Shots Alerts ON');
      return;
    }
    setStudioAlertsEnabled(false);
    setAlertsEnabled(false);
    showToast('Image Shots Alerts muted');
  };

  const isWsConnected = bridgeHealth.wsConnected || bridgeStatus === 'connected';
  const isTunnelActive = isWsConnected && bridgeHealth.tunnelActive;
  const activeQueueJobs = exportQueue.filter((q) => q.status === 'rendering' || q.status === 'queued');
  const activeRenderingJob = exportQueue.find((q) => q.status === 'rendering');

  return (
    <header className="h-11 shrink-0 bg-[#11141C] border-b border-[#1E2434] px-3 flex items-center justify-between gap-2 select-none z-20">
      <div className="flex items-center gap-2 min-w-0">
        <div className="w-7 h-7 rounded-lg bg-[#0891B2] flex items-center justify-center text-[#042F2E] shadow-sm shrink-0">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <circle cx="8.5" cy="9.5" r="1.5" />
            <path d="m21 15-4.5-4.5L9 18" />
          </svg>
        </div>

        <StudioTooltip content="Browse Saved Image Catalog & Backups">
          <Button
            size="sm"
            variant={catalogOpen ? 'secondary' : 'outline'}
            onClick={() => setCatalogOpen(!catalogOpen)}
            className={`h-7 gap-1.5 text-[11px] font-medium px-2.5 ${
              catalogOpen ? 'bg-[#0891B2]/20 border-[#06B6D4]/50 text-[#67E8F9]' : ''
            }`}
          >
            <BookOpen className="w-3.5 h-3.5 text-[#22D3EE]" />
            <span className="hidden sm:inline">Catalog</span>
            <span className="font-mono tabular-nums text-[#67E8F9]">({catalogCount})</span>
          </Button>
        </StudioTooltip>
      </div>

      <WorkspaceModeSwitch />

      <div className="flex items-center gap-1.5 min-w-0">
        <StudioTooltip
          content={
            !isWsConnected
              ? 'Disconnected from Port 4130 — click to reconnect'
              : isTunnelActive
                ? `Image MCP Online (${bridgeHealth.tunnelUrl}/mcp)`
                : 'Local Image MCP connected (Port 4130)'
          }
        >
          <button
            type="button"
            onClick={() => {
              if (!isWsConnected) toggleBridgeConnection();
              else setRightPanelTab('mcp');
            }}
            className={`h-7 px-2.5 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 ${
              isTunnelActive
                ? 'bg-[#0C291E] border-[#10B981]/50 text-[#6EE7B7]'
                : isWsConnected
                  ? 'bg-[#0C2636] border-[#06B6D4]/45 text-[#67E8F9]'
                  : 'bg-[#171A23] border-[#262E42] text-[#8B97B4] hover:text-white'
            }`}
          >
            {activeMcpTool ? (
              <Loader2 className="w-3 h-3 animate-spin text-[#22D3EE]" />
            ) : isWsConnected ? (
              <PlugZap className="w-3 h-3" />
            ) : (
              <Plug className="w-3 h-3" />
            )}
            <span>{activeMcpTool ? 'AI Active' : isWsConnected ? 'Live' : 'Offline'}</span>
          </button>
        </StudioTooltip>

        {activeQueueJobs.length > 0 && (
          <StudioTooltip content="Monitor active high-res Image Export Queue">
            <button
              type="button"
              onClick={() => openExportDialog('monitor')}
              className="h-7 px-2.5 rounded-md border text-[11px] font-mono tabular-nums inline-flex items-center gap-1.5 bg-[#0C2636] border-[#06B6D4]/55 text-[#67E8F9] cursor-pointer shrink-0"
            >
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>Export {activeRenderingJob ? `1/${activeQueueJobs.length}` : activeQueueJobs.length}</span>
            </button>
          </StudioTooltip>
        )}

        <Button
          size="sm"
          variant={followAiLive ? 'secondary' : 'outline'}
          onClick={toggleFollowAiLive}
          className={`h-7 gap-1 px-2 text-[11px] font-medium ${
            followAiLive ? 'bg-[#0F2C22] border-[#10B981]/45 text-[#6EE7B7]' : 'text-[#8B97B4]'
          }`}
        >
          {followAiLive ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          <span className="hidden lg:inline">Follow AI</span>
        </Button>

        <Button
          size="sm"
          variant="outline"
          onClick={() => void openOutputFolder('drafts')}
          className="h-7 gap-1.5 px-2 text-[11px] font-medium"
        >
          <Images className="w-3.5 h-3.5 text-[#22D3EE]" />
          <span className="hidden sm:inline">Shots</span>
        </Button>

        <Button
          size="sm"
          variant="outline"
          onClick={() => void openOutputFolder('exports')}
          className="h-7 gap-1.5 px-2 text-[11px] font-medium"
        >
          <FolderOpen className="w-3.5 h-3.5 text-[#34D399]" />
          <span className="hidden sm:inline">Exports</span>
        </Button>

        <StudioDivider className="mx-0.5 hidden sm:block" />

        <Button
          size="sm"
          disabled={!scene}
          onClick={() => openExportDialog('setup')}
          className="h-7 px-3 text-[11px] font-semibold gap-1.5 bg-[#0891B2] hover:bg-[#06B6D4] text-white"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export</span>
        </Button>

        <Button
          size="icon"
          variant="ghost"
          onClick={() => void handleToggleAlerts()}
          title={alertsEnabled ? 'Alerts ON' : 'Alerts muted'}
          className={`w-7 h-7 ${alertsEnabled ? 'text-[#6EE7B7]' : 'text-[#64748B]'}`}
        >
          {alertsEnabled ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
        </Button>

        <Button
          size="icon"
          variant={showRightPanel ? 'secondary' : 'ghost'}
          onClick={toggleRightPanel}
          className="w-7 h-7"
        >
          <PanelRight className="w-3.5 h-3.5" />
        </Button>
      </div>
    </header>
  );
};

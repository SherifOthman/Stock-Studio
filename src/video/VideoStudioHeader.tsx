import React from 'react';
import {
  AlertTriangle,
  BookOpen,
  ChevronDown,
  FolderOpen,
  PanelRight,
  Plug,
  PlugZap,
  Sparkles,
} from 'lucide-react';
import { StudioTooltip } from '../components/ui/Primitives';
import { Button } from '../components/ui/shadcn/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../components/ui/shadcn/dropdown-menu';
import { StudioDivider } from '../components/ui/StudioControls';
import { VIDEO_STARTER_SCENES } from './starters';
import { useVideoStudioStore } from './useVideoStudioStore';
import { WorkspaceModeSwitch } from './WorkspaceModeSwitch';

export const VideoStudioHeader: React.FC = () => {
  const bridgeStatus = useVideoStudioStore((s) => s.bridgeStatus);
  const bridgeDetail = useVideoStudioStore((s) => s.bridgeDetail);
  const bridgeHealth = useVideoStudioStore((s) => s.bridgeHealth);
  const catalogOpen = useVideoStudioStore((s) => s.catalogOpen);
  const catalogCount = useVideoStudioStore((s) => s.catalogCount);
  const toggleBridgeConnection = useVideoStudioStore((s) => s.toggleBridgeConnection);
  const loadStarterScene = useVideoStudioStore((s) => s.loadStarterScene);
  const setCatalogOpen = useVideoStudioStore((s) => s.setCatalogOpen);
  const openOutputFolder = useVideoStudioStore((s) => s.openOutputFolder);
  const showRightPanel = useVideoStudioStore((s) => s.showRightPanel);
  const toggleRightPanel = useVideoStudioStore((s) => s.toggleRightPanel);

  const isWsConnected = bridgeHealth.wsConnected || bridgeStatus === 'connected';
  const isTunnelActive = isWsConnected && bridgeHealth.tunnelActive;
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
      ? 'Video Live'
      : bridgeState === 'local-only'
        ? 'Video Local'
        : bridgeState === 'connecting'
          ? 'Connecting'
          : 'Video Offline';

  const bridgeTooltip =
    bridgeState === 'live'
      ? `Video MCP Live · ${bridgeHealth.tunnelUrl ?? 'Public HTTPS tunnel active'} (Port 4120)`
      : bridgeState === 'local-only'
        ? 'Local Video MCP Connected (ws://localhost:4120) · Remote tunnel inactive'
        : bridgeState === 'connecting'
          ? 'Connecting to Video MCP on ws://localhost:4120...'
          : `${bridgeDetail || 'Video MCP offline'} · ws://localhost:4120 (click to reconnect)`;

  return (
    <header className="h-11 shrink-0 bg-[#10141C] border-b border-[#1F2636] px-2.5 grid grid-cols-[1fr_auto_1fr] items-center gap-2 select-none relative z-30">
      {/* Left: Brand Icon + Starters + Lightweight Metadata Catalog */}
      <div className="flex items-center gap-1.5 min-w-0 justify-self-start">
        <StudioTooltip content="VectorMotion Video Studio" side="bottom">
          <div
            aria-label="VectorMotion Video Studio"
            className="w-7 h-7 rounded-md bg-gradient-to-br from-[#0284C7] to-[#1D4ED8] flex items-center justify-center shrink-0 shadow-xs"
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
              <Sparkles className="w-3.5 h-3.5 text-[#38BDF8]" />
              <span>Starters</span>
              <ChevronDown className="w-3 h-3 opacity-70" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            {VIDEO_STARTER_SCENES.map((starter) => (
              <DropdownMenuItem
                key={starter.id}
                onSelect={() => loadStarterScene(starter.id)}
                className="flex flex-col items-start gap-0.5 py-1.5"
              >
                <div className="w-full flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[#E6ECF8]">{starter.title}</span>
                  <span className="text-[10px] font-mono text-[#7DD3FC]">
                    {starter.engine === '3d-webgl' ? '3D' : '2D'} · {starter.recommendedDurationSec}s
                  </span>
                </div>
                <span className="text-[10px] text-[#7D8CA8] line-clamp-1">{starter.description}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <StudioTooltip content="Browse lightweight on-disk Video Production Catalog" side="bottom">
          <Button
            variant={catalogOpen ? 'default' : 'secondary'}
            size="xs"
            onClick={() => setCatalogOpen(true)}
            className="px-2 shrink-0"
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Catalog</span>
            <span className="text-[11px] font-mono tabular-nums text-[#7DD3FC]">
              ({catalogCount})
            </span>
          </Button>
        </StudioTooltip>
      </div>

      {/* Center: Prominent Studio Mode Switcher (SVG Studio | Video Studio) */}
      <div className="justify-self-center">
        <WorkspaceModeSwitch />
      </div>

      {/* Right: Video MCP Bridge (4120) | Single Output Folder Menu | Controls Toggle */}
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

        <StudioDivider orientation="vertical" className="h-4" />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="secondary" size="xs" className="px-2.5 whitespace-nowrap shrink-0">
              <FolderOpen className="w-3.5 h-3.5" />
              <span>Output Folder</span>
              <ChevronDown className="w-3 h-3 opacity-70" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem onSelect={() => void openOutputFolder('drafts')}>
              <FolderOpen className="w-3.5 h-3.5 text-[#38BDF8]" />
              <span>Open Drafts Folder</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void openOutputFolder('exports')}>
              <FolderOpen className="w-3.5 h-3.5 text-[#34D399]" />
              <span>Open Exports Folder</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void openOutputFolder('root')}>
              <FolderOpen className="w-3.5 h-3.5 text-[#94A3B8]" />
              <span>Open Output Root</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <StudioTooltip
          content={showRightPanel ? 'Hide Video Controls' : 'Show Video Controls'}
          side="bottom"
        >
          <Button
            variant={showRightPanel ? 'secondary' : 'ghost'}
            size="icon"
            onClick={toggleRightPanel}
            aria-label={showRightPanel ? 'Hide Video Controls' : 'Show Video Controls'}
            aria-pressed={showRightPanel}
          >
            <PanelRight className="w-3.5 h-3.5" />
          </Button>
        </StudioTooltip>
      </div>
    </header>
  );
};

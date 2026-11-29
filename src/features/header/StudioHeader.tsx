import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  Download,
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
  Terminal,
  Undo2,
  Upload,
} from 'lucide-react';
import { triggerBlobDownload } from '../../adapters/renderAdapter';
import { Button, CustomSelect, StudioTooltip } from '../../components/ui/Primitives';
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
  const playgroundOpen = useStudioStore((s) => s.playgroundOpen);
  const setPlaygroundOpen = useStudioStore((s) => s.setPlaygroundOpen);
  const setExportOpen = useStudioStore((s) => s.setExportOpen);
  const galleryOpen = useStudioStore((s) => s.galleryOpen);
  const setGalleryOpen = useStudioStore((s) => s.setGalleryOpen);
  const galleryProjectCount = useStudioStore((s) => s.galleryProjects.length);
  const shortcutsOpen = useStudioStore((s) => s.shortcutsOpen);
  const setShortcutsOpen = useStudioStore((s) => s.setShortcutsOpen);
  const showRightDock = useStudioStore((s) => s.showRightDock);
  const toggleRightDock = useStudioStore((s) => s.toggleRightDock);

  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [widthDraft, setWidthDraft] = useState(String(artboard.width));
  const [heightDraft, setHeightDraft] = useState(String(artboard.height));
  const cancelNextBlurRef = useRef(false);
  const fileMenuRef = useRef<HTMLDivElement>(null);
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

  useEffect(() => {
    if (!fileMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!fileMenuRef.current?.contains(e.target as Node)) {
        setFileMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFileMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [fileMenuOpen]);

  // Strictly separate Vector presets (stock) vs Motion presets (video)
  const { presetOptions, activePresetValue } = useMemo(() => {
    const targetCategory = mode === 'vector' ? 'stock' : 'video';
    const basePresets = (Object.keys(ARTBOARD_PRESETS) as ArtboardPresetId[])
      .map((key) => ARTBOARD_PRESETS[key])
      .filter((p) => p.category === targetCategory);

    const exactMatch = basePresets.find(
      (p) => p.width === artboard.width && p.height === artboard.height
    );

    const opts: Array<{ value: ArtboardPresetId | 'custom'; label: string; meta: string }> =
      basePresets.map((p) => ({
        value: p.id,
        label: p.label,
        meta: p.aspectLabel,
      }));

    if (!exactMatch) {
      opts.push({
        value: 'custom',
        label: 'Custom Size',
        meta: `${artboard.width}×${artboard.height}`,
      });
    }

    return {
      presetOptions: opts,
      activePresetValue: (exactMatch ? exactMatch.id : 'custom') as ArtboardPresetId | 'custom',
    };
  }, [mode, artboard.width, artboard.height]);

  const megapixels = (artboard.width * artboard.height) / 1_000_000;
  const isStockSafeMp = megapixels >= 15 && megapixels <= 25;

  const handleArtboardChange = async (preset: ArtboardPresetId | 'custom') => {
    if (preset === 'custom') return;
    await dispatchCommand({ type: 'set_artboard', preset, recenterLayers: true }, 'ui');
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
    setFileMenuOpen(false);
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
        ? `Local WebSocket connected (ws://localhost:4110), but ngrok public tunnel is down — Gemini cannot reach Studio until tunnel restarts. Last MCP call: ${formatElapsed(bridgeHealth.lastMcpRequestAt)}`
        : bridgeState === 'connecting'
          ? `Connecting to ws://localhost:4110...`
          : `${bridgeDetail || 'Local MCP companion offline'} · ws://localhost:4110 (click to reconnect)`;

  return (
    <header className="h-11 shrink-0 bg-[#12151E] border-b border-[#242B3D] px-2.5 flex items-center justify-between gap-2.5 select-none relative z-30">
      {/* Left: Brand + File Menu + Undo/Redo */}
      <div className="flex items-center gap-2 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <div className="w-6 h-6 rounded-md bg-[#4F7CFF] flex items-center justify-center shrink-0">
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
          <span className="text-sm font-semibold tracking-tight text-[#F1F5FF] whitespace-nowrap shrink-0">
            VectorMotion Studio
          </span>
        </div>

        <div className="h-5 w-px bg-[#242B3D] shrink-0" />

        {/* File Menu: New Blank Tab, Import .svg, Backup/Restore JSON */}
        <div ref={fileMenuRef} className="relative shrink-0">
          <Button
            variant={fileMenuOpen ? 'primary' : 'ghost'}
            size="xs"
            onClick={() => setFileMenuOpen((v) => !v)}
            aria-expanded={fileMenuOpen}
            aria-haspopup="menu"
            className="px-2 text-[#C5CFE4] hover:text-white"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>File</span>
            <ChevronDown className="w-3 h-3 opacity-70" />
          </Button>

          {fileMenuOpen && (
            <div
              role="menu"
              className="absolute left-0 top-full mt-1.5 z-50 w-56 rounded-lg bg-[#131722] border border-[#2B3550] shadow-[0_18px_48px_rgba(0,0,0,0.75)] py-1 text-xs text-[#D5DDF0]"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  createDocumentTab();
                }}
                className="w-full px-2.5 h-7 flex items-center gap-2 hover:bg-[#1D2842] hover:text-white cursor-pointer transition-colors"
              >
                <FilePlus2 className="w-3.5 h-3.5 text-[#8B97B4]" />
                <span>New Blank Tab</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  setGalleryOpen(true);
                }}
                className="w-full px-2.5 h-7 flex items-center gap-2 hover:bg-[#1D2842] hover:text-white cursor-pointer transition-colors"
              >
                <LayoutGrid className="w-3.5 h-3.5 text-[#8B97B4]" />
                <span>Open Project Gallery...</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  svgFileInputRef.current?.click();
                }}
                className="w-full px-2.5 h-7 flex items-center gap-2 hover:bg-[#1D2842] hover:text-white cursor-pointer transition-colors"
              >
                <FileCode2 className="w-3.5 h-3.5 text-[#60A5FA]" />
                <span>Import .svg as New Tab...</span>
              </button>

              <div className="h-px bg-[#202739] my-1" />

              <button
                type="button"
                role="menuitem"
                onClick={() => void handleBackupWorkspace()}
                className="w-full px-2.5 h-7 flex items-center gap-2 hover:bg-[#1D2842] hover:text-white cursor-pointer transition-colors"
              >
                <FileJson className="w-3.5 h-3.5 text-[#8B97B4]" />
                <span>Backup Workspace (.json)</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  jsonFileInputRef.current?.click();
                }}
                className="w-full px-2.5 h-7 flex items-center gap-2 hover:bg-[#1D2842] hover:text-white cursor-pointer transition-colors"
              >
                <Upload className="w-3.5 h-3.5 text-[#8B97B4]" />
                <span>Restore Backup (.json)...</span>
              </button>
            </div>
          )}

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
        </div>

        <StudioTooltip content="Open Auto-Saved Project Gallery" side="bottom">
          <Button
            variant={galleryOpen ? 'primary' : 'secondary'}
            size="xs"
            onClick={() => setGalleryOpen(true)}
            className="px-2 shrink-0"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            <span>Gallery</span>
            <span className="ml-0.5 px-1 py-0 rounded bg-[#0B0D12]/60 text-[10px] font-mono tabular-nums text-[#93C5FD]">
              {galleryProjectCount}
            </span>
          </Button>
        </StudioTooltip>

        <StudioTooltip content="Import .svg file into editable Studio layers" side="bottom">
          <Button
            variant="ghost"
            size="xs"
            onClick={() => svgFileInputRef.current?.click()}
            className="px-2 text-[#C5CFE4] hover:text-white shrink-0"
          >
            <Upload className="w-3.5 h-3.5 text-[#60A5FA]" />
            <span className="hidden xl:inline">Import SVG</span>
          </Button>
        </StudioTooltip>

        <div className="flex items-center gap-1 shrink-0">
          <StudioTooltip content="Undo" shortcut={STUDIO_SHORTCUTS.undo()} side="bottom">
            <Button
              variant="ghost"
              size="xs"
              onClick={undo}
              disabled={!canUndo}
              aria-label="Undo"
              className="w-7 px-0"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>
          <StudioTooltip content="Redo" shortcut={STUDIO_SHORTCUTS.redo()} side="bottom">
            <Button
              variant="ghost"
              size="xs"
              onClick={redo}
              disabled={!canRedo}
              aria-label="Redo"
              className="w-7 px-0"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>
        </div>
      </div>

      {/* Center: Mode Switcher + Mode-Isolated Artboard Preset */}
      <div className="flex items-center gap-2.5 shrink-0">
        <div
          role="tablist"
          aria-label="Studio Mode"
          className="flex items-center p-0.5 rounded-lg bg-[#0B0D12] border border-[#242B3D]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'vector'}
            onClick={() => setMode('vector')}
            className={`h-7 px-3 rounded-md text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              mode === 'vector'
                ? 'bg-[#1A1F2E] text-white'
                : 'text-[#8B97B4] hover:text-[#E6ECF8]'
            }`}
          >
            <PenTool className="w-3.5 h-3.5" />
            Vector Studio
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'motion'}
            onClick={() => setMode('motion')}
            className={`h-7 px-3 rounded-md text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              mode === 'motion'
                ? 'bg-[#1A1F2E] text-white'
                : 'text-[#8B97B4] hover:text-[#E6ECF8]'
            }`}
          >
            <Film className="w-3.5 h-3.5" />
            Motion Studio
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <CustomSelect
            ariaLabel="Artboard Preset"
            value={activePresetValue}
            options={presetOptions}
            onChange={(preset) => void handleArtboardChange(preset)}
            className="w-36"
          />

          <div className="hidden lg:flex items-center gap-1 bg-[#0B0D12] border border-[#242B3D] rounded-md h-8 px-1.5">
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
                className="w-12 bg-transparent text-[11px] font-mono tabular-nums text-[#E6ECF8] focus:outline-none focus:text-white [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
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
                className="w-12 bg-transparent text-[11px] font-mono tabular-nums text-[#E6ECF8] focus:outline-none focus:text-white [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
            </label>
          </div>

          <StudioTooltip
            content={
              isStockSafeMp
                ? `${megapixels.toFixed(2)} MP — Universal stock-safe (15–25 MP)`
                : `${megapixels.toFixed(2)} MP — Outside 15–25 MP microstock sweet spot`
            }
            side="bottom"
          >
            <span
              className={`hidden xl:inline-flex items-center h-6 px-1.5 rounded text-[10px] font-mono tabular-nums font-medium border whitespace-nowrap ${
                isStockSafeMp
                  ? 'bg-[#0F291E] border-[#1E5B42] text-[#34D399]'
                  : 'bg-[#291E0F] border-[#5C4118] text-[#FBBF24]'
              }`}
            >
              {megapixels.toFixed(1)} MP
            </span>
          </StudioTooltip>
        </div>
      </div>

      {/* Right: Bridge + Toggleable Shortcuts Popover + MCP Bus + Export */}
      <div className="flex items-center gap-1.5 shrink-0">
        <StudioTooltip content={bridgeTooltip} side="bottom">
          <button
            type="button"
            onClick={toggleBridgeConnection}
            className={`h-8 px-2.5 rounded-md border text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              bridgeState === 'live'
                ? 'bg-[#0F291E] border-[#1E5B42] text-[#34D399]'
                : bridgeState === 'local-only'
                  ? 'bg-[#2B210E] border-[#664A18] text-[#FBBF24]'
                  : bridgeState === 'connecting'
                    ? 'bg-[#0E1119] border-[#242B3D] text-[#8B97B4] hover:text-[#E6ECF8] hover:border-[#343E59]'
                    : 'bg-[#26181A] border-[#532B30] text-[#F87171]'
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

        <div ref={shortcutsAnchorRef} className="relative">
          <StudioTooltip content="Toggle essential shortcuts" shortcut="?" side="bottom">
            <Button
              variant={shortcutsOpen ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => setShortcutsOpen(!shortcutsOpen)}
              aria-label="Keyboard Shortcuts"
              aria-expanded={shortcutsOpen}
              className="px-2.5"
            >
              <Keyboard className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Shortcuts</span>
            </Button>
          </StudioTooltip>
          <ShortcutsPopover anchorRef={shortcutsAnchorRef} />
        </div>

        <StudioTooltip content="Toggle AI / MCP Command Bus Drawer" side="bottom">
          <Button
            variant={playgroundOpen ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setPlaygroundOpen(!playgroundOpen)}
          >
            <Terminal className="w-3.5 h-3.5" />
            MCP Bus
          </Button>
        </StudioTooltip>

        <Button variant="primary" size="sm" onClick={() => setExportOpen(true)}>
          <Download className="w-3.5 h-3.5" />
          Export
        </Button>

        <StudioTooltip
          content={showRightDock ? 'Hide Right Dock' : 'Show Right Dock'}
          shortcut={STUDIO_SHORTCUTS.toggleRightDock()}
          side="bottom"
        >
          <Button
            variant={showRightDock ? 'secondary' : 'ghost'}
            size="sm"
            onClick={toggleRightDock}
            aria-label={showRightDock ? 'Hide Right Dock' : 'Show Right Dock'}
            aria-pressed={showRightDock}
            className="w-8 px-0"
          >
            <PanelRight className="w-3.5 h-3.5" />
          </Button>
        </StudioTooltip>
      </div>
    </header>
  );
};

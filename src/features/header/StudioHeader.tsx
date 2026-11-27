import React, { useMemo, useRef } from 'react';
import {
  Download,
  Film,
  Keyboard,
  PenTool,
  Plug,
  PlugZap,
  Redo2,
  RotateCcw,
  Terminal,
  Undo2,
} from 'lucide-react';
import { Button, CustomSelect, StudioTooltip } from '../../components/ui/Primitives';
import { ARTBOARD_PRESETS, ArtboardPresetId } from '../../core/types';
import { useStudioStore } from '../../store/useStudioStore';
import { ShortcutsPopover } from './ShortcutsModal';

export const StudioHeader: React.FC = () => {
  const mode = useStudioStore((s) => s.mode);
  const setMode = useStudioStore((s) => s.setMode);
  const artboard = useStudioStore((s) => s.document.artboard);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const resetViewport = useStudioStore((s) => s.resetViewport);
  const resetToDefaultComposition = useStudioStore((s) => s.resetToDefaultComposition);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);
  const canUndo = useStudioStore((s) => s.historyPast.length > 0);
  const canRedo = useStudioStore((s) => s.historyFuture.length > 0);
  const bridgeStatus = useStudioStore((s) => s.bridgeStatus);
  const bridgeDetail = useStudioStore((s) => s.bridgeDetail);
  const toggleBridgeConnection = useStudioStore((s) => s.toggleBridgeConnection);
  const playgroundOpen = useStudioStore((s) => s.playgroundOpen);
  const setPlaygroundOpen = useStudioStore((s) => s.setPlaygroundOpen);
  const setExportOpen = useStudioStore((s) => s.setExportOpen);
  const shortcutsOpen = useStudioStore((s) => s.shortcutsOpen);
  const setShortcutsOpen = useStudioStore((s) => s.setShortcutsOpen);

  const shortcutsAnchorRef = useRef<HTMLDivElement>(null);

  // Strictly separate Vector presets (stock) vs Motion presets (video)
  const presetOptions = useMemo(() => {
    const targetCategory = mode === 'vector' ? 'stock' : 'video';
    return (Object.keys(ARTBOARD_PRESETS) as ArtboardPresetId[])
      .map((key) => ARTBOARD_PRESETS[key])
      .filter((p) => p.category === targetCategory)
      .map((p) => ({
        value: p.id,
        label: p.label,
        meta: p.aspectLabel,
      }));
  }, [mode]);

  const handleArtboardChange = async (preset: ArtboardPresetId) => {
    await dispatchCommand({ type: 'set_artboard', preset }, 'ui');
    resetViewport();
  };

  const bridgeLabel =
    bridgeStatus === 'connected'
      ? 'Bridge Live'
      : bridgeStatus === 'connecting'
        ? 'Connecting'
        : bridgeStatus === 'error'
          ? 'Bridge Offline'
          : 'Local Bridge';

  return (
    <header className="h-12 shrink-0 bg-[#12151E] border-b border-[#242B3D] px-3 flex items-center justify-between gap-3 select-none relative z-30">
      {/* Left: Brand + Undo/Redo + Temporary Reset */}
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <div className="w-7 h-7 rounded-md bg-[#4F7CFF] flex items-center justify-center shrink-0">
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

        <div className="flex items-center gap-1 shrink-0">
          <StudioTooltip content="Undo" shortcut="⌘Z" side="bottom">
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
          <StudioTooltip content="Redo" shortcut="⌘⇧Z" side="bottom">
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

          {/* Temporary testing reset button */}
          <StudioTooltip content="Temporary: Reset canvas to default starter scene" side="bottom">
            <Button
              variant="ghost"
              size="xs"
              onClick={resetToDefaultComposition}
              aria-label="Reset starter scene"
              className="px-2 text-[#9BA6C0] hover:text-white"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset</span>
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

        <div className="flex items-center gap-2 shrink-0">
          <CustomSelect
            ariaLabel="Artboard Preset"
            value={artboard.preset}
            options={presetOptions}
            onChange={(preset) => void handleArtboardChange(preset)}
            className="w-40"
          />
          <span className="text-[11px] font-mono tabular-nums text-[#6F7C9B] whitespace-nowrap hidden xl:inline">
            {artboard.width}×{artboard.height}
          </span>
        </div>
      </div>

      {/* Right: Bridge + Toggleable Shortcuts Popover + MCP Bus + Export */}
      <div className="flex items-center gap-1.5 shrink-0">
        <StudioTooltip
          content={`${bridgeDetail} · ws://localhost:4110`}
          side="bottom"
        >
          <button
            type="button"
            onClick={toggleBridgeConnection}
            className={`h-8 px-2.5 rounded-md border text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              bridgeStatus === 'connected'
                ? 'bg-[#0F291E] border-[#1E5B42] text-[#34D399]'
                : bridgeStatus === 'error'
                  ? 'bg-[#26181A] border-[#532B30] text-[#F87171]'
                  : 'bg-[#0E1119] border-[#242B3D] text-[#8B97B4] hover:text-[#E6ECF8] hover:border-[#343E59]'
            }`}
          >
            {bridgeStatus === 'connected' ? (
              <PlugZap className="w-3.5 h-3.5 text-[#34D399]" />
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
      </div>
    </header>
  );
};

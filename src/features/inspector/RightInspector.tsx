import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeCenter,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeCenter,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  ChevronsUp,
  ChevronUp,
  Copy,
  Download,
  Layers,
  Link2,
  PanelRightClose,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Unlink2,
  X,
  XCircle,
} from 'lucide-react';
import { ColorSwatchPicker } from '../../components/ui/ColorSwatchPicker';
import { Button, CustomSelect, StudioTooltip, Switch } from '../../components/ui/Primitives';
import { extractLayerPaintStyle } from '../../core/document/svgEngine';
import {
  getAncestorWorldMatrix,
  worldDeltaToLocalDelta,
} from '../../core/document/transformMatrix';
import { MOTION_PRESET_LABELS } from '../../core/motion/motionEngine';
import {
  AlignmentMode,
  EasingType,
  GradientStop,
  LayerFillMode,
  MotionPreset,
} from '../../core/types';
import { STUDIO_SHORTCUTS } from '../../core/utils/shortcuts';
import { RightDockTab, useStudioStore } from '../../store/useStudioStore';
import { BackdropsTab, LayersTab, MyKitTab } from '../sidebar/LeftPanel';

const NumericField: React.FC<{
  label: string;
  value: number;
  suffix?: string;
  min?: number;
  max?: number;
  onCommit: (next: number) => void;
}> = ({ label, value, suffix, min, max, onCommit }) => {
  const rounded = Math.round(value * 10) / 10;
  const [draft, setDraft] = useState(String(rounded));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setDraft(String(Math.round(value * 10) / 10));
    }
  }, [value, focused]);

  const commit = () => {
    const parsed = parseFloat(draft);
    if (!Number.isFinite(parsed)) {
      setDraft(String(rounded));
      return;
    }
    let clamped = parsed;
    if (min !== undefined) clamped = Math.max(min, clamped);
    if (max !== undefined) clamped = Math.min(max, clamped);
    if (Math.abs(clamped - rounded) > 0.05) {
      onCommit(clamped);
    }
    setDraft(String(Math.round(clamped * 10) / 10));
  };

  return (
    <label className="flex items-center h-7 rounded bg-[#0E1119] border border-[#242B3D] focus-within:border-[#4F7CFF] px-1.5 gap-1">
      <span className="text-[10px] font-medium text-[#6F7C9B] shrink-0 select-none w-3.5">
        {label}
      </span>
      <input
        type="text"
        inputMode="decimal"
        value={draft}
        onFocus={(e) => {
          setFocused(true);
          e.currentTarget.select();
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          setFocused(false);
          commit();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            setDraft(String(rounded));
            e.currentTarget.blur();
          }
        }}
        aria-label={label}
        className="w-full min-w-0 bg-transparent text-[11px] font-mono tabular-nums text-[#E6ECF8] focus:outline-none text-right"
      />
      {suffix && (
        <span className="text-[10px] font-mono text-[#6F7C9B] shrink-0 select-none">
          {suffix}
        </span>
      )}
    </label>
  );
};

const MOTION_OPTIONS = (Object.keys(MOTION_PRESET_LABELS) as MotionPreset[]).map((p) => ({
  value: p,
  label: MOTION_PRESET_LABELS[p],
}));

const EASING_OPTIONS: Array<{ value: EasingType; label: string }> = [
  { value: 'sine', label: 'Sine' },
  { value: 'ease-in-out', label: 'Ease In-Out' },
  { value: 'ease-out', label: 'Ease Out' },
  { value: 'linear', label: 'Linear' },
];

export const RightInspector: React.FC = () => {
  const layers = useStudioStore((s) => s.layers);
  const documentName = useStudioStore((s) => s.document.name);
  const documentSvg = useStudioStore((s) => s.document.svgString);
  const layerBBoxes = useStudioStore((s) => s.layerBBoxes);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const mode = useStudioStore((s) => s.mode);
  const auditReport = useStudioStore((s) => s.auditReport);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const runAtomicAction = useStudioStore((s) => s.runAtomicAction);
  const resetToDefaultComposition = useStudioStore((s) => s.resetToDefaultComposition);
  const showToast = useStudioStore((s) => s.showToast);
  const rightDockTab = useStudioStore((s) => s.rightDockTab);
  const setRightDockTab = useStudioStore((s) => s.setRightDockTab);
  const setShowRightDock = useStudioStore((s) => s.setShowRightDock);

  const dockRef = useRef<HTMLElement>(null);
  const [flattenNotice, setFlattenNotice] = useState<string | null>(null);
  const [aspectLocked, setAspectLocked] = useState(true);
  const [layersHeight, setLayersHeight] = useState(260);
  const [layersCollapsed, setLayersCollapsed] = useState(false);

  const handleSplitterPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = layersHeight;

    const onMove = (ev: PointerEvent) => {
      const dockH = dockRef.current?.getBoundingClientRect().height ?? 720;
      const maxH = Math.max(180, dockH - 180);
      const nextH = Math.max(140, Math.min(maxH, startH + (startY - ev.clientY)));
      setLayersHeight(nextH);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const selectedLayers = useMemo(
    () => layers.filter((l) => selectedLayerIds.includes(l.id)),
    [layers, selectedLayerIds]
  );
  const unlockedSelected = useMemo(
    () => selectedLayers.filter((l) => !l.locked && l.visible),
    [selectedLayers]
  );
  const primaryLayer = selectedLayers[selectedLayers.length - 1] ?? null;
  const isMulti = selectedLayers.length > 1;
  const canDistribute = unlockedSelected.length >= 3;

  const handleAlign = (alignment: AlignmentMode) => {
    if (unlockedSelected.length === 0) return;
    if ((alignment === 'distributeH' || alignment === 'distributeV') && !canDistribute) return;
    void dispatchCommand(
      {
        type: 'align_layers',
        layerIds: unlockedSelected.map((l) => l.id),
        alignment,
      },
      'ui'
    );
  };

  const handleDuplicate = async () => {
    if (selectedLayerIds.length === 0) return;
    const ids = [...selectedLayerIds];
    await runAtomicAction(async () => {
      const newIds: string[] = [];
      for (const id of ids) {
        const res = await dispatchCommand({ type: 'duplicate_layer', layerId: id }, 'ui');
        if (
          res.ok &&
          res.data &&
          typeof res.data === 'object' &&
          'duplicatedLayerId' in res.data
        ) {
          newIds.push(String((res.data as { duplicatedLayerId: string }).duplicatedLayerId));
        }
      }
      if (newIds.length > 0) {
        useStudioStore.getState().setSelectedLayerIds(newIds);
      }
    });
  };

  const handleArrange = (action: 'front' | 'forward' | 'backward' | 'back') => {
    if (!primaryLayer || primaryLayer.locked) return;
    void dispatchCommand({ type: 'arrange_layer', layerId: primaryLayer.id, action }, 'ui');
  };

  const handleExportCleanSvg = async () => {
    const res = await dispatchCommand(
      { type: 'export_clean_svg', flattenOpacity: false, includeHiddenLayers: false },
      'ui'
    );
    if (res.ok && res.data && typeof res.data === 'object' && 'svg' in res.data) {
      const svgText = String((res.data as { svg: string }).svg);
      const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = window.document.createElement('a');
      const safeName = (documentName || 'vectormotion-artwork')
        .trim()
        .replace(/[^a-zA-Z0-9_-]+/g, '_');
      a.href = url;
      a.download = `${safeName}.svg`;
      window.document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }
  };

  // Union colors across all selected layers for live batch recoloring
  const combinedColors = useMemo(() => {
    const set = new Set<string>();
    for (const l of selectedLayers) {
      for (const c of l.colors) set.add(c);
    }
    return Array.from(set);
  }, [selectedLayers]);

  const handleRecolor = (fromHex: string, toHex: string) => {
    if (selectedLayers.length === 0 || fromHex.toUpperCase() === toHex.toUpperCase()) return;
    const upper = toHex.toUpperCase();
    const fromUpper = fromHex.toUpperCase();
    const coalesceKey = `recolor:${selectedLayers.map((l) => l.id).join(',')}`;
    void runAtomicAction(
      async () => {
        for (const l of selectedLayers) {
          if (l.colors.some((c) => c.toUpperCase() === fromUpper)) {
            await dispatchCommand(
              {
                type: 'recolor_layer',
                layerId: l.id,
                fromColor: fromUpper,
                toColor: upper,
              },
              'ui'
            );
          }
        }
      },
      { coalesceKey }
    );
  };

  const handleShapeParam = (
    params: {
      rx?: number;
      sides?: number;
      points?: number;
      innerRatio?: number;
      strokeWidth?: number;
    },
    coalesce = true
  ) => {
    if (!primaryLayer) return;
    const paramKey = Object.keys(params).sort().join(',');
    void dispatchCommand(
      {
        type: 'update_shape_params',
        layerId: primaryLayer.id,
        params,
      },
      'ui',
      coalesce ? { coalesceKey: `shape:${primaryLayer.id}:${paramKey}` } : undefined
    );
  };

  const handleMotionPatch = (
    patch: Partial<NonNullable<typeof primaryLayer>['motion']>,
    coalesce = false
  ) => {
    if (!primaryLayer) return;
    const patchKey = Object.keys(patch).sort().join(',');
    void dispatchCommand(
      {
        type: 'set_layer_motion',
        layerId: primaryLayer.id,
        motion: patch,
      },
      'ui',
      coalesce ? { coalesceKey: `motion:${primaryLayer.id}:${patchKey}` } : undefined
    );
  };

  const handleFlatten = async () => {
    if (!auditReport.canAutoFlatten) return;
    const res = await dispatchCommand(
      { type: 'flatten_for_illustrator', removeFilters: true },
      'ui'
    );
    if (res.ok && res.data && typeof res.data === 'object') {
      const d = res.data as { flattenedCount?: number; removedFiltersCount?: number };
      const msg = `Flattened ${d.flattenedCount ?? 0} node(s) · Removed ${d.removedFiltersCount ?? 0} filter(s)`;
      setFlattenNotice(msg);
      showToast(msg);
      setTimeout(() => setFlattenNotice(null), 3500);
    }
  };

  const shapeMeta = !isMulti ? primaryLayer?.shapeMeta : undefined;
  const showShapeControls = Boolean(
    shapeMeta &&
      (shapeMeta.kind === 'rect' ||
        shapeMeta.kind === 'polygon' ||
        shapeMeta.kind === 'star' ||
        shapeMeta.kind === 'line')
  );

  const primaryBox = primaryLayer ? layerBBoxes[primaryLayer.id] ?? null : null;

  const paintStyle = useMemo(() => {
    if (!primaryLayer || isMulti) return null;
    const style = extractLayerPaintStyle(documentSvg, primaryLayer.id);
    return style.hasEditableShapes ? style : null;
  }, [documentSvg, primaryLayer, isMulti]);

  const handleNumericPosition = (axis: 'x' | 'y', targetVal: number) => {
    if (!primaryLayer || primaryLayer.locked || !primaryBox) return;
    const worldDx = axis === 'x' ? targetVal - primaryBox.x : 0;
    const worldDy = axis === 'y' ? targetVal - primaryBox.y : 0;
    const localDelta = worldDeltaToLocalDelta(
      worldDx,
      worldDy,
      getAncestorWorldMatrix(primaryLayer.id, layers)
    );
    void dispatchCommand(
      {
        type: 'update_layer_transform',
        layerId: primaryLayer.id,
        transform: {
          x: Math.round((primaryLayer.transform.x + localDelta.dx) * 10) / 10,
          y: Math.round((primaryLayer.transform.y + localDelta.dy) * 10) / 10,
        },
      },
      'ui'
    );
  };

  const handleNumericDimension = (axis: 'w' | 'h', targetVal: number) => {
    if (!primaryLayer || primaryLayer.locked || !primaryBox) return;
    const safeTarget = Math.max(4, targetVal);
    const curW = Math.max(4, primaryBox.width);
    const curH = Math.max(4, primaryBox.height);
    const factorX = axis === 'w' ? safeTarget / curW : aspectLocked ? safeTarget / curH : 1;
    const factorY = axis === 'h' ? safeTarget / curH : aspectLocked ? safeTarget / curW : 1;

    const signX = primaryLayer.transform.scaleX < 0 ? -1 : 1;
    const signY = primaryLayer.transform.scaleY < 0 ? -1 : 1;
    const nextScaleX =
      Math.round(
        signX * Math.max(0.05, Math.min(20, Math.abs(primaryLayer.transform.scaleX) * factorX)) * 10000
      ) / 10000;
    const nextScaleY =
      Math.round(
        signY * Math.max(0.05, Math.min(20, Math.abs(primaryLayer.transform.scaleY) * factorY)) * 10000
      ) / 10000;

    void dispatchCommand(
      {
        type: 'update_layer_transform',
        layerId: primaryLayer.id,
        transform: { scaleX: nextScaleX, scaleY: nextScaleY },
      },
      'ui'
    );
  };

  const handleNumericRotation = (nextDeg: number) => {
    if (!primaryLayer || primaryLayer.locked) return;
    void dispatchCommand(
      {
        type: 'update_layer_transform',
        layerId: primaryLayer.id,
        transform: { rotation: Math.round(nextDeg * 10) / 10 },
      },
      'ui'
    );
  };

  const handlePaintUpdate = (
    patch: {
      fill?: {
        mode?: LayerFillMode;
        color?: string;
        angle?: number;
        stops?: GradientStop[];
      };
      stroke?: {
        enabled?: boolean;
        color?: string;
        width?: number;
        linecap?: 'butt' | 'round' | 'square';
        linejoin?: 'miter' | 'round' | 'bevel';
      };
    },
    coalesceKey?: string
  ) => {
    if (!primaryLayer || primaryLayer.locked) return;
    void dispatchCommand(
      {
        type: 'update_layer_paint',
        layerId: primaryLayer.id,
        ...patch,
      },
      'ui',
      coalesceKey ? { coalesceKey } : undefined
    );
  };

  const handleGradientStopChange = (
    stopIndex: number,
    patch: Partial<GradientStop>,
    coalesce = true
  ) => {
    if (!paintStyle || !primaryLayer) return;
    const nextStops = paintStyle.fill.stops.map((s, idx) =>
      idx === stopIndex ? { ...s, ...patch } : s
    );
    handlePaintUpdate(
      { fill: { mode: paintStyle.fill.mode, stops: nextStops } },
      coalesce ? `grad-stop:${primaryLayer.id}:${stopIndex}` : undefined
    );
  };

  const handleAddGradientStop = () => {
    if (!paintStyle || paintStyle.fill.stops.length >= 6) return;
    const sorted = [...paintStyle.fill.stops].sort((a, b) => a.offset - b.offset);
    // Insert midway between last two stops
    const a = sorted[sorted.length - 2];
    const b = sorted[sorted.length - 1];
    const midOffset = Math.round(((a?.offset ?? 0) + (b?.offset ?? 100)) / 2);
    const nextStops = [...sorted, { offset: midOffset, color: '#60A5FA' }].sort(
      (s1, s2) => s1.offset - s2.offset
    );
    handlePaintUpdate({ fill: { mode: paintStyle.fill.mode, stops: nextStops } });
  };

  const handleRemoveGradientStop = (stopIndex: number) => {
    if (!paintStyle || paintStyle.fill.stops.length <= 2) return;
    const nextStops = paintStyle.fill.stops.filter((_, idx) => idx !== stopIndex);
    handlePaintUpdate({ fill: { mode: paintStyle.fill.mode, stops: nextStops } });
  };

  const gradientPreviewCss = useMemo(() => {
    if (!paintStyle) return 'none';
    const stopsCss = [...paintStyle.fill.stops]
      .sort((a, b) => a.offset - b.offset)
      .map((s) => `${s.color} ${s.offset}%`)
      .join(', ');
    if (paintStyle.fill.mode === 'radial') {
      return `radial-gradient(circle, ${stopsCss})`;
    }
    return `linear-gradient(${(paintStyle.fill.angle + 90) % 360}deg, ${stopsCss})`;
  }, [paintStyle]);

  const dockTabs: Array<{ id: RightDockTab; label: string; dot?: 'warn' | 'fail' }> = [
    { id: 'properties', label: 'Properties' },
    {
      id: 'audit',
      label: 'Audit',
      dot:
        auditReport.status === 'FAIL'
          ? 'fail'
          : auditReport.status === 'WARN'
            ? 'warn'
            : undefined,
    },
    { id: 'backdrops', label: 'Backdrops' },
    { id: 'kit', label: 'My Kit' },
  ];

  return (
    <aside
      ref={dockRef}
      className="w-[300px] shrink-0 bg-[#12151E] border-l border-[#242B3D] flex flex-col h-full overflow-hidden select-none"
    >
      {/* Top Switchable Tabs + Collapse Dock Button */}
      <div className="h-9 shrink-0 bg-[#0F121A] border-b border-[#242B3D] flex items-center px-1 gap-0.5">
        <div role="tablist" aria-label="Inspector Tabs" className="flex-1 min-w-0 grid grid-cols-4 gap-0.5">
          {dockTabs.map((tab) => {
            const active = rightDockTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setRightDockTab(tab.id)}
                className={`h-7 px-1 rounded text-[11px] font-medium inline-flex items-center justify-center gap-1 whitespace-nowrap transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#1A1F2E] text-white border border-[#2C354D]'
                    : 'text-[#8B97B4] hover:text-[#E6ECF8] hover:bg-[#151A26] border border-transparent'
                }`}
              >
                <span className="truncate">{tab.label}</span>
                {tab.dot && (
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                      tab.dot === 'fail' ? 'bg-[#EF4444]' : 'bg-[#F59E0B]'
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>

        <StudioTooltip
          content="Collapse Right Dock"
          shortcut={STUDIO_SHORTCUTS.toggleRightDock()}
          side="left"
        >
          <button
            type="button"
            aria-label="Collapse Right Dock"
            onClick={() => setShowRightDock(false)}
            className="w-6 h-7 rounded flex items-center justify-center text-[#6F7C9B] hover:text-white hover:bg-[#1A1F2E] transition-colors cursor-pointer shrink-0"
          >
            <PanelRightClose className="w-3.5 h-3.5" />
          </button>
        </StudioTooltip>
      </div>

      {/* Top Panel Content (Properties | Audit | Backdrops | My Kit) */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {rightDockTab === 'properties' && (
          <div className="flex-1 overflow-y-auto studio-scroll divide-y divide-[#242B3D]">
            {/* SELECTION SUMMARY */}
            {primaryLayer ? (
              <>
            <div className="p-3 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-xs font-semibold text-[#F1F5FF] truncate">
                  {isMulti ? `${selectedLayers.length} Layers Selected` : primaryLayer.name}
                </h3>
                <div className="text-[11px] font-mono tabular-nums text-[#6F7C9B] truncate mt-0.5">
                  {isMulti
                    ? 'Multi-selection'
                    : `#${primaryLayer.id} · ${primaryLayer.elementCount} path${
                        primaryLayer.elementCount === 1 ? '' : 's'
                      }`}
                </div>
              </div>
            </div>

            {/* ILLUSTRATOR ALIGN, DISTRIBUTE & LAYER ARRANGE CONTROLS */}
            {unlockedSelected.length > 0 && (
              <div className="px-3 py-2 flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11px] font-medium text-[#8B97B4] shrink-0">
                    {unlockedSelected.length > 1 ? 'Align' : 'Align Artboard'}
                  </span>
                  <div className="flex items-center gap-0.5">
                    {(
                      [
                        { id: 'left', label: 'Align Left', icon: <AlignStartVertical className="w-3.5 h-3.5" /> },
                        { id: 'centerX', label: 'Align Horizontal Center', icon: <AlignCenterVertical className="w-3.5 h-3.5" /> },
                        { id: 'right', label: 'Align Right', icon: <AlignEndVertical className="w-3.5 h-3.5" /> },
                        { id: 'top', label: 'Align Top', icon: <AlignStartHorizontal className="w-3.5 h-3.5" /> },
                        { id: 'centerY', label: 'Align Vertical Middle', icon: <AlignCenterHorizontal className="w-3.5 h-3.5" /> },
                        { id: 'bottom', label: 'Align Bottom', icon: <AlignEndHorizontal className="w-3.5 h-3.5" /> },
                      ] as const
                    ).map((btn) => (
                      <StudioTooltip key={btn.id} content={btn.label} side="top">
                        <button
                          type="button"
                          aria-label={btn.label}
                          onClick={() => handleAlign(btn.id)}
                          className="w-6 h-6 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] transition-colors cursor-pointer"
                        >
                          {btn.icon}
                        </button>
                      </StudioTooltip>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-1 pt-1 border-t border-[#1B2030]">
                  <div className="flex items-center gap-0.5">
                    <StudioTooltip
                      content={
                        canDistribute
                          ? 'Distribute Horizontally'
                          : 'Select 3+ layers to distribute horizontally'
                      }
                      side="top"
                    >
                      <button
                        type="button"
                        aria-label="Distribute Horizontally"
                        disabled={!canDistribute}
                        onClick={() => handleAlign('distributeH')}
                        className="w-6 h-6 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer"
                      >
                        <AlignHorizontalDistributeCenter className="w-3.5 h-3.5" />
                      </button>
                    </StudioTooltip>
                    <StudioTooltip
                      content={
                        canDistribute
                          ? 'Distribute Vertically'
                          : 'Select 3+ layers to distribute vertically'
                      }
                      side="top"
                    >
                      <button
                        type="button"
                        aria-label="Distribute Vertically"
                        disabled={!canDistribute}
                        onClick={() => handleAlign('distributeV')}
                        className="w-6 h-6 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer"
                      >
                        <AlignVerticalDistributeCenter className="w-3.5 h-3.5" />
                      </button>
                    </StudioTooltip>
                    <div className="w-px h-3.5 bg-[#242B3D] mx-1" />
                    <StudioTooltip
                      content="Duplicate selection"
                      shortcut={STUDIO_SHORTCUTS.duplicate()}
                      side="top"
                    >
                      <button
                        type="button"
                        aria-label="Duplicate selection"
                        onClick={() => void handleDuplicate()}
                        className="w-6 h-6 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] transition-colors cursor-pointer"
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                    </StudioTooltip>
                  </div>

                  {!isMulti && primaryLayer && !primaryLayer.locked && (
                    <div className="flex items-center gap-0.5">
                      {(
                        [
                          {
                            id: 'front',
                            label: 'Bring to Front',
                            shortcut: STUDIO_SHORTCUTS.bringToFront(),
                            icon: <ChevronsUp className="w-3.5 h-3.5" />,
                          },
                          {
                            id: 'forward',
                            label: 'Bring Forward',
                            shortcut: STUDIO_SHORTCUTS.bringForward(),
                            icon: <ChevronUp className="w-3.5 h-3.5" />,
                          },
                          {
                            id: 'backward',
                            label: 'Send Backward',
                            shortcut: STUDIO_SHORTCUTS.sendBackward(),
                            icon: <ChevronDown className="w-3.5 h-3.5" />,
                          },
                          {
                            id: 'back',
                            label: 'Send to Back',
                            shortcut: STUDIO_SHORTCUTS.sendToBack(),
                            icon: <ChevronsDown className="w-3.5 h-3.5" />,
                          },
                        ] as const
                      ).map((act) => (
                        <StudioTooltip key={act.id} content={act.label} shortcut={act.shortcut} side="top">
                          <button
                            type="button"
                            aria-label={act.label}
                            onClick={() => handleArrange(act.id)}
                            className="w-6 h-6 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] transition-colors cursor-pointer"
                          >
                            {act.icon}
                          </button>
                        </StudioTooltip>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* NUMERIC TRANSFORM (X, Y, W, H + ASPECT LOCK + ROTATION) */}
            {!isMulti && primaryLayer && !primaryLayer.locked && primaryBox && (
              <div className="p-3 flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-[#C5CFE4]">Transform</span>
                  <StudioTooltip
                    content={aspectLocked ? 'Unlock aspect ratio' : 'Lock aspect ratio'}
                    side="left"
                  >
                    <button
                      type="button"
                      aria-label={aspectLocked ? 'Unlock aspect ratio' : 'Lock aspect ratio'}
                      onClick={() => setAspectLocked((v) => !v)}
                      className={`h-5 px-1.5 rounded text-[10px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                        aspectLocked
                          ? 'bg-[#1A2236] text-[#93C5FD] border border-[#4F7CFF]/50'
                          : 'text-[#6F7C9B] hover:text-white hover:bg-[#1A1F2E]'
                      }`}
                    >
                      {aspectLocked ? (
                        <Link2 className="w-3 h-3" />
                      ) : (
                        <Unlink2 className="w-3 h-3" />
                      )}
                      <span>Ratio</span>
                    </button>
                  </StudioTooltip>
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  <NumericField
                    label="X"
                    value={primaryBox.x}
                    onCommit={(v) => handleNumericPosition('x', v)}
                  />
                  <NumericField
                    label="Y"
                    value={primaryBox.y}
                    onCommit={(v) => handleNumericPosition('y', v)}
                  />
                  <NumericField
                    label="W"
                    value={primaryBox.width}
                    min={4}
                    onCommit={(v) => handleNumericDimension('w', v)}
                  />
                  <NumericField
                    label="H"
                    value={primaryBox.height}
                    min={4}
                    onCommit={(v) => handleNumericDimension('h', v)}
                  />
                </div>

                <div className="grid grid-cols-2 gap-1.5 items-center">
                  <NumericField
                    label="R"
                    value={primaryLayer.transform.rotation}
                    suffix="°"
                    min={-3600}
                    max={3600}
                    onCommit={handleNumericRotation}
                  />
                  <button
                    type="button"
                    onClick={() => handleNumericRotation(0)}
                    disabled={Math.abs(primaryLayer.transform.rotation) < 0.05}
                    className="h-7 rounded border border-[#242B3D] bg-[#0E1119] text-[10px] text-[#8B97B4] hover:text-white disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                  >
                    Reset 0°
                  </button>
                </div>
              </div>
            )}

            {/* UNIVERSAL FILL (NONE / SOLID / LINEAR / RADIAL) & STROKE EDITOR */}
            {!isMulti && primaryLayer && !primaryLayer.locked && paintStyle && (
              <div className="p-3 flex flex-col gap-3">
                {/* FILL */}
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[#C5CFE4]">Fill</span>
                    <div className="grid grid-cols-4 gap-0.5 bg-[#0B0E16] p-0.5 rounded border border-[#242B3D]">
                      {(
                        [
                          { id: 'none', label: 'None' },
                          { id: 'solid', label: 'Solid' },
                          { id: 'linear', label: 'Linear' },
                          { id: 'radial', label: 'Radial' },
                        ] as const
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() =>
                            handlePaintUpdate({
                              fill: {
                                mode: m.id,
                                color: paintStyle.fill.color,
                                angle: paintStyle.fill.angle,
                                stops: paintStyle.fill.stops,
                              },
                            })
                          }
                          className={`px-1.5 h-5 rounded text-[10px] font-medium cursor-pointer transition-colors ${
                            paintStyle.fill.mode === m.id
                              ? 'bg-[#4F7CFF] text-white'
                              : 'text-[#7D89A6] hover:text-white'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {paintStyle.fill.mode === 'solid' && (
                    <ColorSwatchPicker
                      color={paintStyle.fill.color}
                      onChange={(_, toHex) =>
                        handlePaintUpdate(
                          { fill: { mode: 'solid', color: toHex } },
                          `fill-solid:${primaryLayer.id}`
                        )
                      }
                    />
                  )}

                  {(paintStyle.fill.mode === 'linear' || paintStyle.fill.mode === 'radial') && (
                    <div className="flex flex-col gap-2">
                      {/* Visual Gradient Preview Bar */}
                      <div
                        className="w-full h-5 rounded border border-white/15 shadow-inner"
                        style={{ background: gradientPreviewCss }}
                      />

                      {paintStyle.fill.mode === 'linear' && (
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="text-[#7D89A6]">Angle</span>
                            <span className="font-mono tabular-nums text-[#E6ECF8]">
                              {Math.round(paintStyle.fill.angle)}°
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={360}
                            step={1}
                            value={Math.round(paintStyle.fill.angle)}
                            onChange={(e) =>
                              handlePaintUpdate(
                                { fill: { mode: 'linear', angle: Number(e.target.value) } },
                                `grad-angle:${primaryLayer.id}`
                              )
                            }
                            aria-label="Gradient Angle"
                            className="studio-range w-full"
                          />
                        </div>
                      )}

                      {/* Editable EPS-10 Solid Gradient Stops */}
                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] text-[#7D89A6]">Stops (100% Solid)</span>
                          <button
                            type="button"
                            disabled={paintStyle.fill.stops.length >= 6}
                            onClick={handleAddGradientStop}
                            className="h-5 px-1.5 rounded bg-[#1A1F2E] hover:bg-[#242B3D] text-[10px] text-[#C5CFE4] inline-flex items-center gap-0.5 disabled:opacity-35 cursor-pointer"
                          >
                            <Plus className="w-3 h-3" />
                            <span>Add</span>
                          </button>
                        </div>

                        <div className="flex flex-col gap-1">
                          {paintStyle.fill.stops.map((stop, idx) => (
                            <div
                              key={`${primaryLayer.id}-gstop-${idx}`}
                              className="flex items-center gap-1.5"
                            >
                              <div className="flex-1 min-w-0">
                                <ColorSwatchPicker
                                  color={stop.color}
                                  onChange={(_, toHex) =>
                                    handleGradientStopChange(idx, { color: toHex }, true)
                                  }
                                />
                              </div>
                              <div className="w-14 shrink-0">
                                <NumericField
                                  label="%"
                                  value={stop.offset}
                                  min={0}
                                  max={100}
                                  onCommit={(v) =>
                                    handleGradientStopChange(idx, { offset: Math.round(v) }, false)
                                  }
                                />
                              </div>
                              <button
                                type="button"
                                aria-label="Remove gradient stop"
                                disabled={paintStyle.fill.stops.length <= 2}
                                onClick={() => handleRemoveGradientStop(idx)}
                                className="w-6 h-7 rounded flex items-center justify-center text-[#6F7C9B] hover:text-white hover:bg-[#1A1F2E] disabled:opacity-25 disabled:cursor-not-allowed cursor-pointer shrink-0"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* STROKE */}
                <div className="pt-2.5 border-t border-[#1C2233] flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[#C5CFE4]">Stroke</span>
                    <Switch
                      checked={paintStyle.stroke.enabled}
                      onChange={(enabled) =>
                        handlePaintUpdate({
                          stroke: {
                            enabled,
                            color: paintStyle.stroke.color,
                            width: paintStyle.stroke.width,
                            linecap: paintStyle.stroke.linecap,
                            linejoin: paintStyle.stroke.linejoin,
                          },
                        })
                      }
                    />
                  </div>

                  {paintStyle.stroke.enabled && (
                    <>
                      <div className="flex items-center gap-1.5">
                        <div className="flex-1 min-w-0">
                          <ColorSwatchPicker
                            color={paintStyle.stroke.color}
                            onChange={(_, toHex) =>
                              handlePaintUpdate(
                                { stroke: { enabled: true, color: toHex } },
                                `stroke-col:${primaryLayer.id}`
                              )
                            }
                          />
                        </div>
                        <div className="w-20 shrink-0">
                          <NumericField
                            label="W"
                            value={paintStyle.stroke.width}
                            suffix="px"
                            min={0.5}
                            max={200}
                            onCommit={(w) =>
                              handlePaintUpdate({ stroke: { enabled: true, width: w } })
                            }
                          />
                        </div>
                      </div>

                      <input
                        type="range"
                        min={1}
                        max={80}
                        step={1}
                        value={Math.min(80, Math.round(paintStyle.stroke.width))}
                        onChange={(e) =>
                          handlePaintUpdate(
                            { stroke: { enabled: true, width: Number(e.target.value) } },
                            `stroke-w:${primaryLayer.id}`
                          )
                        }
                        aria-label="Stroke Width"
                        className="studio-range w-full"
                      />

                      <div className="grid grid-cols-2 gap-1.5">
                        <div className="flex flex-col gap-1">
                          <span className="text-[10px] text-[#6F7C9B]">Cap</span>
                          <div className="grid grid-cols-2 gap-0.5 bg-[#0B0E16] p-0.5 rounded border border-[#242B3D]">
                            {(['butt', 'round'] as const).map((cap) => (
                              <button
                                key={cap}
                                type="button"
                                onClick={() =>
                                  handlePaintUpdate({ stroke: { enabled: true, linecap: cap } })
                                }
                                className={`h-5 rounded text-[10px] capitalize cursor-pointer ${
                                  paintStyle.stroke.linecap === cap
                                    ? 'bg-[#4F7CFF] text-white'
                                    : 'text-[#7D89A6] hover:text-white'
                                }`}
                              >
                                {cap}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="flex flex-col gap-1">
                          <span className="text-[10px] text-[#6F7C9B]">Join</span>
                          <div className="grid grid-cols-2 gap-0.5 bg-[#0B0E16] p-0.5 rounded border border-[#242B3D]">
                            {(['miter', 'round'] as const).map((join) => (
                              <button
                                key={join}
                                type="button"
                                onClick={() =>
                                  handlePaintUpdate({ stroke: { enabled: true, linejoin: join } })
                                }
                                className={`h-5 rounded text-[10px] capitalize cursor-pointer ${
                                  paintStyle.stroke.linejoin === join
                                    ? 'bg-[#4F7CFF] text-white'
                                    : 'text-[#7D89A6] hover:text-white'
                                }`}
                              >
                                {join}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}

            {/* LIVE PARAMETRIC SHAPE PROPERTIES (Rectangle Corner Radius, Polygon Sides, Star Points/Ratio, Line Stroke) */}
            {showShapeControls && shapeMeta && (
              <div className="p-3 flex flex-col gap-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-[#C5CFE4] inline-flex items-center gap-1.5">
                    <SlidersHorizontal className="w-3.5 h-3.5 text-[#4F7CFF]" />
                    Shape Properties
                  </span>
                  <span className="text-[10px] font-mono uppercase text-[#6F7C9B]">
                    {shapeMeta.kind}
                  </span>
                </div>

                {shapeMeta.kind === 'rect' && (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[#7D89A6]">Corner Radius</span>
                      <span className="font-mono tabular-nums text-[#E6ECF8]">
                        {shapeMeta.rx ?? 0}px
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(1, shapeMeta.maxRx ?? 200)}
                      step={1}
                      value={shapeMeta.rx ?? 0}
                      onChange={(e) => handleShapeParam({ rx: Number(e.target.value) })}
                      aria-label="Corner Radius"
                      className="studio-range w-full"
                    />
                    <div className="grid grid-cols-3 gap-1 pt-0.5">
                      {[
                        { label: 'Sharp', val: 0 },
                        { label: 'Rounded', val: Math.round((shapeMeta.maxRx ?? 120) * 0.28) },
                        { label: 'Pill', val: shapeMeta.maxRx ?? 200 },
                      ].map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() => handleShapeParam({ rx: preset.val }, false)}
                          className={`h-6 rounded border text-[10px] font-medium transition-colors cursor-pointer ${
                            (shapeMeta.rx ?? 0) === preset.val
                              ? 'bg-[#1A2236] border-[#4F7CFF] text-white'
                              : 'bg-[#0E1119] border-[#242B3D] text-[#8B97B4] hover:text-white'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {shapeMeta.kind === 'polygon' && (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[#7D89A6]">Sides</span>
                      <span className="font-mono tabular-nums text-[#E6ECF8]">
                        {shapeMeta.sides ?? 6}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={3}
                      max={12}
                      step={1}
                      value={shapeMeta.sides ?? 6}
                      onChange={(e) => handleShapeParam({ sides: Number(e.target.value) })}
                      aria-label="Polygon Sides"
                      className="studio-range w-full"
                    />
                  </div>
                )}

                {shapeMeta.kind === 'star' && (
                  <>
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#7D89A6]">Points</span>
                        <span className="font-mono tabular-nums text-[#E6ECF8]">
                          {shapeMeta.points ?? 5}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={3}
                        max={16}
                        step={1}
                        value={shapeMeta.points ?? 5}
                        onChange={(e) => handleShapeParam({ points: Number(e.target.value) })}
                        aria-label="Star Points"
                        className="studio-range w-full"
                      />
                    </div>

                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#7D89A6]">Inner Radius</span>
                        <span className="font-mono tabular-nums text-[#E6ECF8]">
                          {Math.round((shapeMeta.innerRatio ?? 0.45) * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.15}
                        max={0.85}
                        step={0.01}
                        value={shapeMeta.innerRatio ?? 0.45}
                        onChange={(e) => handleShapeParam({ innerRatio: Number(e.target.value) })}
                        aria-label="Star Inner Radius"
                        className="studio-range w-full"
                      />
                    </div>
                  </>
                )}

                {shapeMeta.kind === 'line' && (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[#7D89A6]">Stroke Width</span>
                      <span className="font-mono tabular-nums text-[#E6ECF8]">
                        {shapeMeta.strokeWidth ?? 12}px
                      </span>
                    </div>
                    <input
                      type="range"
                      min={1}
                      max={120}
                      step={1}
                      value={shapeMeta.strokeWidth ?? 12}
                      onChange={(e) => handleShapeParam({ strokeWidth: Number(e.target.value) })}
                      aria-label="Line Stroke Width"
                      className="studio-range w-full"
                    />
                  </div>
                )}
              </div>
            )}

            {/* EXTRACTED LAYER COLOR SWATCHES (Stable slot keys so popover stays open during live recoloring) */}
            <div className="p-3 flex flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[#C5CFE4]">Colors</span>
                <span className="text-[11px] font-mono tabular-nums text-[#6F7C9B]">
                  {combinedColors.length}
                </span>
              </div>

              {combinedColors.length === 0 ? (
                <div className="text-[11px] text-[#6F7C9B]">No editable swatches</div>
              ) : (
                <div className="grid grid-cols-2 gap-1.5">
                  {combinedColors.map((hex, idx) => (
                    <ColorSwatchPicker
                      key={`${primaryLayer.id}-slot-${idx}`}
                      color={hex}
                      onChange={handleRecolor}
                    />
                  ))}
                </div>
              )}
            </div>

            {/* STRICT MODE ISOLATION: Motion Preset Panel shown ONLY in Motion Studio */}
            {mode === 'motion' && !isMulti && (
              <div className="p-3 flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-[#C5CFE4]">Motion Preset</span>
                  <Switch
                    checked={primaryLayer.motion.enabled}
                    onChange={(checked) =>
                      handleMotionPatch({
                        enabled: checked,
                        preset:
                          checked && primaryLayer.motion.preset === 'none'
                            ? 'float'
                            : primaryLayer.motion.preset,
                      })
                    }
                  />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-[#7D89A6]">Preset</span>
                    <CustomSelect
                      ariaLabel="Motion Preset"
                      value={primaryLayer.motion.preset}
                      options={MOTION_OPTIONS}
                      onChange={(preset) =>
                        handleMotionPatch({ preset, enabled: preset !== 'none' })
                      }
                    />
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-[#7D89A6]">Easing</span>
                    <CustomSelect
                      ariaLabel="Motion Easing"
                      value={primaryLayer.motion.easing}
                      options={EASING_OPTIONS}
                      align="right"
                      onChange={(easing) => handleMotionPatch({ easing })}
                    />
                  </div>
                </div>

                {primaryLayer.motion.preset !== 'none' && (
                  <>
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#7D89A6]">Intensity</span>
                        <span className="font-mono tabular-nums text-[#E6ECF8]">
                          {primaryLayer.motion.intensity.toFixed(2)}×
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.1}
                        max={2.5}
                        step={0.05}
                        value={primaryLayer.motion.intensity}
                        onChange={(e) => handleMotionPatch({ intensity: Number(e.target.value) }, true)}
                        className="studio-range w-full"
                      />
                    </div>

                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#7D89A6]">Cycles</span>
                        <span className="font-mono tabular-nums text-[#E6ECF8]">
                          {Math.round(primaryLayer.motion.speed)}× / loop
                        </span>
                      </div>
                      <input
                        type="range"
                        min={1}
                        max={4}
                        step={1}
                        value={Math.round(primaryLayer.motion.speed)}
                        onChange={(e) => handleMotionPatch({ speed: Number(e.target.value) }, true)}
                        className="studio-range w-full"
                      />
                    </div>

                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#7D89A6]">Phase</span>
                        <span className="font-mono tabular-nums text-[#E6ECF8]">
                          {Math.round(primaryLayer.motion.phaseOffset * 360)}°
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={primaryLayer.motion.phaseOffset}
                        onChange={(e) => handleMotionPatch({ phaseOffset: Number(e.target.value) }, true)}
                        className="studio-range w-full"
                      />
                    </div>
                  </>
                )}
              </div>
            )}
          </>
            ) : (
              <div className="p-5 text-center text-xs text-[#6F7C9B]">
                Select a layer on the canvas or in Layers below to edit properties
              </div>
            )}
          </div>
        )}

        {/* STOCK READINESS AUDIT TAB */}
        {rightDockTab === 'audit' && (
          <div className="flex-1 overflow-y-auto studio-scroll p-3 flex flex-col gap-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[#C5CFE4] inline-flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-[#4F7CFF]" />
                Stock Audit
              </span>
              <StudioTooltip content="Re-run EPS-10 commercial audit" side="left">
                <button
                  type="button"
                  onClick={() => void dispatchCommand({ type: 'run_stock_audit' }, 'ui')}
                  className="text-[11px] text-[#7D89A6] hover:text-white cursor-pointer"
                >
                  Scan
                </button>
              </StudioTooltip>
            </div>

            <div
              className={`rounded-md border px-2.5 py-2 flex items-center gap-2 text-xs font-medium ${
                auditReport.status === 'PASS'
                  ? 'bg-[#0F241D] border-[#1D5440] text-[#6EE7B7]'
                  : auditReport.status === 'WARN'
                    ? 'bg-[#251E11] border-[#59441C] text-[#FCD34D]'
                    : 'bg-[#2A151B] border-[#5C2332] text-[#FCA5A5]'
              }`}
            >
              {auditReport.status === 'PASS' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 text-[#10B981]" />
              ) : auditReport.status === 'WARN' ? (
                <AlertTriangle className="w-4 h-4 shrink-0 text-[#F59E0B]" />
              ) : (
                <XCircle className="w-4 h-4 shrink-0 text-[#EF4444]" />
              )}
              <span className="truncate">
                {auditReport.status === 'PASS'
                  ? 'PASS · EPS-10 Ready'
                  : auditReport.status === 'WARN'
                    ? `WARN · ${auditReport.hazardCount.warn} warning(s)`
                    : `FAIL · ${auditReport.hazardCount.fail} blocker(s)`}
              </span>
            </div>

            {auditReport.issues.length > 0 && (
              <div className="flex flex-col gap-1 max-h-56 overflow-y-auto studio-scroll">
                {auditReport.issues.slice(0, 15).map((issue) => (
                  <StudioTooltip key={issue.id} content={issue.message} side="left">
                    <div className="rounded bg-[#151924] border border-[#242B3D] px-2 py-1.5 text-[11px] flex items-center justify-between gap-2">
                      <span className="text-[#C5CFE4] truncate">
                        {issue.layerId ? `${issue.layerId}: ` : ''}
                        {issue.code.replace(/_/g, ' ').toLowerCase()}
                      </span>
                      <span
                        className={`font-mono text-[10px] shrink-0 ${
                          issue.severity === 'FAIL'
                            ? 'text-[#FCA5A5]'
                            : issue.severity === 'WARN'
                              ? 'text-[#FCD34D]'
                              : 'text-[#93C5FD]'
                        }`}
                      >
                        &lt;{issue.elementTag}&gt;
                      </span>
                    </div>
                  </StudioTooltip>
                ))}
                {auditReport.issues.length > 15 && (
                  <div className="text-[10px] font-mono text-[#7D89A6] text-center py-0.5">
                    +{auditReport.issues.length - 15} more
                  </div>
                )}
              </div>
            )}

            {flattenNotice && (
              <div className="text-[11px] text-[#93C5FD] bg-[#162038] border border-[#24355C] rounded px-2 py-1">
                {flattenNotice}
              </div>
            )}

            <div className="flex flex-col gap-1.5 pt-1">
              <StudioTooltip
                content={
                  auditReport.canAutoFlatten
                    ? 'Blend semi-transparent fills & remove filters for EPS-10'
                    : 'No opacity or filters to flatten'
                }
                side="left"
              >
                <span className="w-full inline-flex">
                  <Button
                    variant={auditReport.canAutoFlatten ? 'primary' : 'secondary'}
                    size="sm"
                    disabled={!auditReport.canAutoFlatten}
                    className="w-full"
                    onClick={() => void handleFlatten()}
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Flatten for Illustrator
                  </Button>
                </span>
              </StudioTooltip>

              <Button
                variant="secondary"
                size="sm"
                className="w-full"
                onClick={() => void handleExportCleanSvg()}
              >
                <Download className="w-3.5 h-3.5 text-[#4F7CFF]" />
                Export Clean SVG
              </Button>
            </div>
          </div>
        )}

        {/* PROCEDURAL BACKDROPS TAB */}
        {rightDockTab === 'backdrops' && <BackdropsTab />}

        {/* MY KIT PRIVATE ASSET LIBRARY TAB */}
        {rightDockTab === 'kit' && <MyKitTab />}
      </div>

      {/* Draggable Vertical Splitter Handle (between Top Inspector & Bottom Layers) */}
      {!layersCollapsed && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize Layers Panel"
          onPointerDown={handleSplitterPointerDown}
          className="h-1.5 shrink-0 bg-[#0F121A] border-t border-[#242B3D] hover:bg-[#1A2236] cursor-row-resize flex items-center justify-center group transition-colors"
        >
          <span className="w-8 h-0.5 rounded-full bg-[#2E3852] group-hover:bg-[#4F7CFF] transition-colors" />
        </div>
      )}

      {/* Bottom Docked Layers Header */}
      <div
        className={`h-8 shrink-0 bg-[#0F121A] border-b border-[#242B3D] px-2 flex items-center justify-between ${
          layersCollapsed ? 'border-t' : ''
        }`}
      >
        <button
          type="button"
          onClick={() => setLayersCollapsed((c) => !c)}
          aria-expanded={!layersCollapsed}
          className="flex items-center gap-1.5 text-xs font-medium text-[#D5DDF0] hover:text-white cursor-pointer transition-colors"
        >
          {layersCollapsed ? (
            <ChevronRight className="w-3.5 h-3.5 text-[#6F7C9B]" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5 text-[#6F7C9B]" />
          )}
          <Layers className="w-3.5 h-3.5 text-[#4F7CFF]" />
          <span>Layers</span>
          <span className="text-[10px] font-mono tabular-nums text-[#6F7C9B] ml-0.5">
            {layers.length}
          </span>
        </button>

        <StudioTooltip content="Reset to Starter Scene" side="left">
          <button
            type="button"
            aria-label="Reset Starter Scene"
            onClick={() => void resetToDefaultComposition()}
            className="w-6 h-6 rounded flex items-center justify-center text-[#6F7C9B] hover:text-white hover:bg-[#1A1F2E] transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
          </button>
        </StudioTooltip>
      </div>

      {/* Bottom Docked Layers Tree (Resizable & Collapsible) */}
      {!layersCollapsed && (
        <div
          style={{ height: layersHeight }}
          className="shrink-0 min-h-0 flex flex-col overflow-hidden bg-[#12151E]"
        >
          <LayersTab hideHeader />
        </div>
      )}
    </aside>
  );
};

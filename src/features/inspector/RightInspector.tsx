import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignStartHorizontal,
  AlignStartVertical,
  CheckCircle2,
  Group,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Ungroup,
  XCircle,
} from 'lucide-react';
import { ColorSwatchPicker } from '../../components/ui/ColorSwatchPicker';
import { Button, CustomSelect, StudioTooltip, Switch } from '../../components/ui/Primitives';
import { MOTION_PRESET_LABELS } from '../../core/motion/motionEngine';
import { EasingType, MotionPreset } from '../../core/types';
import { measureLiveLayerBox, useStudioStore } from '../../store/useStudioStore';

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
  const artboard = useStudioStore((s) => s.document.artboard);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const mode = useStudioStore((s) => s.mode);
  const auditReport = useStudioStore((s) => s.auditReport);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const runAtomicAction = useStudioStore((s) => s.runAtomicAction);

  const [flattenNotice, setFlattenNotice] = useState<string | null>(null);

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

  const handleAlign = (
    axis: 'left' | 'center-h' | 'right' | 'top' | 'middle-v' | 'bottom'
  ) => {
    if (unlockedSelected.length === 0) return;

    const measured = unlockedSelected
      .map((l) => ({ layer: l, box: measureLiveLayerBox(l.id) }))
      .filter((item): item is { layer: (typeof unlockedSelected)[number]; box: NonNullable<ReturnType<typeof measureLiveLayerBox>> } =>
        Boolean(item.box)
      );
    if (measured.length === 0) return;

    // Single layer aligns to artboard; multi-selection aligns to combined selection bounds
    let refMinX = 0;
    let refMaxX = artboard.width;
    let refMinY = 0;
    let refMaxY = artboard.height;

    if (measured.length > 1) {
      refMinX = Math.min(...measured.map((m) => m.box.x));
      refMaxX = Math.max(...measured.map((m) => m.box.x + m.box.width));
      refMinY = Math.min(...measured.map((m) => m.box.y));
      refMaxY = Math.max(...measured.map((m) => m.box.y + m.box.height));
    }

    const refCx = (refMinX + refMaxX) / 2;
    const refCy = (refMinY + refMaxY) / 2;

    const updates: Array<{ layerId: string; transform: { x?: number; y?: number } }> = [];
    for (const { layer, box } of measured) {
      let dx = 0;
      let dy = 0;
      if (axis === 'left') dx = refMinX - box.x;
      else if (axis === 'center-h') dx = refCx - (box.x + box.width / 2);
      else if (axis === 'right') dx = refMaxX - (box.x + box.width);
      else if (axis === 'top') dy = refMinY - box.y;
      else if (axis === 'middle-v') dy = refCy - (box.y + box.height / 2);
      else if (axis === 'bottom') dy = refMaxY - (box.y + box.height);

      if (Math.abs(dx) > 0.1 || Math.abs(dy) > 0.1) {
        updates.push({
          layerId: layer.id,
          transform: {
            x: Math.round((layer.transform.x + dx) * 10) / 10,
            y: Math.round((layer.transform.y + dy) * 10) / 10,
          },
        });
      }
    }

    if (updates.length === 0) return;
    if (updates.length === 1) {
      void dispatchCommand(
        {
          type: 'update_layer_transform',
          layerId: updates[0].layerId,
          transform: updates[0].transform,
        },
        'ui'
      );
    } else {
      void dispatchCommand({ type: 'batch_update_transforms', updates }, 'ui');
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
    const res = await dispatchCommand(
      { type: 'flatten_for_illustrator', removeFilters: true },
      'ui'
    );
    if (res.ok && res.data && typeof res.data === 'object') {
      const d = res.data as { flattenedCount?: number; removedFiltersCount?: number };
      setFlattenNotice(
        `Flattened ${d.flattenedCount ?? 0} node(s) · Removed ${d.removedFiltersCount ?? 0} filter(s)`
      );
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

  return (
    <aside className="w-72 shrink-0 bg-[#12151E] border-l border-[#242B3D] flex flex-col h-full overflow-hidden select-none">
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

              {isMulti ? (
                <StudioTooltip content="Group selected layers" shortcut="⌘G" side="left">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() =>
                      void dispatchCommand(
                        { type: 'group_layers', layerIds: selectedLayerIds },
                        'ui'
                      )
                    }
                  >
                    <Group className="w-3.5 h-3.5" />
                    Group
                  </Button>
                </StudioTooltip>
              ) : primaryLayer.isGroup && primaryLayer.childIds.length > 0 ? (
                <StudioTooltip content="Ungroup layer" shortcut="⌘⇧G" side="left">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() =>
                      void dispatchCommand(
                        { type: 'ungroup_layer', groupId: primaryLayer.id },
                        'ui'
                      )
                    }
                  >
                    <Ungroup className="w-3.5 h-3.5" />
                    Ungroup
                  </Button>
                </StudioTooltip>
              ) : null}
            </div>

            {/* COMPACT ILLUSTRATOR ALIGN ROW (Align to Artboard or Multi-Selection) */}
            {unlockedSelected.length > 0 && (
              <div className="px-3 py-2 flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[#8B97B4] shrink-0">
                  {unlockedSelected.length > 1 ? 'Align' : 'Align Artboard'}
                </span>
                <div className="flex items-center gap-0.5">
                  {(
                    [
                      { id: 'left', label: 'Align Left', icon: <AlignStartVertical className="w-3.5 h-3.5" /> },
                      { id: 'center-h', label: 'Align Horizontal Center', icon: <AlignCenterVertical className="w-3.5 h-3.5" /> },
                      { id: 'right', label: 'Align Right', icon: <AlignEndVertical className="w-3.5 h-3.5" /> },
                      { id: 'top', label: 'Align Top', icon: <AlignStartHorizontal className="w-3.5 h-3.5" /> },
                      { id: 'middle-v', label: 'Align Vertical Middle', icon: <AlignCenterHorizontal className="w-3.5 h-3.5" /> },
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
          <div className="p-4 text-center text-xs text-[#6F7C9B]">No layer selected</div>
        )}

        {/* COMPACT STOCK READINESS AUDIT */}
        <div className="p-3 flex flex-col gap-2.5">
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
                  ? `WARN · ${auditReport.hazardCount.warn} opacity warning(s)`
                  : `FAIL · ${auditReport.hazardCount.fail} blocker(s)`}
            </span>
          </div>

          {auditReport.issues.length > 0 && (
            <div className="flex flex-col gap-1 max-h-40 overflow-y-auto studio-scroll">
              {auditReport.issues.slice(0, 10).map((issue) => (
                <StudioTooltip key={issue.id} content={issue.message} side="left">
                  <div className="rounded bg-[#151924] border border-[#242B3D] px-2 py-1.5 text-[11px] flex items-center justify-between gap-2">
                    <span className="text-[#C5CFE4] truncate">
                      {issue.layerId ? `${issue.layerId}: ` : ''}
                      {issue.code.replace(/_/g, ' ').toLowerCase()}
                    </span>
                    <span
                      className={`font-mono text-[10px] shrink-0 ${
                        issue.severity === 'FAIL' ? 'text-[#FCA5A5]' : 'text-[#FCD34D]'
                      }`}
                    >
                      &lt;{issue.elementTag}&gt;
                    </span>
                  </div>
                </StudioTooltip>
              ))}
            </div>
          )}

          {flattenNotice && (
            <div className="text-[11px] text-[#93C5FD] bg-[#162038] border border-[#24355C] rounded px-2 py-1">
              {flattenNotice}
            </div>
          )}

          <Button
            variant={auditReport.canAutoFlatten ? 'primary' : 'secondary'}
            size="sm"
            className="w-full"
            onClick={() => void handleFlatten()}
          >
            <Sparkles className="w-3.5 h-3.5" />
            Flatten for Illustrator
          </Button>
        </div>
      </div>
    </aside>
  );
};

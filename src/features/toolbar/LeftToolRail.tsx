import React, { useMemo } from 'react';
import {
  ArrowLeftRight,
  Circle,
  Hand,
  Hexagon,
  Minus,
  MousePointer,
  MousePointer2,
  Pencil,
  PenTool,
  Pipette,
  Square,
  Star,
} from 'lucide-react';
import { StudioTooltip } from '../../components/ui/Primitives';
import { extractLayerPaintStyle } from '../../core/document/svgEngine';
import { StudioTool } from '../../core/types';
import { STUDIO_SHORTCUTS } from '../../core/utils/shortcuts';
import { useStudioStore } from '../../store/useStudioStore';

const RAIL_TOOLS: Array<{
  id: StudioTool;
  label: string;
  shortcut?: string;
  icon: React.ReactNode;
  dividerBefore?: boolean;
}> = [
  {
    id: 'select',
    label: 'Selection Tool',
    shortcut: 'V',
    icon: <MousePointer2 className="w-[15px] h-[15px]" />,
  },
  {
    id: 'direct-select',
    label: 'Direct Selection Tool',
    shortcut: 'A',
    icon: <MousePointer className="w-[15px] h-[15px]" />,
  },
  {
    id: 'pen',
    label: 'Pen Tool',
    shortcut: 'P',
    icon: <PenTool className="w-[15px] h-[15px]" />,
    dividerBefore: true,
  },
  {
    id: 'pencil',
    label: 'Pencil Tool (Freehand)',
    shortcut: 'N',
    icon: <Pencil className="w-[15px] h-[15px]" />,
  },
  {
    id: 'rect',
    label: 'Rectangle Tool',
    shortcut: 'M',
    icon: <Square className="w-[15px] h-[15px]" />,
  },
  {
    id: 'ellipse',
    label: 'Ellipse Tool',
    shortcut: 'L',
    icon: <Circle className="w-[15px] h-[15px]" />,
  },
  {
    id: 'polygon',
    label: 'Polygon Tool',
    icon: <Hexagon className="w-[15px] h-[15px]" />,
  },
  {
    id: 'star',
    label: 'Star Tool',
    icon: <Star className="w-[15px] h-[15px]" />,
  },
  {
    id: 'line',
    label: 'Line Segment Tool',
    shortcut: '\\',
    icon: <Minus className="w-[15px] h-[15px] -rotate-45" />,
  },
  {
    id: 'eyedropper',
    label: 'Eyedropper Tool',
    shortcut: 'I',
    icon: <Pipette className="w-[15px] h-[15px]" />,
    dividerBefore: true,
  },
  {
    id: 'pan',
    label: 'Hand / Pan Tool',
    shortcut: 'H',
    icon: <Hand className="w-[15px] h-[15px]" />,
  },
];

export const LeftToolRail: React.FC = () => {
  const activeTool = useStudioStore((s) => s.activeTool);
  const setActiveTool = useStudioStore((s) => s.setActiveTool);
  const layers = useStudioStore((s) => s.layers);
  const selectedLayerId = useStudioStore((s) => s.selectedLayerId);
  const svgString = useStudioStore((s) => s.document.svgString);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const setRightDockTab = useStudioStore((s) => s.setRightDockTab);
  const setShowRightDock = useStudioStore((s) => s.setShowRightDock);

  const selectedLayer = useMemo(
    () => (selectedLayerId ? layers.find((l) => l.id === selectedLayerId) ?? null : null),
    [layers, selectedLayerId]
  );

  const paintStyle = useMemo(() => {
    if (!selectedLayer) return null;
    const style = extractLayerPaintStyle(svgString, selectedLayer.id);
    return style.hasEditableShapes ? style : null;
  }, [svgString, selectedLayer]);

  const fillBg = useMemo(() => {
    if (!paintStyle || paintStyle.fill.mode === 'none') return null;
    if (paintStyle.fill.mode === 'solid') return paintStyle.fill.color;
    const stops = [...paintStyle.fill.stops]
      .sort((a, b) => a.offset - b.offset)
      .map((s) => `${s.color} ${s.offset}%`)
      .join(', ');
    if (paintStyle.fill.mode === 'radial') return `radial-gradient(circle, ${stops})`;
    return `linear-gradient(${(paintStyle.fill.angle + 90) % 360}deg, ${stops})`;
  }, [paintStyle]);

  const strokeColor =
    paintStyle && paintStyle.stroke.enabled ? paintStyle.stroke.color : null;

  const canSwap = Boolean(selectedLayer && !selectedLayer.locked && paintStyle);

  const handleSwapFillStroke = () => {
    if (!selectedLayer || selectedLayer.locked || !paintStyle) return;
    const hadFill = paintStyle.fill.mode !== 'none';
    const fillHex =
      paintStyle.fill.mode === 'solid'
        ? paintStyle.fill.color
        : paintStyle.fill.stops[0]?.color ?? '#4F7CFF';
    const hadStroke = paintStyle.stroke.enabled;
    const strokeHex = paintStyle.stroke.color;

    void dispatchCommand(
      {
        type: 'update_layer_paint',
        layerId: selectedLayer.id,
        fill: hadStroke ? { mode: 'solid', color: strokeHex } : { mode: 'none' },
        stroke: hadFill
          ? {
              enabled: true,
              color: fillHex,
              width: Math.max(2, paintStyle.stroke.width || 6),
              linecap: paintStyle.stroke.linecap,
              linejoin: paintStyle.stroke.linejoin,
            }
          : { enabled: false },
      },
      'ui'
    );
  };

  const openFillStrokeInspector = () => {
    setShowRightDock(true);
    setRightDockTab('properties');
  };

  return (
    <aside
      aria-label="Vector Tools"
      className="w-[44px] shrink-0 bg-[#12151E] border-r border-[#242B3D] flex flex-col items-center justify-between py-2 select-none z-20"
    >
      {/* Vertical Illustrator Tool Stack */}
      <div className="flex flex-col items-center gap-0.5 w-full px-1 overflow-y-auto studio-scroll">
        {RAIL_TOOLS.map((tool) => {
          const isActive = activeTool === tool.id;
          return (
            <React.Fragment key={tool.id}>
              {tool.dividerBefore && (
                <div className="w-5 h-px bg-[#242B3D] my-1 shrink-0" />
              )}
              <StudioTooltip content={tool.label} shortcut={tool.shortcut} side="right">
                <button
                  type="button"
                  aria-label={tool.label}
                  aria-pressed={isActive}
                  onClick={() => setActiveTool(tool.id)}
                  className={`w-8 h-8 rounded-md flex items-center justify-center transition-colors cursor-pointer shrink-0 ${
                    isActive
                      ? 'bg-[#4F7CFF] text-white shadow-xs'
                      : 'text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E]'
                  }`}
                >
                  {tool.icon}
                </button>
              </StudioTooltip>
            </React.Fragment>
          );
        })}
      </div>

      {/* Bottom Illustrator Fill / Stroke Overlapping Swatch + Swap Control */}
      <div className="pt-2 mt-1 border-t border-[#242B3D] w-full flex flex-col items-center gap-1.5 shrink-0">
        <div className="relative w-8 h-8">
          {/* Stroke Frame (bottom-right) */}
          <StudioTooltip
            content={strokeColor ? `Stroke ${strokeColor} · Click to edit` : 'Stroke: None · Click to edit'}
            side="right"
          >
            <button
              type="button"
              aria-label="Edit Stroke"
              onClick={openFillStrokeInspector}
              className="absolute bottom-0 right-0 w-5 h-5 rounded-[3px] border border-[#3B4664] bg-[#0B0E16] flex items-center justify-center overflow-hidden cursor-pointer hover:border-[#60A5FA]"
            >
              {strokeColor ? (
                <span
                  className="w-full h-full border-[3.5px] rounded-[2px]"
                  style={{ borderColor: strokeColor }}
                />
              ) : (
                <span className="w-6 h-[1.5px] bg-[#EF4444] -rotate-45 block" />
              )}
            </button>
          </StudioTooltip>

          {/* Fill Square (top-left overlapping) */}
          <StudioTooltip
            content={
              paintStyle
                ? paintStyle.fill.mode === 'none'
                  ? 'Fill: None · Click to edit'
                  : `Fill (${paintStyle.fill.mode}) · Click to edit`
                : 'Fill · Select a shape layer'
            }
            side="right"
          >
            <button
              type="button"
              aria-label="Edit Fill"
              onClick={openFillStrokeInspector}
              style={fillBg ? { background: fillBg } : undefined}
              className="absolute top-0 left-0 w-5 h-5 rounded-[3px] border border-white/30 bg-[#0B0E16] shadow-[0_1px_4px_rgba(0,0,0,0.65)] flex items-center justify-center overflow-hidden cursor-pointer hover:border-white"
            >
              {!fillBg && (
                <span className="w-6 h-[1.5px] bg-[#EF4444] -rotate-45 block" />
              )}
            </button>
          </StudioTooltip>

          {/* Tiny Swap Fill & Stroke Trigger (top-right) */}
          <StudioTooltip
            content="Swap Fill & Stroke"
            shortcut={STUDIO_SHORTCUTS.swapFillStroke()}
            side="right"
          >
            <button
              type="button"
              aria-label="Swap Fill and Stroke"
              disabled={!canSwap}
              onClick={handleSwapFillStroke}
              className="absolute -top-0.5 -right-0.5 w-3.5 h-3.5 rounded flex items-center justify-center text-[#8B97B4] hover:text-white disabled:opacity-25 cursor-pointer"
            >
              <ArrowLeftRight className="w-2.5 h-2.5" />
            </button>
          </StudioTooltip>
        </div>
      </div>
    </aside>
  );
};

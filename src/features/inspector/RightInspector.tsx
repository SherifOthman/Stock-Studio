import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Focus,
  Folder,
  FolderOpen,
  Layers,
  Lock,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Unlock,
  XCircle,
} from 'lucide-react';
import { StudioTooltip } from '../../components/ui/Primitives';
import { Button } from '../../components/ui/shadcn/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/shadcn/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/shadcn/tabs';
import { StudioInput, StudioSwitch } from '../../components/ui/StudioControls';
import { ENABLE_MOTION_STUDIO } from '../../core/config/features';
import { extractDefsMarkup } from '../../core/document/svgEngine';
import { ARTBOARD_PRESETS, ArtboardPresetId, CommandLogEntry, VectorLayerMeta } from '../../core/types';
import { RightDockTab, useStudioStore } from '../../store/useStudioStore';

const THUMB_DEF_PREFIX = '__vm_th_';

function namespaceSharedThumbnailDefs(rawDefsMarkup: string): {
  sharedDefsSvg: string;
  defIds: Set<string>;
} {
  const defIds = new Set<string>();
  if (!rawDefsMarkup || !rawDefsMarkup.trim()) {
    return { sharedDefsSvg: '', defIds };
  }
  const idScan = /\bid=(["'])([^"']+)\1/gi;
  let m: RegExpExecArray | null;
  while ((m = idScan.exec(rawDefsMarkup)) !== null) {
    if (m[2]) defIds.add(m[2]);
  }
  if (defIds.size === 0) {
    return { sharedDefsSvg: rawDefsMarkup, defIds };
  }
  let out = rawDefsMarkup.replace(
    /\bid=(["'])([^"']+)\1/gi,
    (_full, q: string, id: string) => `id=${q}${THUMB_DEF_PREFIX}${id}${q}`
  );
  out = out.replace(
    /url\(\s*(["']?)#([^)'"\s]+)\1\s*\)/gi,
    (full, q: string, id: string) => (defIds.has(id) ? `url(${q}#${THUMB_DEF_PREFIX}${id}${q})` : full)
  );
  out = out.replace(
    /\b(href|xlink:href)=(["'])#([^"']+)\2/gi,
    (full, attr: string, q: string, id: string) =>
      defIds.has(id) ? `${attr}=${q}#${THUMB_DEF_PREFIX}${id}${q}` : full
  );
  return { sharedDefsSvg: out, defIds };
}

function prepareIsolatedThumbnailMarkup(rawLayerMarkup: string, defIds: Set<string>): string {
  if (!rawLayerMarkup) return '';
  let out = rawLayerMarkup.replace(/\s+id=(["'])[^"']*\1/gi, '');
  if (defIds.size > 0) {
    out = out.replace(
      /url\(\s*(["']?)#([^)'"\s]+)\1\s*\)/gi,
      (full, q: string, id: string) => (defIds.has(id) ? `url(${q}#${THUMB_DEF_PREFIX}${id}${q})` : full)
    );
    out = out.replace(
      /\b(href|xlink:href)=(["'])#([^"']+)\2/gi,
      (full, attr: string, q: string, id: string) =>
        defIds.has(id) ? `${attr}=${q}#${THUMB_DEF_PREFIX}${id}${q}` : full
    );
  }
  return out;
}

/* ============================================================================
 * LIVE 24×24px LAYER THUMBNAIL (Auto-framed to measured live SVG bounding box)
 * ========================================================================== */
const LayerThumbnail: React.FC<{
  layer: VectorLayerMeta;
  thumbDefIds: Set<string>;
  artboardWidth: number;
  artboardHeight: number;
  bbox?: { x: number; y: number; width: number; height: number };
}> = React.memo(({ layer, thumbDefIds, artboardWidth, artboardHeight, bbox }) => {
  const viewBox = useMemo(() => {
    if (bbox && bbox.width > 1 && bbox.height > 1 && !layer.id.startsWith('BG_')) {
      const side = Math.max(bbox.width, bbox.height);
      const pad = side * 0.14;
      const cx = bbox.x + bbox.width / 2;
      const cy = bbox.y + bbox.height / 2;
      const boxSize = side + pad * 2;
      return `${Math.round(cx - boxSize / 2)} ${Math.round(cy - boxSize / 2)} ${Math.round(boxSize)} ${Math.round(boxSize)}`;
    }
    return `0 0 ${artboardWidth} ${artboardHeight}`;
  }, [bbox, layer.id, artboardWidth, artboardHeight]);

  const svgHtml = useMemo(
    () => prepareIsolatedThumbnailMarkup(layer.thumbnailMarkup, thumbDefIds),
    [layer.thumbnailMarkup, thumbDefIds]
  );

  return (
    <div className="w-6 h-6 rounded-sm border border-[#252E44] studio-checkerboard shrink-0 overflow-hidden flex items-center justify-center">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox={viewBox}
        preserveAspectRatio="xMidYMid meet"
        className="w-full h-full block pointer-events-none"
        dangerouslySetInnerHTML={{ __html: svgHtml }}
      />
    </div>
  );
});

function formatTimeAgo(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 5) return 'now';
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h`;
}

/* ============================================================================
 * TAB 1: FULL-HEIGHT LAYERS PANEL
 * ========================================================================== */
const LayersInspectorTab: React.FC = () => {
  const layers = useStudioStore((s) => s.layers);
  const svgString = useStudioStore((s) => s.document.svgString);
  const artboard = useStudioStore((s) => s.document.artboard);
  const layerBBoxes = useStudioStore((s) => s.layerBBoxes);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const setSelectedLayerId = useStudioStore((s) => s.setSelectedLayerId);
  const toggleLayerSelection = useStudioStore((s) => s.toggleLayerSelection);
  const isolatedLayerIds = useStudioStore((s) => s.isolatedLayerIds);
  const toggleSoloLayer = useStudioStore((s) => s.toggleSoloLayer);
  const clearSoloLayers = useStudioStore((s) => s.clearSoloLayers);
  const copyIsolatedShot = useStudioStore((s) => s.copyIsolatedShot);
  const collapsedGroups = useStudioStore((s) => s.collapsedGroups);
  const toggleGroupCollapse = useStudioStore((s) => s.toggleGroupCollapse);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const showToast = useStudioStore((s) => s.showToast);

  const [search, setSearch] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const defsMarkup = useMemo(() => extractDefsMarkup(svgString), [svgString]);
  const { sharedDefsSvg, defIds: thumbDefIds } = useMemo(
    () => namespaceSharedThumbnailDefs(defsMarkup),
    [defsMarkup]
  );

  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (q) {
      return [...layers]
        .reverse()
        .filter(
          (l) =>
            l.name.toLowerCase().includes(q) ||
            l.id.toLowerCase().includes(q) ||
            (l.role && l.role.toLowerCase().includes(q))
        );
    }

    const childrenMap = new Map<string | null, VectorLayerMeta[]>();
    for (const l of layers) {
      const bucket = childrenMap.get(l.parentId) ?? [];
      bucket.push(l);
      childrenMap.set(l.parentId, bucket);
    }

    const rows: VectorLayerMeta[] = [];
    const visit = (parentId: string | null) => {
      const siblings = childrenMap.get(parentId) ?? [];
      for (let i = siblings.length - 1; i >= 0; i--) {
        const node = siblings[i];
        rows.push(node);
        if (node.isGroup && node.childIds.length > 0 && !collapsedGroups[node.id]) {
          visit(node.id);
        }
      }
    };
    visit(null);
    return rows;
  }, [layers, collapsedGroups, search]);

  const handleCopyId = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(id);
      showToast(`Copied layer ID: ${id}`);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
    } catch {
      showToast('Clipboard copy failed');
    }
  };

  const handleToggleSolo = (e: React.MouseEvent, layer: VectorLayerMeta) => {
    e.stopPropagation();
    const alreadySolo = isolatedLayerIds.includes(layer.id);
    toggleSoloLayer(layer.id);
    if (!alreadySolo) {
      setSelectedLayerId(layer.id);
    }
  };

  const handleToggleVisibility = (e: React.MouseEvent, layer: VectorLayerMeta) => {
    e.stopPropagation();
    void dispatchCommand(
      { type: 'toggle_layer_visibility', layerId: layer.id, visible: !layer.visible },
      'ui'
    );
  };

  const handleDeleteLayer = (e: React.MouseEvent, layer: VectorLayerMeta) => {
    e.stopPropagation();
    if (layer.locked) {
      showToast(`Layer "${layer.name}" is locked`);
      return;
    }
    void dispatchCommand({ type: 'delete_layer', layerId: layer.id }, 'ui');
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Single shared namespaced <defs> host for all 24x24 thumbnails — zero per-row cloning & zero CanvasStage DOM ID collisions */}
      {sharedDefsSvg && (
        <svg
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
          focusable="false"
          data-vm-thumb-defs="true"
          style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden', pointerEvents: 'none' }}
          dangerouslySetInnerHTML={{ __html: sharedDefsSvg }}
        />
      )}
      {/* Search + Isolated Indicator */}
      <div className="p-2 border-b border-[#1D2333] flex flex-col gap-1.5 shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[#5F6C8A] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <StudioInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={`Filter ${layers.length} layer${layers.length === 1 ? '' : 's'}...`}
            aria-label="Filter layers"
            className="h-7 pl-7 text-[11px]"
          />
        </div>

        {isolatedLayerIds.length > 0 && (
          <div className="flex items-center justify-between gap-1.5 px-2 py-1 rounded bg-[#15223D] border border-[#2B4982] text-[11px] text-[#93C5FD]">
            <span className="truncate font-mono">
              {isolatedLayerIds.length === 1
                ? `Solo: #${isolatedLayerIds[0]}`
                : `Solo: ${isolatedLayerIds.length} layers`}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void copyIsolatedShot()}
                title="Copy isolated PNG over neutral checkerboard"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#1E3158] hover:bg-[#284274] text-[10px] font-medium text-[#E6ECF8] cursor-pointer whitespace-nowrap"
              >
                <Camera className="w-2.5 h-2.5" />
                <span>Shot</span>
              </button>
              <button
                type="button"
                onClick={clearSoloLayers}
                className="text-[10px] font-medium text-white hover:underline cursor-pointer shrink-0"
              >
                Exit
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Scrollable Layer List */}
      <div className="flex-1 min-h-0 overflow-y-auto studio-scroll py-1 px-1.5 space-y-0.5">
        {visibleRows.length === 0 ? (
          <div className="py-12 px-4 text-center text-xs text-[#6F7C9B]">
            {search.trim() ? 'No matching layers.' : 'Canvas is empty.'}
          </div>
        ) : (
          visibleRows.map((layer) => {
            const isSelected = selectedLayerIds.includes(layer.id);
            const isSolo = isolatedLayerIds.includes(layer.id);
            const hasChildren = layer.isGroup && layer.childIds.length > 0;
            const isCollapsed = Boolean(collapsedGroups[layer.id]);
            const indentPx = search.trim() ? 0 : Math.min(layer.depth, 5) * 14;

            return (
              <div
                key={layer.id}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey) {
                    toggleLayerSelection(layer.id);
                  } else {
                    setSelectedLayerId(layer.id);
                  }
                }}
                style={{ paddingLeft: `${indentPx + 6}px` }}
                className={`group h-8 pr-1.5 rounded-md flex items-center gap-1.5 text-xs transition-colors cursor-pointer ${
                  isSelected
                    ? 'bg-[#1A2540] text-white ring-1 ring-inset ring-[#3B82F6]/50'
                    : 'text-[#CBD5E1] hover:bg-[#151B28]'
                } ${!layer.visible ? 'opacity-50' : ''}`}
              >
                {/* Collapse chevron */}
                {hasChildren && !search.trim() ? (
                  <button
                    type="button"
                    aria-label={isCollapsed ? 'Expand group' : 'Collapse group'}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleGroupCollapse(layer.id);
                    }}
                    className="w-4 h-4 flex items-center justify-center text-[#7D89A6] hover:text-white shrink-0 cursor-pointer"
                  >
                    {isCollapsed ? (
                      <ChevronRight className="w-3 h-3" />
                    ) : (
                      <ChevronDown className="w-3 h-3" />
                    )}
                  </button>
                ) : (
                  <span className="w-3 shrink-0" />
                )}

                {/* Mini Thumbnail or Group Folder */}
                {hasChildren ? (
                  isCollapsed ? (
                    <Folder className="w-4 h-4 text-[#60A5FA] shrink-0" />
                  ) : (
                    <FolderOpen className="w-4 h-4 text-[#60A5FA] shrink-0" />
                  )
                ) : (
                  <LayerThumbnail
                    layer={layer}
                    thumbDefIds={thumbDefIds}
                    artboardWidth={artboard.width}
                    artboardHeight={artboard.height}
                    bbox={layerBBoxes[layer.id]}
                  />
                )}

                {/* Name + ID */}
                <div className="flex-1 min-w-0 flex flex-col justify-center leading-tight">
                  <span className="truncate text-[11px] font-medium" title={layer.name}>
                    {layer.name}
                  </span>
                </div>

                {/* Quick row actions */}
                <div className="flex items-center gap-0.5 shrink-0">
                  <StudioTooltip content={`Copy ID: ${layer.id}`} side="top">
                    <button
                      type="button"
                      aria-label={`Copy ID ${layer.id}`}
                      onClick={(e) => void handleCopyId(e, layer.id)}
                      className={`w-5 h-5 rounded flex items-center justify-center transition-colors cursor-pointer ${
                        copiedId === layer.id
                          ? 'text-[#34D399] opacity-100'
                          : 'text-[#7D89A6] opacity-0 group-hover:opacity-100 hover:text-white hover:bg-[#232D45]'
                      }`}
                    >
                      {copiedId === layer.id ? (
                        <Check className="w-3 h-3" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>
                  </StudioTooltip>

                  <StudioTooltip
                    content={
                      isSolo
                        ? 'Remove from Solo view'
                        : isolatedLayerIds.length > 0
                          ? 'Add to Solo view'
                          : 'Solo / Isolate layer'
                    }
                    side="top"
                  >
                    <button
                      type="button"
                      aria-label={isSolo ? `Remove ${layer.name} from solo` : `Solo ${layer.name}`}
                      onClick={(e) => handleToggleSolo(e, layer)}
                      className={`w-5 h-5 rounded flex items-center justify-center transition-colors cursor-pointer ${
                        isSolo
                          ? 'text-[#60A5FA] bg-[#1E3158] opacity-100'
                          : 'text-[#7D89A6] opacity-0 group-hover:opacity-100 hover:text-white hover:bg-[#232D45]'
                      }`}
                    >
                      <Focus className="w-3 h-3" />
                    </button>
                  </StudioTooltip>

                  <StudioTooltip content={layer.visible ? 'Hide layer' : 'Show layer'} side="top">
                    <button
                      type="button"
                      aria-label={layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`}
                      onClick={(e) => handleToggleVisibility(e, layer)}
                      className={`w-5 h-5 rounded flex items-center justify-center transition-colors cursor-pointer ${
                        !layer.visible
                          ? 'text-[#F59E0B] opacity-100'
                          : 'text-[#7D89A6] opacity-70 group-hover:opacity-100 hover:text-white hover:bg-[#232D45]'
                      }`}
                    >
                      {layer.visible ? (
                        <Eye className="w-3 h-3" />
                      ) : (
                        <EyeOff className="w-3 h-3" />
                      )}
                    </button>
                  </StudioTooltip>

                  <StudioTooltip content="Delete layer" side="top">
                    <button
                      type="button"
                      aria-label={`Delete ${layer.name}`}
                      onClick={(e) => handleDeleteLayer(e, layer)}
                      className="w-5 h-5 rounded flex items-center justify-center text-[#7D89A6] opacity-0 group-hover:opacity-100 hover:text-[#FCA5A5] hover:bg-[#3A1B20] transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </StudioTooltip>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Compact Footer Count */}
      <div className="h-7 px-2.5 border-t border-[#1D2333] bg-[#0D1017] flex items-center justify-between text-[10px] font-mono tabular-nums text-[#6F7C9B] shrink-0">
        <span>
          {layers.length} layer{layers.length === 1 ? '' : 's'}
        </span>
        {selectedLayerIds.length > 0 && (
          <span className="text-[#93C5FD]">{selectedLayerIds.length} selected</span>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
 * ARTBOARD SIZE SECTION (Relocated from Header for Unified Studio Chrome)
 * ========================================================================== */
const ArtboardSizeSection: React.FC = () => {
  const mode = useStudioStore((s) => s.mode);
  const artboard = useStudioStore((s) => s.document.artboard);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const resetViewport = useStudioStore((s) => s.resetViewport);

  const [widthDraft, setWidthDraft] = useState(String(artboard.width));
  const [heightDraft, setHeightDraft] = useState(String(artboard.height));
  const cancelNextBlurRef = useRef(false);

  useEffect(() => {
    setWidthDraft(String(artboard.width));
    setHeightDraft(String(artboard.height));
  }, [artboard.width, artboard.height]);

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

  return (
    <div className="p-3 flex flex-col gap-2">
      <div className="flex items-center justify-between text-[11px]">
        <span className="font-medium text-[#7D89A6]">Artboard</span>
        <span className="font-mono tabular-nums text-[10.5px] text-[#93C5FD]">
          {megapixels.toFixed(1)} MP
        </span>
      </div>
      <Select value={activePresetValue} onValueChange={(v) => void handleArtboardChange(v)}>
        <SelectTrigger aria-label="Artboard Preset" className="w-full h-7 text-[11px]">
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
      <div className="grid grid-cols-2 gap-1.5">
        <label className="h-7 px-2 rounded-md bg-[#0A0D13] border border-[#1F2636] flex items-center justify-between gap-1.5 text-[11px]">
          <span className="text-[#6F7C9B] font-medium">W</span>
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
            className="w-full text-right bg-transparent text-[11px] font-mono tabular-nums text-[#E6ECF8] focus:outline-none focus:text-white [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
          />
        </label>
        <label className="h-7 px-2 rounded-md bg-[#0A0D13] border border-[#1F2636] flex items-center justify-between gap-1.5 text-[11px]">
          <span className="text-[#6F7C9B] font-medium">H</span>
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
            className="w-full text-right bg-transparent text-[11px] font-mono tabular-nums text-[#E6ECF8] focus:outline-none focus:text-white [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
          />
        </label>
      </div>
    </div>
  );
};

/* ============================================================================
 * TAB 2: COMPACT PROPERTIES INSPECTOR (Artboard, Metadata, BBox, Quick Actions)
 * ========================================================================== */
const PropertiesInspectorTab: React.FC = () => {
  const layers = useStudioStore((s) => s.layers);
  const layerBBoxes = useStudioStore((s) => s.layerBBoxes);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const isolatedLayerIds = useStudioStore((s) => s.isolatedLayerIds);
  const toggleSoloLayer = useStudioStore((s) => s.toggleSoloLayer);
  const copyIsolatedShot = useStudioStore((s) => s.copyIsolatedShot);
  const toggleLayerLock = useStudioStore((s) => s.toggleLayerLock);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const showToast = useStudioStore((s) => s.showToast);

  const selectedLayers = useMemo(
    () => layers.filter((l) => selectedLayerIds.includes(l.id)),
    [layers, selectedLayerIds]
  );
  const primary = selectedLayers[selectedLayers.length - 1] ?? null;
  const bbox = primary ? layerBBoxes[primary.id] ?? null : null;

  const [nameDraft, setNameDraft] = useState(primary?.name ?? '');
  const [copiedId, setCopiedId] = useState(false);

  useEffect(() => {
    setNameDraft(primary?.name ?? '');
  }, [primary?.id, primary?.name]);

  if (!primary) {
    return (
      <div className="flex-1 min-h-0 flex flex-col overflow-y-auto studio-scroll divide-y divide-[#1D2333]">
        <ArtboardSizeSection />
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-2">
          <Layers className="w-6 h-6 text-[#3E4A66]" />
          <div className="text-xs font-medium text-[#CBD5E1]">No Layer Selected</div>
          <p className="text-[11px] text-[#6F7C9B] max-w-[200px]">
            Click any artwork layer on the canvas or in the Layers tab to inspect its ID and bounding
            box.
          </p>
        </div>
      </div>
    );
  }

  const commitRename = () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === primary.name) {
      setNameDraft(primary.name);
      return;
    }
    void dispatchCommand(
      { type: 'rename_layer', layerId: primary.id, newName: trimmed },
      'ui'
    );
  };

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(primary.id);
      setCopiedId(true);
      showToast(`Copied layer ID: ${primary.id}`);
      setTimeout(() => setCopiedId(false), 1500);
    } catch {
      showToast('Clipboard copy failed');
    }
  };

  const handleDuplicate = async () => {
    const res = await dispatchCommand({ type: 'duplicate_layer', layerId: primary.id }, 'ui');
    if (res.ok) showToast(`Duplicated "${primary.name}"`);
  };

  const handleDelete = async () => {
    if (primary.locked) {
      showToast(`Layer "${primary.name}" is locked`);
      return;
    }
    await dispatchCommand({ type: 'delete_layer', layerId: primary.id }, 'ui');
  };

  const isSolo = isolatedLayerIds.includes(primary.id);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto studio-scroll divide-y divide-[#1D2333]">
      <ArtboardSizeSection />
      {/* Identity: Name + Copyable ID */}
      <div className="p-3 flex flex-col gap-2.5">
        <div className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-[#7D89A6]">Layer Name</span>
          <StudioInput
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') {
                setNameDraft(primary.name);
                e.currentTarget.blur();
              }
            }}
            aria-label="Layer Name"
            className="h-7 text-xs"
          />
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-[#7D89A6]">Layer ID</span>
          <div className="flex items-center gap-1.5">
            <div className="flex-1 min-w-0 h-7 px-2 rounded-md bg-[#0A0D13] border border-[#1F2636] flex items-center font-mono text-[11px] text-[#93C5FD] truncate select-text">
              {primary.id}
            </div>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void handleCopyId()}
              className="shrink-0"
            >
              {copiedId ? (
                <Check className="w-3 h-3 text-[#34D399]" />
              ) : (
                <Copy className="w-3 h-3" />
              )}
              <span>{copiedId ? 'Copied' : 'Copy ID'}</span>
            </Button>
          </div>
        </div>
      </div>

      {/* Bounding Box Telemetry */}
      <div className="p-3 flex flex-col gap-2">
        <span className="text-[11px] font-medium text-[#7D89A6]">Bounding Box</span>
        {bbox ? (
          <div className="grid grid-cols-2 gap-1.5">
            {[
              { label: 'X', value: Math.round(bbox.x) },
              { label: 'Y', value: Math.round(bbox.y) },
              { label: 'W', value: Math.round(bbox.width) },
              { label: 'H', value: Math.round(bbox.height) },
            ].map((item) => (
              <div
                key={item.label}
                className="h-7 px-2 rounded bg-[#0A0D13] border border-[#1F2636] flex items-center justify-between text-[11px]"
              >
                <span className="text-[#6F7C9B] font-medium">{item.label}</span>
                <span className="font-mono tabular-nums text-[#E6ECF8]">{item.value}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-[11px] text-[#6F7C9B]">Bounding box unavailable</div>
        )}
      </div>

      {/* Semantic Metadata */}
      <div className="p-3 flex flex-col gap-2 text-[11px]">
        <span className="text-[11px] font-medium text-[#7D89A6]">Metadata</span>
        <div className="flex items-center justify-between">
          <span className="text-[#7D89A6]">Role</span>
          <span className="font-mono text-[#CBD5E1]">{primary.role || 'auto'}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-[#7D89A6]">Vector Paths</span>
          <span className="font-mono tabular-nums text-[#CBD5E1]">{primary.elementCount}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-[#7D89A6]">Type</span>
          <span className="font-mono text-[#CBD5E1]">
            {primary.isGroup ? `Group (${primary.childIds.length})` : 'Layer'}
          </span>
        </div>
        {primary.parentId && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[#7D89A6] shrink-0">Parent</span>
            <span className="font-mono text-[#93C5FD] truncate">#{primary.parentId}</span>
          </div>
        )}
      </div>

      {/* State Toggles */}
      <div className="p-3 flex flex-col gap-2.5 text-xs">
        <div className="flex items-center justify-between">
          <span className="text-[#CBD5E1] inline-flex items-center gap-1.5">
            {primary.visible ? (
              <Eye className="w-3.5 h-3.5 text-[#7D89A6]" />
            ) : (
              <EyeOff className="w-3.5 h-3.5 text-[#F59E0B]" />
            )}
            Visible
          </span>
          <StudioSwitch
            checked={primary.visible}
            onCheckedChange={(visible) =>
              void dispatchCommand(
                { type: 'toggle_layer_visibility', layerId: primary.id, visible },
                'ui'
              )
            }
            aria-label="Toggle layer visibility"
          />
        </div>

        <div className="flex items-center justify-between">
          <span className="text-[#CBD5E1] inline-flex items-center gap-1.5">
            {primary.locked ? (
              <Lock className="w-3.5 h-3.5 text-[#F59E0B]" />
            ) : (
              <Unlock className="w-3.5 h-3.5 text-[#7D89A6]" />
            )}
            Locked
          </span>
          <StudioSwitch
            checked={primary.locked}
            onCheckedChange={() => toggleLayerLock(primary.id)}
            aria-label="Toggle layer lock"
          />
        </div>
      </div>

      {/* Quick Actions */}
      <div className="p-3 flex flex-col gap-2">
        <div className="grid grid-cols-2 gap-1.5">
          <Button
            variant={isSolo ? 'default' : 'secondary'}
            size="xs"
            onClick={() => toggleSoloLayer(primary.id)}
          >
            <Focus className="w-3 h-3" />
            {isSolo ? 'Unsolo' : 'Solo Layer'}
          </Button>
          <Button
            variant="secondary"
            size="xs"
            onClick={() =>
              void copyIsolatedShot(
                isolatedLayerIds.length > 0 && isSolo ? isolatedLayerIds : [primary.id]
              )
            }
          >
            <Camera className="w-3 h-3" />
            Isolated Shot
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <Button variant="secondary" size="xs" onClick={() => void handleDuplicate()}>
            <Copy className="w-3 h-3" />
            Duplicate
          </Button>
          <Button
            variant="destructive"
            size="xs"
            disabled={primary.locked}
            onClick={() => void handleDelete()}
          >
            <Trash2 className="w-3 h-3" />
            Delete
          </Button>
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
 * TAB 3: READABLE MCP ACTIVITY FEED
 * ========================================================================== */
const McpActivityTab: React.FC = () => {
  const commandLog = useStudioStore((s) => s.commandLog);
  const clearCommandLog = useStudioStore((s) => s.clearCommandLog);
  const layers = useStudioStore((s) => s.layers);
  const setSelectedLayerId = useStudioStore((s) => s.setSelectedLayerId);
  const setRightDockTab = useStudioStore((s) => s.setRightDockTab);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [, setTimeTick] = useState(0);
  const layerIdsSet = useMemo(() => new Set(layers.map((l) => l.id)), [layers]);

  useEffect(() => {
    if (commandLog.length === 0) return;
    const timer = window.setInterval(() => {
      setTimeTick((t) => (t + 1) % 1_000_000);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [commandLog.length]);

  const handleInspectLayer = (layerId: string) => {
    if (!layerIdsSet.has(layerId)) return;
    setSelectedLayerId(layerId);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="px-2.5 py-2 border-b border-[#1D2333] flex items-center justify-between shrink-0">
        <span className="text-[11px] font-medium text-[#9BA6C0]">
          Live Activity ({commandLog.length})
        </span>
        {commandLog.length > 0 && (
          <Button
            variant="ghost"
            size="xs"
            onClick={clearCommandLog}
            className="h-6 px-2 text-[10px]"
          >
            Clear
          </Button>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto studio-scroll divide-y divide-[#1A202E]">
        {commandLog.length === 0 ? (
          <div className="py-12 px-5 text-center flex flex-col items-center gap-2">
            <Activity className="w-6 h-6 text-[#3E4A66]" />
            <div className="text-xs font-medium text-[#CBD5E1]">No activity yet</div>
            <p className="text-[11px] text-[#6F7C9B]">
              Live MCP tool calls and Studio updates will stream here automatically.
            </p>
          </div>
        ) : (
          commandLog.map((entry: CommandLogEntry) => {
            const isExpanded = expandedId === entry.id;
            const affectedId = entry.affectedLayerId;
            const canSelectAffected = Boolean(affectedId && layerIdsSet.has(affectedId));

            return (
              <div
                key={entry.id}
                onClick={() => setExpandedId(isExpanded ? null : entry.id)}
                className="px-2.5 py-2 hover:bg-[#141925] transition-colors cursor-pointer"
              >
                <div className="flex items-start gap-2">
                  <span
                    className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 ${
                      entry.ok ? 'bg-[#34D399]' : 'bg-[#F87171]'
                    }`}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="text-[11px] text-[#E6ECF8] leading-snug break-words">
                      {entry.summary}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 flex-wrap text-[10px] font-mono tabular-nums text-[#6F7C9B]">
                      <span
                        className={
                          entry.source === 'bridge' ? 'text-[#60A5FA]' : 'text-[#8B97B4]'
                        }
                      >
                        {entry.source === 'bridge' ? 'MCP' : 'UI'}
                      </span>
                      <span>·</span>
                      <span>{entry.durationMs}ms</span>
                      <span>·</span>
                      <span>{formatTimeAgo(entry.timestamp)}</span>
                      {affectedId && (
                        <>
                          <span>·</span>
                          <button
                            type="button"
                            disabled={!canSelectAffected}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleInspectLayer(affectedId);
                            }}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              handleInspectLayer(affectedId);
                              setRightDockTab('properties');
                            }}
                            className={`truncate max-w-[120px] ${
                              canSelectAffected
                                ? 'text-[#93C5FD] hover:underline cursor-pointer'
                                : 'text-[#525F7D] cursor-default'
                            }`}
                          >
                            #{affectedId}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {isExpanded && entry.details && (
                  <div className="mt-2 ml-3.5 rounded bg-[#0A0D13] border border-[#1E2536] px-2 py-1.5 text-[10px] font-mono text-[#9BA6C0] break-words">
                    {entry.details}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

/* ============================================================================
 * TAB 4: UNIFIED STOCK & SEAM AUDIT (Click any issue to highlight layer)
 * ========================================================================== */
const AuditInspectorTab: React.FC = () => {
  const auditReport = useStudioStore((s) => s.auditReport);
  const seamAuditReport = useStudioStore((s) => s.seamAuditReport);
  const layers = useStudioStore((s) => s.layers);
  const refreshLiveAudit = useStudioStore((s) => s.refreshLiveAudit);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const setSelectedLayerId = useStudioStore((s) => s.setSelectedLayerId);
  const showToast = useStudioStore((s) => s.showToast);

  const [fixing, setFixing] = useState(false);
  const layerIdsSet = useMemo(() => new Set(layers.map((l) => l.id)), [layers]);

  const handleAutoFix = async () => {
    if (!auditReport.canAutoFlatten) return;
    setFixing(true);
    try {
      const res = await dispatchCommand(
        { type: 'flatten_for_illustrator', removeFilters: true },
        'ui'
      );
      if (res.ok) {
        refreshLiveAudit();
        showToast('Flattened opacity & removed non-EPS filters');
      }
    } finally {
      setFixing(false);
    }
  };

  const highlightLayer = (layerId?: string) => {
    if (!layerId) return;
    if (layerIdsSet.has(layerId)) {
      setSelectedLayerId(layerId);
    } else {
      showToast(`Layer #${layerId} not selectable directly`);
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto studio-scroll divide-y divide-[#1D2333]">
      {/* Header Status + Re-run */}
      <div className="p-3 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {auditReport.status === 'PASS' ? (
              <CheckCircle2 className="w-4 h-4 text-[#34D399]" />
            ) : auditReport.status === 'WARN' ? (
              <AlertTriangle className="w-4 h-4 text-[#FBBF24]" />
            ) : (
              <XCircle className="w-4 h-4 text-[#F87171]" />
            )}
            <span className="text-xs font-semibold text-[#F8FAFC]">
              Stock Audit: {auditReport.status}
            </span>
          </div>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              refreshLiveAudit();
              showToast('Audit refreshed');
            }}
            className="h-6 px-2 text-[10px]"
          >
            <RefreshCw className="w-3 h-3" />
            Re-run
          </Button>
        </div>

        <div className="grid grid-cols-3 gap-1.5 text-center">
          <div className="rounded bg-[#0A0D13] border border-[#1F2636] py-1.5">
            <div className="text-xs font-mono tabular-nums font-semibold text-[#F8FAFC]">
              {layers.length}
            </div>
            <div className="text-[10px] text-[#6F7C9B]">Layers</div>
          </div>
          <div className="rounded bg-[#0A0D13] border border-[#1F2636] py-1.5">
            <div className="text-xs font-mono tabular-nums font-semibold text-[#F8FAFC]">
              {auditReport.issues.length}
            </div>
            <div className="text-[10px] text-[#6F7C9B]">Stock</div>
          </div>
          <div className="rounded bg-[#0A0D13] border border-[#1F2636] py-1.5">
            <div className="text-xs font-mono tabular-nums font-semibold text-[#F8FAFC]">
              {seamAuditReport.defectCount}
            </div>
            <div className="text-[10px] text-[#6F7C9B]">Seams</div>
          </div>
        </div>

        {auditReport.canAutoFlatten && (
          <Button
            variant="default"
            size="xs"
            disabled={fixing}
            onClick={() => void handleAutoFix()}
            className="w-full"
          >
            <Sparkles className="w-3 h-3" />
            {fixing ? 'Flattening...' : 'Auto-Fix Opacity & Filters'}
          </Button>
        )}
      </div>

      {/* Stock EPS-10 & Reference Issues */}
      <div className="p-3 flex flex-col gap-2">
        <div className="text-[11px] font-medium text-[#7D89A6]">
          Stock Hygiene ({auditReport.issues.length})
        </div>
        {auditReport.issues.length === 0 ? (
          <div className="rounded-md bg-[#0E221A] border border-[#1B4A38] px-2.5 py-2 text-[11px] text-[#6EE7B7] flex items-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>Clean SVG — zero broken refs or EPS hazards.</span>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {auditReport.issues.map((issue) => {
              const selectable = Boolean(issue.layerId && layerIdsSet.has(issue.layerId));
              return (
                <button
                  key={issue.id}
                  type="button"
                  onClick={() => highlightLayer(issue.layerId)}
                  className={`w-full text-left rounded-md border p-2 transition-colors ${
                    issue.severity === 'FAIL'
                      ? 'bg-[#241318] border-[#532330] hover:border-[#7A3244]'
                      : 'bg-[#211B10] border-[#4E3C1A] hover:border-[#745925]'
                  } ${selectable ? 'cursor-pointer' : 'cursor-default'}`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span
                      className={`text-[10px] font-mono font-semibold ${
                        issue.severity === 'FAIL' ? 'text-[#FCA5A5]' : 'text-[#FCD34D]'
                      }`}
                    >
                      {issue.code}
                    </span>
                    {issue.layerId && (
                      <span className="text-[10px] font-mono text-[#93C5FD] truncate max-w-[115px]">
                        #{issue.layerId}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[11px] text-[#DCE4F5] leading-snug">
                    {issue.message}
                  </div>
                </button>
              );
            })}
          </div>
        )}
        {auditReport.infoSummary && Object.keys(auditReport.infoSummary).length > 0 && (
          <div className="rounded-md bg-[#0C1220] border border-[#1E2A42] px-2.5 py-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-[#8FA3C7]">
            <span className="font-medium text-[#93C5FD]">EPS Notes:</span>
            {Object.entries(auditReport.infoSummary).map(([code, count]) => (
              <span key={code} className="font-mono tabular-nums">
                {code === 'SEMI_TRANSPARENT_OPACITY'
                  ? 'Opacity'
                  : code === 'CLIP_OR_MASK_COMPLEXITY'
                    ? 'Clips/Masks'
                    : code}
                : {count}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Geometric Seam & Perspective Audit */}
      <div className="p-3 flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium text-[#7D89A6]">
            Seam & Geometry ({seamAuditReport.defectCount})
          </span>
          <span className="text-[10px] font-mono text-[#7D89A6]">
            {seamAuditReport.highCount > 0
              ? `${seamAuditReport.highCount} high`
              : seamAuditReport.mediumCount > 0
                ? `${seamAuditReport.mediumCount} med`
                : 'PASS'}
          </span>
        </div>

        {seamAuditReport.defects.length === 0 ? (
          <div className="rounded-md bg-[#0E221A] border border-[#1B4A38] px-2.5 py-2 text-[11px] text-[#6EE7B7] flex items-center gap-2">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>No seam cracks or mismatched joints detected.</span>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {seamAuditReport.defects.map((defect, idx) => {
              const targetLayerId = defect.layerId;
              const selectable = Boolean(targetLayerId && layerIdsSet.has(targetLayerId));
              const isHigh = defect.severity === 'high';
              return (
                <button
                  key={`${defect.type}-${defect.layerId}-${idx}`}
                  type="button"
                  onClick={() => highlightLayer(targetLayerId)}
                  className={`w-full text-left rounded-md border p-2 transition-colors ${
                    isHigh
                      ? 'bg-[#241318] border-[#532330] hover:border-[#7A3244]'
                      : 'bg-[#211B10] border-[#4E3C1A] hover:border-[#745925]'
                  } ${selectable ? 'cursor-pointer' : 'cursor-default'}`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span
                      className={`text-[10px] font-mono font-semibold ${
                        isHigh ? 'text-[#FCA5A5]' : 'text-[#FCD34D]'
                      }`}
                    >
                      {defect.type}
                    </span>
                    {targetLayerId && (
                      <span className="text-[10px] font-mono text-[#93C5FD] truncate max-w-[115px]">
                        #{targetLayerId}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[11px] text-[#DCE4F5] leading-snug">
                    {defect.detail}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
 * FULL-HEIGHT 4-TAB RIGHT INSPECTOR (Layers | Properties | Activity | Audit)
 * ========================================================================== */
export const RightInspector: React.FC = () => {
  const rightDockTab = useStudioStore((s) => s.rightDockTab);
  const setRightDockTab = useStudioStore((s) => s.setRightDockTab);
  const auditReport = useStudioStore((s) => s.auditReport);
  const seamAuditReport = useStudioStore((s) => s.seamAuditReport);

  const hasAuditFail = auditReport.status === 'FAIL' || seamAuditReport.highCount > 0;
  const hasAuditWarn =
    !hasAuditFail &&
    (auditReport.status === 'WARN' || seamAuditReport.mediumCount > 0 || seamAuditReport.lowCount > 0);

  return (
    <aside className="w-[300px] shrink-0 bg-[#10141C] border-l border-[#1F2636] flex flex-col h-full overflow-hidden select-none">
      <Tabs
        value={rightDockTab}
        onValueChange={(v) => setRightDockTab(v as RightDockTab)}
        className="flex-1 min-h-0 flex flex-col"
      >
        <div className="p-1.5 border-b border-[#1F2636] bg-[#0D1017] shrink-0">
          <TabsList className="w-full grid grid-cols-4 h-7">
            <TabsTrigger value="layers" className="px-1 text-[11px]">
              Layers
            </TabsTrigger>
            <TabsTrigger value="properties" className="px-1 text-[11px]">
              Props
            </TabsTrigger>
            <TabsTrigger value="activity" className="px-1 text-[11px]">
              MCP
            </TabsTrigger>
            <TabsTrigger value="audit" className="px-1 text-[11px]">
              <span>Audit</span>
              {(hasAuditFail || hasAuditWarn) && (
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    hasAuditFail ? 'bg-[#EF4444]' : 'bg-[#F59E0B]'
                  }`}
                />
              )}
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="layers" className="flex-1 min-h-0 flex flex-col m-0">
          <LayersInspectorTab />
        </TabsContent>

        <TabsContent value="properties" className="flex-1 min-h-0 flex flex-col m-0">
          <PropertiesInspectorTab />
        </TabsContent>

        <TabsContent value="activity" className="flex-1 min-h-0 flex flex-col m-0">
          <McpActivityTab />
        </TabsContent>

        <TabsContent value="audit" className="flex-1 min-h-0 flex flex-col m-0">
          <AuditInspectorTab />
        </TabsContent>
      </Tabs>
    </aside>
  );
};

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  Group,
  ImageOff,
  Layers,
  Lock,
  Package,
  Palette,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Ungroup,
  Unlock,
  Upload,
} from 'lucide-react';
import { ColorSwatchPicker } from '../../components/ui/ColorSwatchPicker';
import { Button, Input, StudioTooltip } from '../../components/ui/Primitives';
import {
  extractDefsMarkup,
  getLayerSvgDetails,
  sanitizeLayerId,
  sanitizeSvgMarkup,
} from '../../core/document/svgEngine';
import {
  getLayerWorldMatrix,
  worldPointToLocalPoint,
} from '../../core/document/transformMatrix';
import {
  GeneratorId,
  PROCEDURAL_GENERATORS,
  STUDIO_PALETTES,
} from '../../core/generators/proceduralRegistry';
import { VectorLayerMeta } from '../../core/types';
import { STUDIO_SHORTCUTS } from '../../core/utils/shortcuts';
import { LeftPanelTab, useStudioStore } from '../../store/useStudioStore';

export const LeftPanel: React.FC = () => {
  const leftTab = useStudioStore((s) => s.leftTab);
  const setLeftTab = useStudioStore((s) => s.setLeftTab);

  const tabs: Array<{ id: LeftPanelTab; label: string; icon: React.ReactNode }> = [
    { id: 'layers', label: 'Layers', icon: <Layers className="w-3.5 h-3.5" /> },
    { id: 'kit', label: 'My Kit', icon: <Package className="w-3.5 h-3.5" /> },
    { id: 'backdrops', label: 'Backdrops', icon: <Palette className="w-3.5 h-3.5" /> },
  ];

  return (
    <aside className="w-72 shrink-0 bg-[#12151E] border-r border-[#242B3D] flex flex-col h-full overflow-hidden select-none">
      <div className="grid grid-cols-3 border-b border-[#242B3D] bg-[#0F121A] shrink-0">
        {tabs.map((tab) => {
          const active = leftTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setLeftTab(tab.id)}
              className={`h-10 flex items-center justify-center gap-1.5 text-xs font-medium border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                active
                  ? 'border-[#4F7CFF] text-white bg-[#12151E]'
                  : 'border-transparent text-[#7D89A6] hover:text-[#C5CFE4]'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {leftTab === 'layers' && <LayersTab />}
        {leftTab === 'kit' && <MyKitTab />}
        {leftTab === 'backdrops' && <BackdropsTab />}
      </div>
    </aside>
  );
};

const THUMB_DEF_PREFIX = '__vm_th_';

/**
 * Namespaces all <defs> IDs once into a single shared hidden SVG so sidebar thumbnails
 * NEVER clone full <defs> per row and NEVER collide with CanvasStage's live DOM IDs.
 */
function namespaceSharedThumbnailDefs(rawDefsMarkup: string): {
  sharedDefsSvg: string;
  defIds: Set<string>;
} {
  const defIds = new Set<string>();
  if (!rawDefsMarkup || !rawDefsMarkup.trim()) {
    return { sharedDefsSvg: '', defIds };
  }
  const idScan = /\bid\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = idScan.exec(rawDefsMarkup)) !== null) {
    if (m[1]) defIds.add(m[1]);
  }
  if (defIds.size === 0) {
    return { sharedDefsSvg: rawDefsMarkup, defIds };
  }
  let out = rawDefsMarkup.replace(
    /\bid\s*=\s*(["'])([^"']+)\1/gi,
    (_full, q: string, id: string) => `id=${q}${THUMB_DEF_PREFIX}${id}${q}`
  );
  out = out.replace(
    /url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/gi,
    (full, q: string, id: string) => (defIds.has(id) ? `url(${q}#${THUMB_DEF_PREFIX}${id}${q})` : full)
  );
  out = out.replace(
    /\b(xlink:href|href)\s*=\s*(["'])#([^"']+)\2/gi,
    (full, attr: string, q: string, id: string) =>
      defIds.has(id) ? `${attr}=${q}#${THUMB_DEF_PREFIX}${id}${q}` : full
  );
  return { sharedDefsSvg: out, defIds };
}

/**
 * Strips element IDs from a single layer's thumbnail markup (preventing global DOM id collisions
 * with CanvasStage) and points its `url(#...)` / `href="#..."` references to the shared namespaced defs.
 */
function prepareIsolatedThumbnailMarkup(rawLayerMarkup: string, defIds: Set<string>): string {
  if (!rawLayerMarkup) return '';
  let out = rawLayerMarkup.replace(/\s+id\s*=\s*["'][^"']*["']/gi, '');
  if (defIds.size > 0) {
    out = out.replace(
      /url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/gi,
      (full, q: string, id: string) => (defIds.has(id) ? `url(${q}#${THUMB_DEF_PREFIX}${id}${q})` : full)
    );
    out = out.replace(
      /\b(xlink:href|href)\s*=\s*(["'])#([^"']+)\2/gi,
      (full, attr: string, q: string, id: string) =>
        defIds.has(id) ? `${attr}=${q}#${THUMB_DEF_PREFIX}${id}${q}` : full
    );
  }
  return out;
}

/* ============================================================================
 * LIVE 28×28px LAYER THUMBNAIL (Auto-framed to measured live SVG bounding box)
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
    <div className="w-7 h-7 rounded-sm border border-[#2A334B] studio-checkerboard shrink-0 overflow-hidden flex items-center justify-center">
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

/* ============================================================================
 * 1. ILLUSTRATOR / PHOTOSHOP LAYERS TAB
 *    - Fixed-height rows (zero hover expansion / layout jumping)
 *    - Live 28x28 mini SVG thumbnails
 *    - Real nested <g> groups with expand/collapse
 *    - Drag-and-drop reorder & nest into/out of groups
 *    - Fixed bottom action footer
 * ========================================================================== */
export const LayersTab: React.FC<{ hideHeader?: boolean }> = ({ hideHeader = false }) => {
  const layers = useStudioStore((s) => s.layers);
  const svgString = useStudioStore((s) => s.document.svgString);
  const artboard = useStudioStore((s) => s.document.artboard);
  const mode = useStudioStore((s) => s.mode);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const setSelectedLayerId = useStudioStore((s) => s.setSelectedLayerId);
  const toggleLayerSelection = useStudioStore((s) => s.toggleLayerSelection);
  const isolatedGroupId = useStudioStore((s) => s.isolatedGroupId);
  const setIsolatedGroupId = useStudioStore((s) => s.setIsolatedGroupId);
  const collapsedGroups = useStudioStore((s) => s.collapsedGroups);
  const toggleGroupCollapse = useStudioStore((s) => s.toggleGroupCollapse);
  const toggleLayerLock = useStudioStore((s) => s.toggleLayerLock);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const runAtomicAction = useStudioStore((s) => s.runAtomicAction);
  const resetToDefaultComposition = useStudioStore((s) => s.resetToDefaultComposition);
  const layerBBoxes = useStudioStore((s) => s.layerBBoxes);
  const openContextMenu = useStudioStore((s) => s.openContextMenu);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [dragSourceId, setDragSourceId] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{
    targetId: string;
    zone: 'above' | 'inside' | 'below';
  } | null>(null);

  const defsMarkup = useMemo(() => extractDefsMarkup(svgString), [svgString]);
  const { sharedDefsSvg, defIds: thumbDefIds } = useMemo(
    () => namespaceSharedThumbnailDefs(defsMarkup),
    [defsMarkup]
  );

  // Build hierarchical top-to-bottom visual tree (Photoshop/Illustrator stacking order:
  // top-most SVG painted sibling is listed FIRST, with nested children directly below their parent group)
  const visibleTreeRows = useMemo(() => {
    const byId = new Map<string, VectorLayerMeta>();
    const childrenMap = new Map<string | null, VectorLayerMeta[]>();

    for (const l of layers) {
      byId.set(l.id, l);
      const bucket = childrenMap.get(l.parentId) ?? [];
      bucket.push(l);
      childrenMap.set(l.parentId, bucket);
    }

    const rows: VectorLayerMeta[] = [];
    const visit = (parentId: string | null) => {
      const siblings = childrenMap.get(parentId) ?? [];
      // Reverse paint order so visually top-most element is first
      for (let i = siblings.length - 1; i >= 0; i--) {
        const node = siblings[i];
        rows.push(node);
        if (node.isGroup && !collapsedGroups[node.id]) {
          visit(node.id);
        }
      }
    };
    visit(null);
    return rows;
  }, [layers, collapsedGroups]);

  const primarySelected = layers.find((l) => l.id === selectedLayerIds[selectedLayerIds.length - 1]);
  const canGroup = selectedLayerIds.length >= 2;
  const canUngroup =
    selectedLayerIds.length === 1 && Boolean(primarySelected?.isGroup && primarySelected.childIds.length > 0);
  const hasSelection = selectedLayerIds.length > 0;
  const anyUnlockedSelected = selectedLayerIds.some(
    (id) => !layers.find((l) => l.id === id)?.locked
  );

  const handleAddLayer = () => {
    const worldCx = Math.round(artboard.width / 2);
    const worldCy = Math.round(artboard.height / 2);
    const center = isolatedGroupId
      ? worldPointToLocalPoint(worldCx, worldCy, getLayerWorldMatrix(isolatedGroupId, layers))
      : { x: worldCx, y: worldCy };
    const r = Math.round(Math.min(artboard.width, artboard.height) * 0.08);
    const existingIds = new Set(layers.map((l) => l.id));
    let idx = layers.length + 1;
    let id = `Shape_${idx}`;
    while (existingIds.has(id)) {
      idx++;
      id = `Shape_${idx}`;
    }
    void dispatchCommand(
      {
        type: 'upsert_layer',
        id,
        name: `Shape ${idx}`,
        parentId: isolatedGroupId ?? undefined,
        innerSvg: `<rect x="${Math.round(center.x - r)}" y="${Math.round(center.y - r)}" width="${r * 2}" height="${r * 2}" rx="${Math.round(r * 0.18)}" fill="#4F7CFF" />`,
      },
      'ui'
    );
  };

  const handleGroupOrUngroup = () => {
    if (canUngroup && primarySelected) {
      void dispatchCommand({ type: 'ungroup_layer', groupId: primarySelected.id }, 'ui');
    } else if (hasSelection) {
      void dispatchCommand({ type: 'group_layers', layerIds: selectedLayerIds }, 'ui');
    }
  };

  const handleDuplicate = async () => {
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

  const handleDelete = async () => {
    const unlockedIds = selectedLayerIds.filter(
      (id) => !layers.find((l) => l.id === id)?.locked
    );
    if (unlockedIds.length === 0) return;
    await runAtomicAction(async () => {
      for (const id of unlockedIds) {
        await dispatchCommand({ type: 'delete_layer', layerId: id }, 'ui');
      }
    });
  };

  const commitRename = (layerId: string) => {
    const trimmed = editValue.trim();
    setEditingId(null);
    if (!trimmed) return;
    void dispatchCommand({ type: 'rename_layer', layerId, newName: trimmed }, 'ui');
  };

  // Drag & Drop handlers (remember visual list is reversed from SVG DOM order!)
  const handleDragOverRow = (e: React.DragEvent, target: VectorLayerMeta) => {
    if (!dragSourceId || dragSourceId === target.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';

    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const relY = (e.clientY - rect.top) / Math.max(1, rect.height);

    let zone: 'above' | 'inside' | 'below';
    if (relY < 0.28) {
      zone = 'above';
    } else if (relY > 0.72) {
      zone = 'below';
    } else {
      zone = 'inside';
    }
    setDropHint({ targetId: target.id, zone });
  };

  const handleDropRow = (e: React.DragEvent, target: VectorLayerMeta) => {
    e.preventDefault();
    if (!dragSourceId || dragSourceId === target.id || !dropHint) {
      setDragSourceId(null);
      setDropHint(null);
      return;
    }

    // Visual 'above' = higher in stack = 'after' in SVG DOM paint order
    // Visual 'below' = lower in stack = 'before' in SVG DOM paint order
    const domPos: 'before' | 'after' | 'inside' =
      dropHint.zone === 'inside'
        ? 'inside'
        : dropHint.zone === 'above'
          ? 'after'
          : 'before';

    void dispatchCommand(
      {
        type: 'move_layer_in_tree',
        sourceLayerId: dragSourceId,
        targetLayerId: target.id,
        position: domPos,
      },
      'ui'
    );

    setDragSourceId(null);
    setDropHint(null);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Single shared namespaced <defs> host for all 28x28 thumbnails — zero per-row cloning & zero CanvasStage DOM ID collisions */}
      {sharedDefsSvg ? (
        <svg
          aria-hidden="true"
          width="0"
          height="0"
          data-vm-thumb-defs="true"
          className="absolute pointer-events-none overflow-hidden"
          dangerouslySetInnerHTML={{ __html: sharedDefsSvg }}
        />
      ) : null}
      {/* Compact Header Bar */}
      {!hideHeader && (
        <div className="h-8 px-3 border-b border-[#1E2434] flex items-center justify-between shrink-0">
          <span className="text-[11px] font-medium text-[#8B97B4] font-mono tabular-nums">
            {layers.length} layers
            {selectedLayerIds.length > 1 ? ` · ${selectedLayerIds.length} selected` : ''}
          </span>
          <StudioTooltip content="Reset to default scene" side="left">
            <button
              type="button"
              aria-label="Reset to default scene"
              onClick={resetToDefaultComposition}
              className="h-6 w-6 rounded flex items-center justify-center text-[#7D89A6] hover:text-white hover:bg-[#1A1F2E] cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </StudioTooltip>
        </div>
      )}

      {/* Scrollable Fixed-Height Layer Rows */}
      <div
        className="flex-1 overflow-y-auto studio-scroll py-1"
        onDragLeave={() => setDropHint(null)}
      >
        {visibleTreeRows.map((layer) => {
          const isSelected = selectedLayerIds.includes(layer.id);
          const isIsolated = isolatedGroupId === layer.id;
          const isCollapsed = Boolean(collapsedGroups[layer.id]);
          const isDropTarget = dropHint?.targetId === layer.id;

          return (
            <div
              key={layer.id}
              draggable={editingId !== layer.id}
              onDragStart={(e) => {
                setDragSourceId(layer.id);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', layer.id);
              }}
              onDragOver={(e) => handleDragOverRow(e, layer)}
              onDrop={(e) => handleDropRow(e, layer)}
              onDragEnd={() => {
                setDragSourceId(null);
                setDropHint(null);
              }}
              onClick={(e) => {
                if (e.shiftKey) toggleLayerSelection(layer.id);
                else setSelectedLayerId(layer.id);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                if (!selectedLayerIds.includes(layer.id)) {
                  setSelectedLayerId(layer.id);
                }
                openContextMenu(e.clientX, e.clientY, layer.id);
              }}
              style={{ paddingLeft: `${8 + layer.depth * 20}px` }}
              className={`relative h-10 pr-2 flex items-center gap-1.5 border-b border-[#181D2A] cursor-pointer transition-colors ${
                isSelected
                  ? 'bg-[#1D2844] text-white'
                  : isIsolated
                    ? 'bg-[#182138] text-[#93C5FD]'
                    : 'bg-transparent text-[#D5DDF0] hover:bg-[#171C29]'
              } ${
                isDropTarget && dropHint?.zone === 'inside'
                  ? 'ring-1 ring-inset ring-[#4F7CFF] bg-[#1E2B4B]'
                  : isIsolated
                    ? 'ring-1 ring-inset ring-[#4F7CFF]/60'
                    : ''
              }`}
            >
              {/* Subtle hierarchical vertical tree guide lines */}
              {layer.depth > 0 &&
                Array.from({ length: layer.depth }).map((_, levelIdx) => (
                  <span
                    key={levelIdx}
                    aria-hidden="true"
                    style={{ left: `${10 + levelIdx * 20}px` }}
                    className="pointer-events-none absolute top-0 bottom-0 w-px bg-[#252E44]"
                  />
                ))}

              {/* Drag drop insertion line */}
              {isDropTarget && dropHint?.zone === 'above' && (
                <div className="pointer-events-none absolute top-0 left-2 right-2 h-0.5 bg-[#4F7CFF] z-10" />
              )}
              {isDropTarget && dropHint?.zone === 'below' && (
                <div className="pointer-events-none absolute bottom-0 left-2 right-2 h-0.5 bg-[#4F7CFF] z-10" />
              )}

              {/* Eye Visibility */}
              <StudioTooltip content={layer.visible ? 'Hide layer' : 'Show layer'} side="top">
                <button
                  type="button"
                  aria-label={layer.visible ? 'Hide layer' : 'Show layer'}
                  onClick={(e) => {
                    e.stopPropagation();
                    void dispatchCommand(
                      { type: 'toggle_layer_visibility', layerId: layer.id },
                      'ui'
                    );
                  }}
                  className="w-5 h-5 rounded flex items-center justify-center text-[#7D89A6] hover:text-white cursor-pointer shrink-0"
                >
                  {layer.visible ? (
                    <Eye className="w-3.5 h-3.5" />
                  ) : (
                    <EyeOff className="w-3.5 h-3.5 opacity-40" />
                  )}
                </button>
              </StudioTooltip>

              {/* Lock */}
              <StudioTooltip content={layer.locked ? 'Unlock layer' : 'Lock layer'} side="top">
                <button
                  type="button"
                  aria-label={layer.locked ? 'Unlock layer' : 'Lock layer'}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleLayerLock(layer.id);
                  }}
                  className={`w-5 h-5 rounded flex items-center justify-center cursor-pointer shrink-0 ${
                    layer.locked ? 'text-[#F59E0B]' : 'text-[#4B5670] hover:text-[#B8C2D8]'
                  }`}
                >
                  {layer.locked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                </button>
              </StudioTooltip>

              {/* Group Expand/Collapse Chevron */}
              {layer.isGroup ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleGroupCollapse(layer.id);
                  }}
                  className="w-4 h-4 flex items-center justify-center text-[#8B97B4] hover:text-white shrink-0 cursor-pointer"
                >
                  {isCollapsed ? (
                    <ChevronRight className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </button>
              ) : null}

              {/* Live 28x28 Mini Thumbnail or Group Folder Icon */}
              {layer.isGroup ? (
                <StudioTooltip
                  content={
                    isIsolated
                      ? 'Double-click to exit group isolation'
                      : 'Double-click to isolate group'
                  }
                  side="top"
                >
                  <div
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (layer.childIds.length > 0) {
                        setIsolatedGroupId(isIsolated ? null : layer.id);
                      }
                    }}
                    className={`w-7 h-7 rounded-sm border flex items-center justify-center shrink-0 ${
                      isIsolated
                        ? 'bg-[#1E3A5F] border-[#4F7CFF] text-[#93C5FD]'
                        : 'bg-[#161C2B] border-[#2A334B] text-[#60A5FA]'
                    }`}
                  >
                    {isCollapsed ? (
                      <Folder className="w-3.5 h-3.5" />
                    ) : (
                      <FolderOpen className="w-3.5 h-3.5" />
                    )}
                  </div>
                </StudioTooltip>
              ) : (
                <LayerThumbnail
                  layer={layer}
                  thumbDefIds={thumbDefIds}
                  artboardWidth={artboard.width}
                  artboardHeight={artboard.height}
                  bbox={layerBBoxes[layer.id]}
                />
              )}

              {/* Layer Name (Double-click to rename) */}
              <div className="flex-1 min-w-0">
                {editingId === layer.id ? (
                  <input
                    autoFocus
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    onBlur={() => commitRename(layer.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitRename(layer.id);
                      if (e.key === 'Escape') setEditingId(null);
                    }}
                    onClick={(e) => e.stopPropagation()}
                    className="w-full h-6 px-1.5 text-xs bg-[#0B0D12] border border-[#4F7CFF] rounded text-white focus:outline-none"
                  />
                ) : (
                  <div
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      setEditingId(layer.id);
                      setEditValue(layer.name);
                    }}
                    className={`text-xs font-medium truncate ${
                      layer.visible ? '' : 'opacity-45 line-through'
                    }`}
                  >
                    {layer.name}
                  </div>
                )}

                {/* STRICT MODE ISOLATION: Show motion badge ONLY in Motion Studio */}
                {mode === 'motion' && layer.motion.enabled && layer.motion.preset !== 'none' && (
                  <div className="text-[10px] font-mono text-[#60A5FA] leading-none mt-0.5 truncate">
                    {layer.motion.preset}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {visibleTreeRows.length === 0 && (
          <div className="py-10 text-center text-xs text-[#6F7C9B]">No layers</div>
        )}
      </div>

      {/* Fixed Photoshop / Illustrator Style Bottom Action Footer */}
      <div className="h-10 shrink-0 border-t border-[#242B3D] bg-[#0F121A] px-2 flex items-center justify-between gap-1">
        <div className="flex items-center gap-1">
          <StudioTooltip content="Add new shape layer" side="top">
            <Button
              variant="ghost"
              size="xs"
              onClick={handleAddLayer}
              className="px-2"
            >
              <Plus className="w-3.5 h-3.5" />
              New
            </Button>
          </StudioTooltip>
          <StudioTooltip
            content={canUngroup ? 'Ungroup selected' : canGroup ? 'Group selected' : 'Wrap in group'}
            shortcut={canUngroup ? STUDIO_SHORTCUTS.ungroup() : STUDIO_SHORTCUTS.group()}
            side="top"
          >
            <Button
              variant="ghost"
              size="xs"
              disabled={!hasSelection}
              onClick={handleGroupOrUngroup}
              className="px-2"
            >
              {canUngroup ? <Ungroup className="w-3.5 h-3.5" /> : <Group className="w-3.5 h-3.5" />}
              {canUngroup ? 'Ungroup' : 'Group'}
            </Button>
          </StudioTooltip>
        </div>

        <div className="flex items-center gap-0.5">
          <StudioTooltip content="Duplicate layer" shortcut={STUDIO_SHORTCUTS.duplicate()} side="top">
            <button
              type="button"
              aria-label="Duplicate layer"
              disabled={!hasSelection}
              onClick={() => void handleDuplicate()}
              className="h-7 w-7 rounded flex items-center justify-center text-[#9BA6C0] hover:text-white hover:bg-[#1A1F2E] disabled:opacity-35 cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
          <StudioTooltip content="Delete layer" shortcut={STUDIO_SHORTCUTS.delete()} side="top">
            <button
              type="button"
              aria-label="Delete layer"
              disabled={!anyUnlockedSelected}
              onClick={() => void handleDelete()}
              className="h-7 w-7 rounded flex items-center justify-center text-[#9BA6C0] hover:text-[#F87171] hover:bg-[#2A161D] disabled:opacity-35 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </StudioTooltip>
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
 * 2. MY KIT TAB (Private Reusable SVG Components synced with workspace/my-kit/)
 *    Shared 1-to-1 between the Studio UI and MCP tools (save_to_kit / list_kit / insert_from_kit)
 * ========================================================================== */
interface KitComponentItem {
  id: string;
  name: string;
  category: string;
  tags: string[];
  svg: string;
  updatedAt: string;
  storageSource: 'disk' | 'local';
}

const KitPreviewImage: React.FC<{ svg: string; alt: string }> = ({ svg, alt }) => {
  const [failed, setFailed] = useState(false);

  const dataUrl = useMemo(() => {
    const trimmed = svg.trim();
    const wrapped = /^<svg\b/i.test(trimmed)
      ? trimmed
      : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5334 3000">${trimmed}</svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(wrapped)}`;
  }, [svg]);

  if (failed) {
    return (
      <div className="w-full h-full flex items-center justify-center text-[#5F6B85]">
        <ImageOff className="w-4 h-4" />
      </div>
    );
  }

  return (
    <img
      src={dataUrl}
      alt={alt}
      loading="lazy"
      onError={() => setFailed(true)}
      className="w-full h-full object-contain pointer-events-none"
    />
  );
};

function extractInnerSvgFromMarkup(rawSvg: string): {
  innerSvg: string;
  defsSvg?: string;
  viewBox?: { x: number; y: number; width: number; height: number };
} {
  const clean = sanitizeSvgMarkup(rawSvg);
  const parser = new DOMParser();
  const doc = parser.parseFromString(clean, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg') {
    return { innerSvg: clean };
  }

  let viewBox: { x: number; y: number; width: number; height: number } | undefined;
  const vb = root.getAttribute('viewBox');
  if (vb) {
    const parts = vb.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      viewBox = { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
    }
  }

  const serializer = new XMLSerializer();
  const defsParts: string[] = [];
  const bodyParts: string[] = [];
  for (const child of Array.from(root.children)) {
    if (child.tagName.toLowerCase() === 'defs') {
      for (const defChild of Array.from(child.children)) {
        defsParts.push(serializer.serializeToString(defChild));
      }
    } else {
      bodyParts.push(serializer.serializeToString(child));
    }
  }

  return {
    innerSvg: bodyParts.join(''),
    defsSvg: defsParts.length > 0 ? defsParts.join('') : undefined,
    viewBox,
  };
}

export const MyKitTab: React.FC = () => {
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const svgString = useStudioStore((s) => s.document.svgString);
  const artboard = useStudioStore((s) => s.document.artboard);
  const layers = useStudioStore((s) => s.layers);
  const selectedLayerId = useStudioStore((s) => s.selectedLayerId);
  const layerBBoxes = useStudioStore((s) => s.layerBBoxes);
  const localAssets = useStudioStore((s) => s.libraryAssets);
  const importSvgFileToLibrary = useStudioStore((s) => s.importSvgFileToLibrary);
  const deleteLibraryAsset = useStudioStore((s) => s.deleteLibraryAsset);

  const [diskItems, setDiskItems] = useState<KitComponentItem[]>([]);
  const [apiAvailable, setApiAvailable] = useState<boolean>(true);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const selectedLayer = useMemo(
    () => layers.find((l) => l.id === selectedLayerId) ?? null,
    [layers, selectedLayerId]
  );

  const fetchDiskKit = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/kit', { cache: 'no-store' });
      if (!res.ok) throw new Error('Kit API unavailable');
      const json = (await res.json()) as {
        ok?: boolean;
        items?: Array<{
          id: string;
          name: string;
          category?: string;
          tags?: string[];
          svg: string;
          updatedAt?: string;
        }>;
      };
      if (json.ok && Array.isArray(json.items)) {
        setApiAvailable(true);
        setDiskItems(
          json.items.map((item) => ({
            id: item.id,
            name: item.name,
            category: item.category || 'general',
            tags: item.tags || [],
            svg: item.svg,
            updatedAt: item.updatedAt || new Date().toISOString(),
            storageSource: 'disk',
          }))
        );
      } else {
        setApiAvailable(false);
      }
    } catch {
      setApiAvailable(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchDiskKit();
    const onKitUpdated = () => {
      void fetchDiskKit();
    };
    window.addEventListener('vm:kit-updated', onKitUpdated);
    return () => window.removeEventListener('vm:kit-updated', onKitUpdated);
  }, [fetchDiskKit]);

  const items: KitComponentItem[] = useMemo(() => {
    if (apiAvailable) return diskItems;
    return localAssets.map((a) => ({
      id: a.id,
      name: a.name,
      category: a.source === 'ai' ? 'ai' : 'local',
      tags: a.tags,
      svg: a.svg,
      updatedAt: new Date(a.createdAt).toISOString(),
      storageSource: 'local',
    }));
  }, [apiAvailable, diskItems, localAssets]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        item.tags.some((t) => t.toLowerCase().includes(q))
    );
  }, [items, query]);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 2600);
  };

  const handleSaveSelectedToKit = async () => {
    if (!selectedLayer) return;
    const details = getLayerSvgDetails(svgString, selectedLayer.id);
    if (!details) return;

    setSaving(true);
    setError(null);
    try {
      const defs = extractDefsMarkup(svgString);
      const bbox = layerBBoxes[selectedLayer.id];
      const pad = bbox ? Math.max(24, Math.round(Math.max(bbox.width, bbox.height) * 0.08)) : 0;
      const vb =
        bbox && bbox.width > 1 && bbox.height > 1
          ? `${Math.round(bbox.x - pad)} ${Math.round(bbox.y - pad)} ${Math.round(bbox.width + pad * 2)} ${Math.round(bbox.height + pad * 2)}`
          : `0 0 ${artboard.width} ${artboard.height}`;

      const standaloneSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}">${defs}${details.outerSvg}</svg>`;
      const kitId = sanitizeLayerId(selectedLayer.id).toLowerCase();

      if (apiAvailable) {
        const res = await fetch('/api/kit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: kitId,
            name: selectedLayer.name,
            category: selectedLayer.isGroup ? 'group' : 'component',
            tags: ['kit', 'original'],
            svg: standaloneSvg,
          }),
        });
        if (!res.ok) throw new Error('Failed to save to workspace/my-kit');
        await fetchDiskKit();
      } else {
        await importSvgFileToLibrary(selectedLayer.name, standaloneSvg, 'user');
      }
      flashNotice(`Saved "${selectedLayer.name}" to My Kit`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleUploadSvgToKit = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    const text = await file.text();
    if (!text.includes('<svg')) {
      setError('Invalid SVG file');
      e.target.value = '';
      return;
    }

    const cleanName = file.name.replace(/\.svg$/i, '').trim() || 'Uploaded Component';
    try {
      if (apiAvailable) {
        const res = await fetch('/api/kit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: sanitizeLayerId(cleanName).toLowerCase(),
            name: cleanName,
            category: 'imported',
            tags: ['svg', 'imported'],
            svg: sanitizeSvgMarkup(text),
          }),
        });
        if (!res.ok) throw new Error('Failed to upload SVG into workspace/my-kit');
        await fetchDiskKit();
      } else {
        await importSvgFileToLibrary(cleanName, text, 'user');
      }
      flashNotice(`Added "${cleanName}" to My Kit`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      e.target.value = '';
    }
  };

  const handleInsertKitItem = async (item: KitComponentItem) => {
    setError(null);
    if (item.storageSource === 'local') {
      await dispatchCommand({ type: 'insert_library_asset', assetId: item.id }, 'ui');
      return;
    }

    const parsed = extractInnerSvgFromMarkup(item.svg);
    const existingIds = new Set(layers.map((l) => l.id));
    const baseId = sanitizeLayerId(item.name || item.id);
    let targetId = baseId;
    let suffix = 2;
    while (existingIds.has(targetId)) {
      targetId = `${baseId}_${suffix++}`;
    }

    // If component has a small custom viewBox (not artboard coordinates), center & scale cleanly onto artboard
    let innerSvg = parsed.innerSvg;
    let originX = artboard.width / 2;
    let originY = artboard.height / 2;
    if (parsed.viewBox) {
      const vb = parsed.viewBox;
      const looksArtboardSized =
        vb.width >= artboard.width * 0.45 || vb.height >= artboard.height * 0.45;
      if (!looksArtboardSized) {
        const targetSize = Math.min(artboard.width, artboard.height) * 0.34;
        const scale = Math.round((targetSize / Math.max(vb.width, vb.height)) * 10000) / 10000;
        const tx = Math.round((artboard.width / 2 - (vb.width * scale) / 2 - vb.x * scale) * 10) / 10;
        const ty = Math.round((artboard.height / 2 - (vb.height * scale) / 2 - vb.y * scale) * 10) / 10;
        innerSvg = `<g data-vm-internal="true" transform="translate(${tx} ${ty}) scale(${scale})">${parsed.innerSvg}</g>`;
      } else {
        originX = Math.round(vb.x + vb.width / 2);
        originY = Math.round(vb.y + vb.height / 2);
      }
    }

    await dispatchCommand(
      {
        type: 'upsert_layer',
        id: targetId,
        name: item.name,
        innerSvg,
        defsSvg: parsed.defsSvg,
        transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, originX, originY },
      },
      'ui'
    );
  };

  const handleDeleteKitItem = async (item: KitComponentItem) => {
    setError(null);
    try {
      if (item.storageSource === 'disk') {
        const res = await fetch(`/api/kit/${encodeURIComponent(item.id)}`, {
          method: 'DELETE',
        });
        if (!res.ok) throw new Error('Delete failed');
        await fetchDiskKit();
      } else {
        await deleteLibraryAsset(item.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Top Controls: Search, Refresh, Upload SVG, Save Selected */}
      <div className="p-2.5 border-b border-[#1E2434] flex flex-col gap-2 shrink-0">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-[#6F7C9B] absolute left-2.5 top-2.5" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter My Kit..."
              className="pl-8"
            />
          </div>
          <StudioTooltip content="Refresh workspace/my-kit/" side="bottom">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label="Refresh My Kit"
              onClick={() => void fetchDiskKit()}
              className="px-2"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </Button>
          </StudioTooltip>
          <StudioTooltip content="Upload local .svg into My Kit" side="bottom">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label="Upload SVG to My Kit"
              onClick={() => fileInputRef.current?.click()}
              className="px-2"
            >
              <Upload className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>
          <input
            ref={fileInputRef}
            type="file"
            accept=".svg,image/svg+xml"
            className="hidden"
            onChange={handleUploadSvgToKit}
          />
        </div>

        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={!selectedLayer || saving}
          onClick={() => void handleSaveSelectedToKit()}
          className="w-full justify-center"
        >
          <BookmarkPlus className="w-3.5 h-3.5 text-[#4F7CFF]" />
          {saving
            ? 'Saving...'
            : selectedLayer
              ? `Save "${selectedLayer.name}" to Kit`
              : 'Select a layer to save'}
        </Button>

        <div className="flex items-center justify-between text-[10px] font-mono text-[#6F7C9B]">
          <span>{apiAvailable ? 'workspace/my-kit/' : 'Browser Storage'}</span>
          <span className="tabular-nums">{items.length} item{items.length === 1 ? '' : 's'}</span>
        </div>
      </div>

      {/* Scrollable Reusable Components Grid */}
      <div className="flex-1 overflow-y-auto studio-scroll p-2.5">
        {error && (
          <div className="mb-2 text-[11px] text-[#FCA5A5] bg-[#2A161D] border border-[#5B2331] rounded px-2.5 py-1.5">
            {error}
          </div>
        )}
        {notice && (
          <div className="mb-2 text-[11px] text-[#93C5FD] bg-[#162038] border border-[#24355C] rounded px-2.5 py-1.5">
            {notice}
          </div>
        )}

        {loading && items.length === 0 ? (
          <div className="grid grid-cols-2 gap-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <div
                key={i}
                className="h-24 rounded-md bg-[#151924] border border-[#1E2434] animate-pulse"
              />
            ))}
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="py-10 px-3 text-center flex flex-col items-center gap-2 text-[#6F7C9B]">
            <Package className="w-6 h-6 opacity-50" />
            <div className="text-xs font-medium text-[#9BA6C0]">
              {items.length === 0 ? 'Your private kit is empty' : 'No matching components'}
            </div>
            <div className="text-[11px] leading-relaxed">
              Save any selected layer or upload original .svg components to reuse across projects and MCP sessions.
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {filteredItems.map((item) => (
              <div
                key={item.id}
                className="group relative rounded-md bg-[#151924] border border-[#242B3D] hover:border-[#4F7CFF] p-1.5 flex flex-col gap-1 transition-colors"
              >
                <StudioTooltip content={`Insert "${item.name}" onto canvas`} side="top">
                  <button
                    type="button"
                    onClick={() => void handleInsertKitItem(item)}
                    className="w-full h-16 rounded studio-checkerboard border border-[#242B3D] flex items-center justify-center p-1.5 overflow-hidden cursor-pointer"
                  >
                    <KitPreviewImage svg={item.svg} alt={item.name} />
                  </button>
                </StudioTooltip>
                <div className="flex items-center justify-between gap-1 px-0.5">
                  <span className="text-[11px] text-[#D5DDF0] truncate">{item.name}</span>
                  <span className="text-[9px] font-mono uppercase text-[#6F7C9B] shrink-0">
                    {item.category}
                  </span>
                </div>
                <StudioTooltip content="Delete from My Kit" side="top">
                  <button
                    type="button"
                    aria-label={`Delete ${item.name}`}
                    onClick={() => void handleDeleteKitItem(item)}
                    className="hidden group-hover:flex absolute top-2 right-2 w-5 h-5 rounded bg-[#12151E]/90 border border-[#2A334B] items-center justify-center text-[#8B97B4] hover:text-[#F87171] cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </StudioTooltip>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
 * 3. BACKDROPS TAB (Instant Live Procedural Backdrops — No Apply Button)
 * ========================================================================== */
export const BackdropsTab: React.FC = () => {
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const savedBackdrop = useStudioStore((s) => s.document.backdropGenerator);

  const [selectedGen, setSelectedGen] = useState<GeneratorId>(
    (savedBackdrop?.generatorId as GeneratorId) || 'isometric-grid'
  );
  const [seed, setSeed] = useState(savedBackdrop?.seed ?? 42);
  const [density, setDensity] = useState(savedBackdrop?.density ?? 5);
  const [angle, setAngle] = useState(savedBackdrop?.angle ?? 135);
  const [paletteIdx, setPaletteIdx] = useState<number>(() => {
    if (!savedBackdrop?.palette) return 0;
    const match = STUDIO_PALETTES.findIndex(
      (p) =>
        p.bg.toUpperCase() === savedBackdrop.palette.bg.toUpperCase() &&
        p.primary.toUpperCase() === savedBackdrop.palette.primary.toUpperCase()
    );
    return match >= 0 ? match : -1;
  });
  const [customPalette, setCustomPalette] = useState(() =>
    savedBackdrop?.palette
      ? { id: 'custom', name: 'Custom', ...savedBackdrop.palette }
      : STUDIO_PALETTES[0]
  );

  // Keep Backdrops UI controls synced whenever user Undoes / Redoes
  useEffect(() => {
    if (!savedBackdrop) return;
    setSelectedGen((savedBackdrop.generatorId as GeneratorId) || 'isometric-grid');
    setSeed(savedBackdrop.seed);
    setDensity(savedBackdrop.density);
    setAngle(savedBackdrop.angle);
    if (savedBackdrop.palette) {
      const match = STUDIO_PALETTES.findIndex(
        (p) =>
          p.bg.toUpperCase() === savedBackdrop.palette.bg.toUpperCase() &&
          p.primary.toUpperCase() === savedBackdrop.palette.primary.toUpperCase() &&
          p.secondary.toUpperCase() === savedBackdrop.palette.secondary.toUpperCase() &&
          p.accent.toUpperCase() === savedBackdrop.palette.accent.toUpperCase()
      );
      setPaletteIdx(match);
      setCustomPalette({ id: 'custom', name: 'Custom', ...savedBackdrop.palette });
    }
  }, [savedBackdrop]);

  const applyLive = (
    overrides?: {
      generatorId?: GeneratorId;
      seed?: number;
      density?: number;
      angle?: number;
      palette?: { bg: string; primary: string; secondary: string; accent: string };
    },
    coalesceKey?: string
  ) => {
    const nextGen = overrides?.generatorId ?? selectedGen;
    const nextSeed = overrides?.seed ?? seed;
    const nextDensity = overrides?.density ?? density;
    const nextAngle = overrides?.angle ?? angle;
    const nextPal = overrides?.palette ?? customPalette;

    void dispatchCommand(
      {
        type: 'apply_generator',
        generatorId: nextGen,
        seed: nextSeed,
        density: nextDensity,
        angle: nextAngle,
        palette: {
          bg: nextPal.bg,
          primary: nextPal.primary,
          secondary: nextPal.secondary,
          accent: nextPal.accent,
        },
      },
      'ui',
      coalesceKey ? { coalesceKey } : undefined
    );
  };

  const handleSelectGenerator = (id: GeneratorId) => {
    setSelectedGen(id);
    applyLive({ generatorId: id });
  };

  const handleSelectPalette = (idx: number) => {
    const pal = STUDIO_PALETTES[idx];
    setPaletteIdx(idx);
    setCustomPalette(pal);
    applyLive({ palette: pal });
  };

  const handleUpdateSwatch = (key: 'bg' | 'primary' | 'secondary' | 'accent', toHex: string) => {
    const nextPal = { ...customPalette, [key]: toHex.toUpperCase() };
    setPaletteIdx(-1);
    setCustomPalette(nextPal);
    applyLive({ palette: nextPal }, `backdrop:swatch:${key}`);
  };

  return (
    <div className="flex-1 overflow-y-auto studio-scroll p-3 flex flex-col gap-3.5">
      {/* Compact 2-Column Backdrop Grid (Instant Live Update) */}
      <div className="grid grid-cols-2 gap-1.5">
        {(Object.keys(PROCEDURAL_GENERATORS) as GeneratorId[]).map((id) => {
          const gen = PROCEDURAL_GENERATORS[id];
          const active = selectedGen === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => handleSelectGenerator(id)}
              className={`h-10 px-2.5 rounded-md border text-xs font-medium text-left truncate transition-colors cursor-pointer ${
                active
                  ? 'bg-[#1A2236] border-[#4F7CFF] text-white'
                  : 'bg-[#151924] border-[#242B3D] text-[#C5CFE4] hover:border-[#343E59]'
              }`}
            >
              {gen.name}
            </button>
          );
        })}
      </div>

      {/* Seed & Complexity */}
      <div className="flex flex-col gap-2.5 pt-2 border-t border-[#1E2434]">
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-[#7D89A6] w-10 shrink-0">Seed</span>
          <Input
            type="number"
            value={seed}
            onChange={(e) => {
              const next = Math.max(1, parseInt(e.target.value, 10) || 1);
              setSeed(next);
              applyLive({ seed: next }, 'backdrop:seed');
            }}
            className="font-mono tabular-nums"
          />
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              const next = Math.floor(Math.random() * 9999) + 1;
              setSeed(next);
              applyLive({ seed: next });
            }}
          >
            Shuffle
          </Button>
        </div>

        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[#7D89A6]">Density</span>
            <span className="font-mono tabular-nums text-[#E6ECF8]">{density}</span>
          </div>
          <input
            type="range"
            min={1}
            max={10}
            step={1}
            value={density}
            onChange={(e) => {
              const next = Number(e.target.value);
              setDensity(next);
              applyLive({ density: next }, 'backdrop:density');
            }}
            className="studio-range w-full"
          />
        </div>

        {selectedGen === 'clean-gradient' && (
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-[#7D89A6]">Angle</span>
              <span className="font-mono tabular-nums text-[#E6ECF8]">{angle}°</span>
            </div>
            <input
              type="range"
              min={0}
              max={360}
              step={5}
              value={angle}
              onChange={(e) => {
                const next = Number(e.target.value);
                setAngle(next);
                applyLive({ angle: next }, 'backdrop:angle');
              }}
              className="studio-range w-full"
            />
          </div>
        )}
      </div>

      {/* Compact Palette Picker */}
      <div className="flex flex-col gap-1.5 pt-2 border-t border-[#1E2434]">
        <span className="text-[11px] text-[#7D89A6]">Palette</span>
        <div className="flex flex-col gap-1">
          {STUDIO_PALETTES.map((pal, idx) => (
            <button
              key={pal.id}
              type="button"
              onClick={() => handleSelectPalette(idx)}
              className={`h-8 flex items-center justify-between px-2.5 rounded-md border text-xs transition-colors cursor-pointer ${
                paletteIdx === idx
                  ? 'bg-[#1A2236] border-[#4F7CFF] text-white'
                  : 'bg-[#151924] border-[#242B3D] text-[#B8C2D8] hover:border-[#343E59]'
              }`}
            >
              <span className="truncate">{pal.name}</span>
              <span className="flex items-center gap-1 shrink-0">
                {[pal.bg, pal.primary, pal.secondary, pal.accent].map((c, i) => (
                  <span
                    key={i}
                    className="w-3 h-3 rounded-xs border border-white/15"
                    style={{ backgroundColor: c }}
                  />
                ))}
              </span>
            </button>
          ))}
        </div>

        <div className="grid grid-cols-4 gap-1.5 pt-1">
          {(['bg', 'primary', 'secondary', 'accent'] as const).map((key) => (
            <ColorSwatchPicker
              key={key}
              compact
              label={key}
              color={customPalette[key]}
              onChange={(_from, to) => handleUpdateSwatch(key, to)}
            />
          ))}
        </div>
      </div>
    </div>
  );
};

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  Globe,
  Group,
  ImageOff,
  Layers,
  Lock,
  Palette,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Ungroup,
  Unlock,
  Upload,
} from 'lucide-react';
import {
  defaultOnlineGalleryAdapter,
  normalizePreviewSvgColor,
} from '../../adapters/onlineGalleryAdapter';
import { ColorSwatchPicker } from '../../components/ui/ColorSwatchPicker';
import { Button, Input, StudioTooltip } from '../../components/ui/Primitives';
import { extractDefsMarkup } from '../../core/document/svgEngine';
import {
  GeneratorId,
  PROCEDURAL_GENERATORS,
  STUDIO_PALETTES,
} from '../../core/generators/proceduralRegistry';
import { OnlineAssetResult, VectorLayerMeta } from '../../core/types';
import { LeftPanelTab, useStudioStore } from '../../store/useStudioStore';

const QUICK_GALLERY_TOPICS = ['rocket', 'planet', 'diamond', 'chart', 'leaf', 'cpu', 'star', 'wave'];

export const LeftPanel: React.FC = () => {
  const leftTab = useStudioStore((s) => s.leftTab);
  const setLeftTab = useStudioStore((s) => s.setLeftTab);

  const tabs: Array<{ id: LeftPanelTab; label: string; icon: React.ReactNode }> = [
    { id: 'layers', label: 'Layers', icon: <Layers className="w-3.5 h-3.5" /> },
    { id: 'gallery', label: 'Gallery', icon: <Globe className="w-3.5 h-3.5" /> },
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
        {leftTab === 'gallery' && <GalleryTab />}
        {leftTab === 'backdrops' && <BackdropsTab />}
      </div>
    </aside>
  );
};

/* ============================================================================
 * LIVE 28×28px LAYER THUMBNAIL (Auto-framed to measured live SVG bounding box)
 * ========================================================================== */
const LayerThumbnail: React.FC<{
  layer: VectorLayerMeta;
  defsMarkup: string;
  artboardWidth: number;
  artboardHeight: number;
  bbox?: { x: number; y: number; width: number; height: number };
}> = React.memo(({ layer, defsMarkup, artboardWidth, artboardHeight, bbox }) => {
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
    () => `${defsMarkup}${layer.thumbnailMarkup}`,
    [defsMarkup, layer.thumbnailMarkup]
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
const LayersTab: React.FC = () => {
  const layers = useStudioStore((s) => s.layers);
  const svgString = useStudioStore((s) => s.document.svgString);
  const artboard = useStudioStore((s) => s.document.artboard);
  const mode = useStudioStore((s) => s.mode);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const setSelectedLayerId = useStudioStore((s) => s.setSelectedLayerId);
  const toggleLayerSelection = useStudioStore((s) => s.toggleLayerSelection);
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
    const cx = Math.round(artboard.width / 2);
    const cy = Math.round(artboard.height / 2);
    const r = Math.round(Math.min(artboard.width, artboard.height) * 0.08);
    const id = `Layer_Shape_${layers.length + 1}`;
    void dispatchCommand(
      {
        type: 'upsert_layer',
        id,
        name: `Shape ${layers.length + 1}`,
        innerSvg: `<rect x="${cx - r}" y="${cy - r}" width="${r * 2}" height="${r * 2}" rx="${Math.round(r * 0.18)}" fill="#4F7CFF" />`,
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
      {/* Compact Header Bar */}
      <div className="h-8 px-3 border-b border-[#1E2434] flex items-center justify-between shrink-0">
        <span className="text-[11px] font-medium text-[#8B97B4] font-mono tabular-nums">
          {layers.length} layers{selectedLayerIds.length > 1 ? ` · ${selectedLayerIds.length} selected` : ''}
        </span>
        <StudioTooltip content="Reset to default scene" side="right">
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

      {/* Scrollable Fixed-Height Layer Rows */}
      <div
        className="flex-1 overflow-y-auto studio-scroll py-1"
        onDragLeave={() => setDropHint(null)}
      >
        {visibleTreeRows.map((layer) => {
          const isSelected = selectedLayerIds.includes(layer.id);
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
              style={{ paddingLeft: `${8 + layer.depth * 14}px` }}
              className={`relative h-10 pr-2 flex items-center gap-1.5 border-b border-[#181D2A] cursor-pointer transition-colors ${
                isSelected
                  ? 'bg-[#1D2844] text-white'
                  : 'bg-transparent text-[#D5DDF0] hover:bg-[#171C29]'
              } ${
                isDropTarget && dropHint?.zone === 'inside'
                  ? 'ring-1 ring-inset ring-[#4F7CFF] bg-[#1E2B4B]'
                  : ''
              }`}
            >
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
                <div className="w-7 h-7 rounded-sm bg-[#161C2B] border border-[#2A334B] flex items-center justify-center shrink-0 text-[#60A5FA]">
                  {isCollapsed ? (
                    <Folder className="w-3.5 h-3.5" />
                  ) : (
                    <FolderOpen className="w-3.5 h-3.5" />
                  )}
                </div>
              ) : (
                <LayerThumbnail
                  layer={layer}
                  defsMarkup={defsMarkup}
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

              {/* Compact Color Dots */}
              {layer.colors.length > 0 && (
                <div className="flex items-center gap-0.5 shrink-0">
                  {layer.colors.slice(0, 3).map((hex) => (
                    <span
                      key={hex}
                      className="w-2.5 h-2.5 rounded-xs border border-white/15"
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                </div>
              )}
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
            shortcut={canUngroup ? '⌘⇧G' : '⌘G'}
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
          <StudioTooltip content="Duplicate layer" shortcut="⌘D" side="top">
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
          <StudioTooltip content="Delete layer" shortcut="Del" side="top">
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
 * 2. GALLERY TAB (Live Flat + Color Vector Sets + Silent IndexedDB Cache)
 * ========================================================================== */
type GalleryFilter = 'all' | 'flat' | 'color' | 'cached';

const GalleryPreviewImage: React.FC<{ src: string; alt: string }> = ({ src, alt }) => {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center text-[#5F6B85] gap-1">
        <ImageOff className="w-4 h-4" />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      loading="lazy"
      onError={() => setFailed(true)}
      className="w-9 h-9 object-contain"
    />
  );
};

const GalleryTab: React.FC = () => {
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const cachedAssets = useStudioStore((s) => s.libraryAssets);
  const importSvgFileToLibrary = useStudioStore((s) => s.importSvgFileToLibrary);
  const deleteLibraryAsset = useStudioStore((s) => s.deleteLibraryAsset);

  const [query, setQuery] = useState('rocket');
  const [filter, setFilter] = useState<GalleryFilter>('all');
  const [results, setResults] = useState<OnlineAssetResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const cachedRefs = useMemo(
    () => new Set(cachedAssets.map((a) => a.sourceRef).filter(Boolean)),
    [cachedAssets]
  );

  const runSearch = async (term: string, activeFilter: GalleryFilter) => {
    if (activeFilter === 'cached') return;
    const trimmed = term.trim();
    if (!trimmed) return;
    setLoading(true);
    setError(null);
    try {
      const items = await defaultOnlineGalleryAdapter.search(trimmed, {
        limit: 30,
        kind: activeFilter === 'all' ? 'all' : activeFilter,
      });
      setResults(items);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Search unavailable');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (filter !== 'cached') {
      void runSearch(query, filter);
    }
  }, [filter]);

  const handleInsertOnline = async (item: OnlineAssetResult) => {
    setBusyId(item.id);
    setError(null);
    try {
      const res = await dispatchCommand(
        {
          type: 'download_online_asset',
          prefix: item.prefix,
          name: item.name,
          source: 'gallery',
          insertIntoCanvas: true,
        },
        'ui'
      );
      if (!res.ok) setError(res.error || 'Insert failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleLocalSvgImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    if (!text.includes('<svg')) {
      setError('Invalid SVG file');
      return;
    }
    const asset = await importSvgFileToLibrary(file.name, text, 'user');
    await dispatchCommand({ type: 'insert_library_asset', assetId: asset.id }, 'ui');
    e.target.value = '';
  };

  const filteredCached = useMemo(() => {
    const q = query.trim().toLowerCase();
    return cachedAssets.filter((a) => {
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [cachedAssets, query]);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Search & Filter Controls */}
      <div className="p-2.5 border-b border-[#1E2434] flex flex-col gap-2 shrink-0">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (filter === 'cached') setFilter('all');
            else void runSearch(query, filter);
          }}
          className="flex items-center gap-1.5"
        >
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-[#6F7C9B] absolute left-2.5 top-2.5" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search vectors..."
              className="pl-8"
            />
          </div>
          <StudioTooltip content="Import local .svg file" side="bottom">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label="Import local SVG"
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
            onChange={handleLocalSvgImport}
          />
        </form>

        {/* Category Filter Segmented Bar */}
        <div className="grid grid-cols-4 gap-1 p-0.5 bg-[#0B0D12] border border-[#242B3D] rounded-md">
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'color', label: 'Color' },
              { id: 'flat', label: 'Flat' },
              { id: 'cached', label: `Cached` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              className={`h-6 rounded text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                filter === f.id
                  ? 'bg-[#1D2842] text-white'
                  : 'text-[#7D89A6] hover:text-[#E6ECF8]'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {/* Quick Topic Buttons */}
        {filter !== 'cached' && (
          <div className="flex flex-wrap gap-1">
            {QUICK_GALLERY_TOPICS.map((topic) => (
              <button
                key={topic}
                type="button"
                onClick={() => {
                  setQuery(topic);
                  void runSearch(topic, filter);
                }}
                className={`px-2 py-0.5 rounded text-[11px] transition-colors cursor-pointer ${
                  query.toLowerCase() === topic
                    ? 'bg-[#4F7CFF]/20 text-[#93C5FD]'
                    : 'bg-[#151924] text-[#8B97B4] hover:text-white'
                }`}
              >
                {topic}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Scrollable Vector Grid */}
      <div className="flex-1 overflow-y-auto studio-scroll p-2.5">
        {error && (
          <div className="mb-2 text-[11px] text-[#FCA5A5] bg-[#2A161D] border border-[#5B2331] rounded px-2.5 py-1.5">
            {error}
          </div>
        )}

        {filter === 'cached' ? (
          filteredCached.length === 0 ? (
            <div className="py-10 text-center text-xs text-[#6F7C9B]">
              No cached assets yet
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-1.5">
              {filteredCached.map((asset) => {
                const previewSvg = normalizePreviewSvgColor(asset.svg, '#E2E8F0');
                const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(previewSvg)}`;
                return (
                  <div
                    key={asset.id}
                    className="group relative rounded-md bg-[#151924] border border-[#242B3D] hover:border-[#4F7CFF] p-1.5 flex flex-col items-center gap-1 transition-colors"
                  >
                    <StudioTooltip content={`Insert ${asset.name}`} side="top">
                      <button
                        type="button"
                        onClick={() =>
                          void dispatchCommand(
                            { type: 'insert_library_asset', assetId: asset.id },
                            'ui'
                          )
                        }
                        className="w-full h-14 rounded bg-[#0E1119] flex items-center justify-center p-1.5 cursor-pointer"
                      >
                        <GalleryPreviewImage src={dataUrl} alt={asset.name} />
                      </button>
                    </StudioTooltip>
                    <span className="text-[10px] text-[#B8C2D8] truncate w-full text-center">
                      {asset.name}
                    </span>
                    <StudioTooltip content="Remove from cache" side="top">
                      <button
                        type="button"
                        aria-label="Remove from cache"
                        onClick={() => void deleteLibraryAsset(asset.id)}
                        className="hidden group-hover:flex absolute top-1 right-1 w-5 h-5 rounded bg-[#12151E]/90 items-center justify-center text-[#8B97B4] hover:text-[#F87171] cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </StudioTooltip>
                  </div>
                );
              })}
            </div>
          )
        ) : loading ? (
          <div className="grid grid-cols-3 gap-1.5">
            {Array.from({ length: 12 }).map((_, i) => (
              <div
                key={i}
                className="h-20 rounded-md bg-[#151924] border border-[#1E2434] animate-pulse"
              />
            ))}
          </div>
        ) : results.length === 0 ? (
          <div className="py-10 text-center text-xs text-[#6F7C9B]">No vectors found</div>
        ) : (
          <div className="grid grid-cols-3 gap-1.5">
            {results.map((item) => {
              const isBusy = busyId === item.id;
              const isCached = cachedRefs.has(item.id);
              return (
                <StudioTooltip
                  key={item.id}
                  content={`${item.title} (${item.collection}) · Click to insert`}
                  side="top"
                >
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleInsertOnline(item)}
                    className="relative rounded-md bg-[#151924] border border-[#242B3D] hover:border-[#4F7CFF] hover:bg-[#1A2133] p-1.5 flex flex-col items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {isCached && (
                      <span className="absolute top-1 right-1 w-3.5 h-3.5 rounded-full bg-[#0F291E] text-[#34D399] flex items-center justify-center">
                        <Check className="w-2.5 h-2.5" />
                      </span>
                    )}
                    <div className="w-full h-14 rounded bg-[#0E1119] flex items-center justify-center p-1.5">
                      <GalleryPreviewImage src={item.previewUrl} alt={item.title} />
                    </div>
                    <span className="text-[10px] text-[#C5CFE4] truncate w-full text-center">
                      {isBusy ? 'Adding...' : item.title}
                    </span>
                  </button>
                </StudioTooltip>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
 * 3. BACKDROPS TAB (Instant Live Procedural Backdrops — No Apply Button)
 * ========================================================================== */
const BackdropsTab: React.FC = () => {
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

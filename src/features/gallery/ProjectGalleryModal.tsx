import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  Download,
  FolderOpen,
  Layers,
  LayoutGrid,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { openSvgExportsFolder, saveSvgExportDirect } from '../../utils/unifiedBackup';
import { StudioTooltip } from '../../components/ui/Primitives';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../components/ui/shadcn/alert-dialog';
import { Button } from '../../components/ui/shadcn/button';
import { UnifiedBackupFooter } from '../../components/ui/UnifiedBackupFooter';
import { extractLayers } from '../../core/document/svgEngine';
import { exportCleanSvg, sanitizeExportBaseName } from '../../core/export/exportCleanSvg';
import { StudioDocument } from '../../core/types';
import { isDocumentEmpty } from '../../lib/utils';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../video/useWorkspaceStore';

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 15) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'Yesterday';
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

function buildThumbnailSvg(doc: StudioDocument): string {
  const raw = (doc.svgString || '').trim();
  if (!raw || !raw.includes('<svg')) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${doc.artboard.width} ${doc.artboard.height}"><rect width="${doc.artboard.width}" height="${doc.artboard.height}" fill="${doc.artboard.backgroundColor || '#0D1220'}"/></svg>`;
  }

  let svg = raw;
  if (!/\bxmlns\s*=/i.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return svg;
}

const SvgThumbnailPreview: React.FC<{ doc: StudioDocument }> = ({ doc }) => {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    const svgText = buildThumbnailSvg(doc);
    const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [doc]);

  const bgStyle: React.CSSProperties =
    doc.artboard.backgroundMode === 'transparent'
      ? {
          backgroundImage:
            'linear-gradient(45deg, #1A1F2E 25%, transparent 25%), linear-gradient(-45deg, #1A1F2E 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #1A1F2E 75%), linear-gradient(-45deg, transparent 75%, #1A1F2E 75%)',
          backgroundSize: '12px 12px',
          backgroundPosition: '0 0, 0 6px, 6px -6px, -6px 0px',
          backgroundColor: '#111520',
        }
      : {
          backgroundColor: doc.artboard.backgroundColor || '#0D1220',
        };

  return (
    <div style={bgStyle} className="w-full h-full flex items-center justify-center relative">
      {blobUrl ? (
        <img
          src={blobUrl}
          alt={doc.name}
          draggable={false}
          className="w-full h-full object-contain pointer-events-none select-none"
        />
      ) : (
        <div className="w-full h-full bg-[#0C0F16]" />
      )}
    </div>
  );
};

export const ProjectGalleryModal: React.FC = () => {
  const galleryOpen = useStudioStore((s) => s.galleryOpen);
  const setGalleryOpen = useStudioStore((s) => s.setGalleryOpen);
  const galleryProjects = useStudioStore((s) => s.galleryProjects);
  const tabs = useStudioStore((s) => s.tabs);
  const activeTabId = useStudioStore((s) => s.activeTabId);
  const openProjectInTab = useStudioStore((s) => s.openProjectInTab);
  const deleteGalleryProject = useStudioStore((s) => s.deleteGalleryProject);
  const importSvgAsNewTab = useStudioStore((s) => s.importSvgAsNewTab);
  const markTabExported = useStudioStore((s) => s.markTabExported);
  const refreshGallery = useStudioStore((s) => s.refreshGallery);
  const showToast = useStudioStore((s) => s.showToast);

  const [searchQuery, setSearchQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | 'open'>('all');
  const [exportFilter, setExportFilter] = useState<'all' | 'exported' | 'not-exported'>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<StudioDocument | null>(null);
  const svgInputRef = useRef<HTMLInputElement>(null);

  const openTabIds = useMemo(() => new Set(tabs.map((t) => t.id)), [tabs]);

  useEffect(() => {
    if (!galleryOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && pendingDelete === null) {
        setGalleryOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [galleryOpen, pendingDelete, setGalleryOpen]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return galleryProjects.filter((proj) => {
      if (scopeFilter === 'open' && !openTabIds.has(proj.id)) return false;
      const isExported = Boolean(proj.exportedAt);
      if (exportFilter === 'exported' && !isExported) return false;
      if (exportFilter === 'not-exported' && isExported) return false;
      if (!q) return true;
      return proj.name.toLowerCase().includes(q);
    });
  }, [galleryProjects, openTabIds, scopeFilter, exportFilter, searchQuery]);

  const layerCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const proj of filteredProjects) {
      try {
        counts.set(
          proj.id,
          extractLayers(proj.svgString, proj.motions, proj.lockedLayers).length
        );
      } catch {
        counts.set(proj.id, 0);
      }
    }
    return counts;
  }, [filteredProjects]);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshGallery();
    } finally {
      setRefreshing(false);
    }
  };

  const handleExportProjectSvg = async (doc: StudioDocument) => {
    try {
      const cleanSvg = exportCleanSvg(doc.svgString, {
        backgroundMode: doc.artboard.backgroundMode,
        backgroundColor: doc.artboard.backgroundColor,
        flattenOpacity: false,
        includeHiddenLayers: false,
        clipToArtboard: true,
      });
      const safeName = sanitizeExportBaseName(doc.name, 'vectormotion-artwork');
      const blob = new Blob([cleanSvg], { type: 'image/svg+xml;charset=utf-8' });
      const res = await saveSvgExportDirect(blob, `${safeName}.svg`);
      if (res.saved) {
        markTabExported(doc.id);
        showToast(`Saved ${res.filename}`);
      }
    } catch {
      showToast('Failed to export SVG');
    }
  };

  const handleImportSvgFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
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
        // Continue importing any remaining valid files
      }
    }

    if (imported === 0) {
      showToast('No valid .svg files were found');
    } else {
      setGalleryOpen(false);
    }
  };

  const handleRequestDelete = (proj: StudioDocument) => {
    if (isDocumentEmpty(proj)) {
      void deleteGalleryProject(proj.id);
      return;
    }
    setPendingDelete(proj);
  };

  if (!galleryOpen) {
    return (
      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete SVG Permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete
                ? `Permanently delete "${pendingDelete.name}" (${pendingDelete.artboard.width}×${pendingDelete.artboard.height}) from your local SVG Catalog? This action cannot be undone.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (pendingDelete) {
                  void deleteGalleryProject(pendingDelete.id);
                }
                setPendingDelete(null);
              }}
            >
              Delete SVG
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Saved SVGs"
        className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-[2px] flex items-center justify-center p-4 select-none"
        onClick={() => setGalleryOpen(false)}
      >
        <div
          className="w-full max-w-4xl max-h-[84vh] bg-[#10141C] border border-[#242D42] rounded-xl shadow-[0_24px_80px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Unified Catalog Header */}
          <div className="px-4 py-3 border-b border-[#1E2638] flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <BookOpen className="w-4 h-4 text-[#60A5FA] shrink-0" />
              <h2 className="text-[13px] font-semibold text-[#F1F5F9] truncate">Saved SVGs</h2>
              <span className="text-[11px] font-mono tabular-nums text-[#93C5FD]">
                ({galleryProjects.length})
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  setGalleryOpen(false);
                  useWorkspaceStore.getState().setBackupDialogOpen(true);
                }}
                className="h-7 gap-1 text-[11px]"
                title="Open Unified 1-File / Folder Backup Manager (All 3 Studios)"
              >
                <Download className="w-3 h-3 text-[#60A5FA]" />
                <span>Backup (All 3)</span>
              </Button>

              <Button
                variant="outline"
                size="xs"
                onClick={() => void openSvgExportsFolder()}
                className="h-7 gap-1 text-[11px]"
                title="Open D:\\Stock Content\\_INBOX\\VectorMotion\\SVG"
              >
                <FolderOpen className="w-3 h-3 text-[#34D399]" />
                <span>Exports</span>
              </Button>

              <Button
                variant="outline"
                size="xs"
                onClick={() => svgInputRef.current?.click()}
                className="h-7 gap-1 text-[11px]"
              >
                <Upload className="w-3 h-3 text-[#60A5FA]" />
                <span>Import SVG</span>
              </Button>

              <Button
                variant="ghost"
                size="icon"
                onClick={() => void handleRefresh()}
                disabled={refreshing}
                aria-label="Refresh SVG Catalog"
                className="w-7 h-7"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              </Button>

              <Button
                variant="ghost"
                size="icon"
                onClick={() => setGalleryOpen(false)}
                aria-label="Close SVG Catalog"
                className="w-7 h-7"
              >
                <X className="w-4 h-4" />
              </Button>

              <input
                ref={svgInputRef}
                type="file"
                accept=".svg,image/svg+xml"
                multiple
                className="hidden"
                onChange={(e) => void handleImportSvgFiles(e)}
              />
            </div>
          </div>

          {/* Unified Search + Filter Bar */}
          <div className="px-4 py-2 border-b border-[#1A2130] bg-[#0D1119] flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[180px]">
              <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search saved SVGs..."
                aria-label="Search saved SVGs"
                className="w-full h-7 pl-8 pr-3 rounded-md bg-[#090C12] border border-[#222B3F] text-xs text-[#E6ECF8] placeholder:text-[#5B6782] focus:outline-none focus:border-[#3B82F6]"
              />
            </div>

            <div className="inline-flex items-center p-0.5 rounded-md bg-[#090C12] border border-[#1E2638] shrink-0">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'open', label: 'Open Tabs' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setScopeFilter(opt.id)}
                  className={`h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                    scopeFilter === opt.id
                      ? 'bg-[#1D283E] text-white'
                      : 'text-[#8B97B4] hover:text-[#E6ECF8]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="inline-flex items-center p-0.5 rounded-md bg-[#090C12] border border-[#1E2638] shrink-0">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'exported', label: 'Exported' },
                  { id: 'not-exported', label: 'Not Exported' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setExportFilter(opt.id)}
                  className={`h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                    exportFilter === opt.id
                      ? opt.id === 'exported'
                        ? 'bg-[#059669] text-white'
                        : opt.id === 'not-exported'
                          ? 'bg-[#D97706] text-white'
                          : 'bg-[#1D283E] text-white'
                      : 'text-[#8B97B4] hover:text-[#E6ECF8]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Unified Visual Card Grid */}
          <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-4">
            {filteredProjects.length === 0 ? (
              <div className="py-14 text-center space-y-2">
                <LayoutGrid className="w-7 h-7 text-[#475569] mx-auto" />
                <div className="text-xs font-medium text-[#CBD5E1]">
                  {galleryProjects.length === 0 ? 'No saved SVGs yet' : 'No matching SVGs'}
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {filteredProjects.map((proj) => {
                  const isActive = proj.id === activeTabId;
                  const isOpen = openTabIds.has(proj.id);
                  const isExported = Boolean(proj.exportedAt);
                  const layerCount = layerCounts.get(proj.id) ?? 0;

                  return (
                    <div
                      key={proj.id}
                      className={`group rounded-lg bg-[#0B0E14] border overflow-hidden flex flex-col transition-colors ${
                        isActive
                          ? 'border-[#3B82F6]/70 shadow-[0_0_0_1px_rgba(59,130,246,0.2)]'
                          : 'border-[#1E2638] hover:border-[#3B82F6]/55'
                      }`}
                    >
                      {/* Unified 16:9 Thumbnail Preview */}
                      <button
                        type="button"
                        onClick={() => void openProjectInTab(proj.id)}
                        title={proj.name}
                        className="relative aspect-video w-full bg-[#06080D] overflow-hidden cursor-pointer focus:outline-none"
                      >
                        <SvgThumbnailPreview doc={proj} />

                        {/* Top-Left Metadata / Open Badge */}
                        <div className="absolute top-2 left-2 flex items-center gap-1">
                          {isActive ? (
                            <span className="px-1.5 py-0.5 rounded bg-[#2563EB]/90 text-[10px] font-semibold text-white">
                              Active
                            </span>
                          ) : isOpen ? (
                            <span className="px-1.5 py-0.5 rounded bg-black/75 border border-[#3B82F6]/50 text-[10px] font-medium text-[#93C5FD]">
                              Open
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded bg-black/70 text-[10px] font-mono text-[#CBD5E1] inline-flex items-center gap-1">
                              <Layers className="w-2.5 h-2.5 text-[#93C5FD]" />
                              {layerCount}
                            </span>
                          )}
                        </div>

                        {/* Top-Right Exported Status Badge */}
                        <div className="absolute top-2 right-2">
                          {isExported ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#0A291E]/90 border border-[#34D399]/75 text-[10px] font-medium text-[#34D399]">
                              <CheckCircle2 className="w-3 h-3" />
                              Exported
                            </span>
                          ) : (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-black/75 border border-[#475569]/60 text-[10px] font-medium text-[#CBD5E1]">
                              Not Exported
                            </span>
                          )}
                        </div>

                        {/* Subtle Dimensions Stamp */}
                        <span className="absolute bottom-1.5 right-2 px-1.5 py-0.5 rounded bg-black/70 text-[9.5px] font-mono text-[#94A3B8]">
                          {proj.artboard.width}×{proj.artboard.height} · {formatRelativeTime(proj.updatedAt)}
                        </span>
                      </button>

                      {/* Unified Card Footer */}
                      <div className="px-2.5 py-2 flex items-center justify-between gap-2">
                        <span
                          className="text-[11.5px] font-medium text-[#E6ECF8] truncate"
                          title={proj.name}
                        >
                          {proj.name}
                        </span>

                        <div className="flex items-center gap-1 shrink-0">
                          <Button
                            size="sm"
                            variant={isActive ? 'secondary' : 'default'}
                            onClick={() => void openProjectInTab(proj.id)}
                            className="h-6 px-2 text-[10.5px]"
                          >
                            {isOpen ? 'Focus' : 'Open'}
                          </Button>

                          <StudioTooltip content="Export Clean SVG" side="top">
                            <button
                              type="button"
                              onClick={() => void handleExportProjectSvg(proj)}
                              aria-label={`Export ${proj.name} as SVG`}
                              className="p-1 rounded text-[#8B97B4] hover:text-[#60A5FA] hover:bg-[#172033] transition-colors cursor-pointer"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </button>
                          </StudioTooltip>

                          <StudioTooltip content="Delete permanently" side="top">
                            <button
                              type="button"
                              onClick={() => handleRequestDelete(proj)}
                              aria-label={`Delete ${proj.name}`}
                              className="p-1 rounded text-[#64748B] hover:text-[#F87171] hover:bg-[#251518] transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </StudioTooltip>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <UnifiedBackupFooter onSynced={(msg) => showToast(msg)} />
        </div>
      </div>

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete SVG Permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete
                ? `Permanently delete "${pendingDelete.name}" (${pendingDelete.artboard.width}×${pendingDelete.artboard.height}) from your local SVG Catalog? This action cannot be undone.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (pendingDelete) {
                  void deleteGalleryProject(pendingDelete.id);
                }
                setPendingDelete(null);
              }}
            >
              Delete SVG
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

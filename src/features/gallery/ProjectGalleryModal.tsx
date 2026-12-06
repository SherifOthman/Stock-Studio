import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Copy,
  Download,
  FileArchive,
  FilePlus2,
  FolderOpen,
  HardDriveDownload,
  Layers,
  LayoutGrid,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { triggerBlobDownload } from '../../adapters/renderAdapter';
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/shadcn/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/shadcn/dropdown-menu';
import { StudioInput } from '../../components/ui/StudioControls';
import { extractLayers } from '../../core/document/svgEngine';
import { exportCleanSvg, sanitizeExportBaseName } from '../../core/export/exportCleanSvg';
import { GalleryDiskBackupStatus, projectGallery } from '../../core/storage/projectGallery';
import { StudioDocument } from '../../core/types';
import { isDocumentEmpty } from '../../lib/utils';
import { useStudioStore } from '../../store/useStudioStore';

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
    <div
      style={bgStyle}
      className="w-full aspect-[16/10] rounded-t-lg overflow-hidden flex items-center justify-center relative border-b border-[#1F2636]"
    >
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
  const duplicateGalleryProject = useStudioStore((s) => s.duplicateGalleryProject);
  const deleteGalleryProject = useStudioStore((s) => s.deleteGalleryProject);
  const createDocumentTab = useStudioStore((s) => s.createDocumentTab);
  const importSvgAsNewTab = useStudioStore((s) => s.importSvgAsNewTab);
  const refreshGallery = useStudioStore((s) => s.refreshGallery);
  const showToast = useStudioStore((s) => s.showToast);

  const [searchQuery, setSearchQuery] = useState('');
  const [pendingDelete, setPendingDelete] = useState<StudioDocument | null>(null);
  const [backupStatus, setBackupStatus] = useState<GalleryDiskBackupStatus | null>(() =>
    projectGallery.getLastBackupStatus()
  );
  const [isSyncingBackup, setIsSyncingBackup] = useState(false);
  const svgInputRef = useRef<HTMLInputElement>(null);
  const backupInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!galleryOpen) return;
    let active = true;
    void projectGallery.fetchDiskBackupStatus().then((status) => {
      if (active) setBackupStatus(status);
    });
    return () => {
      active = false;
    };
  }, [galleryOpen]);

  const openTabIds = useMemo(() => new Set(tabs.map((t) => t.id)), [tabs]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return galleryProjects;
    return galleryProjects.filter((proj) => proj.name.toLowerCase().includes(q));
  }, [galleryProjects, searchQuery]);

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
      const res = await triggerBlobDownload(blob, `${safeName}.svg`);
      if (res.saved) {
        showToast(`Exported "${res.filename}"`);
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

  const handleExportGalleryBackup = async () => {
    try {
      const payload = await projectGallery.exportBackupPayload();
      const dateStr = new Date().toISOString().slice(0, 10);
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      triggerBlobDownload(blob, `vectormotion-gallery-backup-${dateStr}.json`);
      showToast(`Exported ${payload.projectCount} project(s) backup JSON`);
    } catch {
      showToast('Failed to export Gallery backup');
    }
  };

  const handleImportGalleryBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const raw = await file.text();
      const res = await projectGallery.importBackupPayload(raw);
      await refreshGallery();
      showToast(
        `Gallery backup imported: ${res.addedCount} added, ${res.updatedCount} updated`
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Invalid Gallery backup JSON');
    }
  };

  const handleSyncBackupNow = async () => {
    if (isSyncingBackup) return;
    setIsSyncingBackup(true);
    try {
      const res = await projectGallery.syncBackupToDisk('manual-ui');
      setBackupStatus(res);
      if (res.ok) {
        showToast(
          res.driveSynced
            ? `Backed up ${res.projectCount ?? 0} projects to D: + Google Drive`
            : `Backed up ${res.projectCount ?? 0} projects to D:`
        );
      } else {
        showToast(`Disk backup failed: ${res.error || 'Server offline'}`);
      }
    } finally {
      setIsSyncingBackup(false);
    }
  };

  const handleRestoreFromDiskBackup = async () => {
    try {
      const raw = await projectGallery.fetchLatestDiskBackupJson();
      const res = await projectGallery.importBackupPayload(raw);
      await refreshGallery();
      showToast(
        `Restored from disk backup: ${res.addedCount} added, ${res.updatedCount} updated`
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No disk backup found on D: or Drive');
    }
  };

  const handleRequestDelete = (proj: StudioDocument) => {
    // Zero-nag instant delete on empty/blank documents
    if (isDocumentEmpty(proj)) {
      void deleteGalleryProject(proj.id);
      return;
    }
    setPendingDelete(proj);
  };

  return (
    <>
      <Dialog open={galleryOpen} onOpenChange={setGalleryOpen}>
        <DialogContent className="max-w-5xl p-0 flex flex-col max-h-[86vh]">
          <DialogHeader>
            <DialogTitle>Project Gallery</DialogTitle>
            <DialogDescription>
              Every document you edit or import is auto-saved locally in IndexedDB.
            </DialogDescription>
          </DialogHeader>

          <div className="p-5 flex-1 min-h-0 flex flex-col gap-4 overflow-hidden">
            {/* Toolbar: Search + Import SVG + New Blank Tab */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 shrink-0">
              <div className="relative flex-1 min-w-[200px] max-w-sm">
                <Search className="w-3.5 h-3.5 text-[#6F7C9B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <StudioInput
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search saved projects..."
                  aria-label="Search saved projects"
                  className="pl-8 h-8"
                />
              </div>

              <div className="flex items-center gap-2">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="secondary" size="sm">
                      <FileArchive className="w-3.5 h-3.5 text-[#34D399]" />
                      Backup
                      <ChevronDown className="w-3 h-3 text-[#7D89A6]" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-56">
                    <DropdownMenuItem onSelect={() => void handleSyncBackupNow()}>
                      <RefreshCw className="w-3.5 h-3.5 text-[#60A5FA]" />
                      <span>Save Backup to D: Now</span>
                    </DropdownMenuItem>
                    {backupStatus?.ok && (
                      <DropdownMenuItem onSelect={() => void handleRestoreFromDiskBackup()}>
                        <RefreshCw className="w-3.5 h-3.5 text-[#FBBF24]" />
                        <span>Restore from D: Backup</span>
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => void handleExportGalleryBackup()}>
                      <FileArchive className="w-3.5 h-3.5 text-[#34D399]" />
                      <span>Export Backup (.json)</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => backupInputRef.current?.click()}>
                      <HardDriveDownload className="w-3.5 h-3.5 text-[#A78BFA]" />
                      <span>Import Backup (.json)</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>

                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => svgInputRef.current?.click()}
                >
                  <Upload className="w-3.5 h-3.5 text-[#60A5FA]" />
                  Import SVG
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  onClick={() => {
                    createDocumentTab();
                    setGalleryOpen(false);
                  }}
                >
                  <FilePlus2 className="w-3.5 h-3.5" />
                  New Blank Tab
                </Button>
                <input
                  ref={svgInputRef}
                  type="file"
                  accept=".svg,image/svg+xml"
                  multiple
                  className="hidden"
                  onChange={(e) => void handleImportSvgFiles(e)}
                />
                <input
                  ref={backupInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(e) => void handleImportGalleryBackup(e)}
                />
              </div>
            </div>

            {/* Project Cards Grid */}
            {filteredProjects.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[#242B3D] bg-[#0C0F16] py-14 px-6 flex flex-col items-center justify-center text-center gap-2.5">
                <LayoutGrid className="w-8 h-8 text-[#4C5875]" />
                <div className="text-sm font-medium text-[#E6ECF8]">
                  {searchQuery.trim()
                    ? `No projects matching "${searchQuery.trim()}"`
                    : 'No saved projects yet'}
                </div>
                <p className="text-xs text-[#8B97B4] max-w-sm">
                  Every document you edit or import is auto-saved here so closing a tab never loses
                  your artwork.
                </p>
              </div>
            ) : (
              <div className="flex-1 min-h-0 overflow-y-auto studio-scroll pr-1">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 auto-rows-max">
                  {filteredProjects.map((proj) => {
                  const isActive = proj.id === activeTabId;
                  const isOpen = openTabIds.has(proj.id);
                  const layerCount = layerCounts.get(proj.id) ?? 0;

                  return (
                    <div
                      key={proj.id}
                      className={`group rounded-lg bg-[#0D1119] border transition-colors flex flex-col overflow-hidden ${
                        isActive
                          ? 'border-[#3B82F6]/70 shadow-[0_0_0_1px_rgba(59,130,246,0.22)]'
                          : 'border-[#1F2636] hover:border-[#323E59]'
                      }`}
                    >
                      {/* Visual SVG Thumbnail */}
                      <button
                        type="button"
                        onClick={() => void openProjectInTab(proj.id)}
                        className="relative w-full text-left cursor-pointer focus:outline-none group/thumb"
                      >
                        <SvgThumbnailPreview doc={proj} />
                        <div className="absolute inset-0 bg-[#090C12]/0 group-hover/thumb:bg-[#090C12]/25 transition-colors flex items-center justify-center">
                          <span className="opacity-0 group-hover/thumb:opacity-100 transition-opacity px-2.5 py-1 rounded-md bg-[#11151C]/95 border border-[#3B82F6]/70 text-[11px] font-medium text-white shadow-md">
                            {isActive
                              ? 'Currently Active'
                              : isOpen
                                ? 'Switch to Tab'
                                : 'Open in Tab'}
                          </span>
                        </div>

                        {isActive ? (
                          <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-[#3B82F6] text-[10px] font-semibold text-white">
                            Active
                          </span>
                        ) : isOpen ? (
                          <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-[#11151C]/90 border border-[#2A3550] text-[10px] font-medium text-[#93C5FD]">
                            Open Tab
                          </span>
                        ) : null}
                      </button>

                      {/* Metadata & Actions */}
                      <div className="p-3 flex flex-col gap-2.5">
                        <div className="min-w-0">
                          <div
                            title={proj.name}
                            className="text-xs font-semibold text-[#F1F5FF] truncate"
                          >
                            {proj.name}
                          </div>
                          <div className="mt-1 flex items-center gap-2 text-[11px] text-[#7D89A6]">
                            <span className="font-mono tabular-nums">
                              {proj.artboard.width}×{proj.artboard.height}
                            </span>
                            <span>·</span>
                            <span className="inline-flex items-center gap-1">
                              <Layers className="w-3 h-3" />
                              {layerCount}
                            </span>
                            <span>·</span>
                            <span className="truncate">{formatRelativeTime(proj.updatedAt)}</span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-1.5 pt-2 border-t border-[#1B2231]">
                          <Button
                            variant={isActive ? 'secondary' : 'default'}
                            size="xs"
                            onClick={() => void openProjectInTab(proj.id)}
                            className="flex-1"
                          >
                            <FolderOpen className="w-3 h-3" />
                            <span>{isOpen ? 'Focus Tab' : 'Open in Tab'}</span>
                          </Button>

                          <StudioTooltip content="Duplicate project" side="top">
                            <Button
                              variant="secondary"
                              size="icon"
                              aria-label={`Duplicate ${proj.name}`}
                              onClick={() => void duplicateGalleryProject(proj.id)}
                            >
                              <Copy className="w-3.5 h-3.5" />
                            </Button>
                          </StudioTooltip>

                          <StudioTooltip content="Export clean SVG" side="top">
                            <Button
                              variant="secondary"
                              size="icon"
                              aria-label={`Export ${proj.name} as SVG`}
                              onClick={() => handleExportProjectSvg(proj)}
                            >
                              <Download className="w-3.5 h-3.5" />
                            </Button>
                          </StudioTooltip>

                          <StudioTooltip content="Delete project" side="top">
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Delete ${proj.name}`}
                              onClick={() => handleRequestDelete(proj)}
                              className="text-[#8B97B4] hover:text-[#FCA5A5] hover:bg-[#3A1B20]"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </Button>
                          </StudioTooltip>
                        </div>
                      </div>
                    </div>
                  );
                })}
                </div>
              </div>
            )}

            {/* Footer info + Disk Auto-Backup Status */}
            <div className="pt-2 border-t border-[#1F2636] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#7D89A6] shrink-0">
              <span>
                {galleryProjects.length} saved project{galleryProjects.length === 1 ? '' : 's'} in
                local IndexedDB
              </span>
              <div className="flex items-center gap-2.5">
                <span className="truncate max-w-[420px]">
                  {backupStatus?.ok && backupStatus.savedAt
                    ? `Auto-backup: ${backupStatus.driveSynced ? 'D: (latest/) + Drive' : 'D:\\VectorMotion-Backups\\latest'} · ${formatRelativeTime(Date.parse(backupStatus.savedAt))}`
                    : 'Auto-backup: D:\\VectorMotion-Backups\\latest (max 5 local history)'}
                </span>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={isSyncingBackup}
                  onClick={() => void handleSyncBackupNow()}
                  className="h-6 px-2 text-[10px] text-[#93C5FD] hover:text-white"
                >
                  <RefreshCw className={`w-3 h-3 ${isSyncingBackup ? 'animate-spin' : ''}`} />
                  Sync Now
                </Button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Project Permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete
                ? `Permanently delete "${pendingDelete.name}" (${pendingDelete.artboard.width}×${pendingDelete.artboard.height}) from your local Gallery? This action cannot be undone.`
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
              Delete Project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

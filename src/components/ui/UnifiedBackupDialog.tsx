import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  Download,
  FolderOpen,
  FolderUp,
  HardDriveDownload,
  Loader2,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import { triggerBlobDownload } from '../../adapters/renderAdapter';
import { projectGallery } from '../../core/storage/projectGallery';
import { useImageStudioStore } from '../../image/useImageStudioStore';
import { useStudioStore } from '../../store/useStudioStore';
import { useVideoStudioStore } from '../../video/useVideoStudioStore';
import { useWorkspaceStore } from '../../video/useWorkspaceStore';
import {
  fetchUnifiedBackupStatus,
  openUnifiedBackupFolder,
  syncAllStudiosBackup,
  type UnifiedBackupStatus,
} from '../../utils/unifiedBackup';
import { Button } from './shadcn/button';

export const UnifiedBackupDialog: React.FC = () => {
  const open = useWorkspaceStore((s) => s.backupDialogOpen);
  const setOpen = useWorkspaceStore((s) => s.setBackupDialogOpen);
  const svgCount = useStudioStore((s) => s.galleryProjects.length);
  const videoCount = useVideoStudioStore((s) => s.catalogCount);
  const imageCount = useImageStudioStore((s) => s.catalogCount);

  const [diskStatus, setDiskStatus] = useState<UnifiedBackupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const singleFileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setNotice(null);
    void fetchUnifiedBackupStatus().then(setDiskStatus);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const refreshAllStudioLists = async () => {
    await Promise.all([
      useStudioStore.getState().refreshGallery().catch(() => {}),
      useVideoStudioStore.getState().fetchCatalog().catch(() => {}),
      useImageStudioStore.getState().fetchCatalog().catch(() => {}),
      fetchUnifiedBackupStatus().then(setDiskStatus).catch(() => {}),
    ]);
  };

  const handleSyncToDisk = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await syncAllStudiosBackup('unified-dialog');
      setDiskStatus(res);
      if (res.ok) {
        setNotice(
          `Saved to D:\\VectorMotion-Backups\\latest${res.driveSynced ? ' + Google Drive' : ''} (SVG ${res.svgCount ?? 0} · Video ${res.videoCount ?? 0} · Image ${res.imageCount ?? 0}).`
        );
      } else {
        setNotice(`Sync failed: ${res.error || 'Dev server unreachable'}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleExportOneFile = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const svgPayload = await projectGallery.exportBackupPayload().catch(() => ({ projects: [] }));
      const res = await fetch('/api/unified-backup/export-bundle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projects: svgPayload.projects, exportedAt: new Date().toISOString() }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const jsonText = await res.text();
      const dateStr = new Date().toISOString().slice(0, 10);
      triggerBlobDownload(
        new Blob([jsonText], { type: 'application/json' }),
        `VectorMotion-All-Backup-${dateStr}.json`
      );
      await fetchUnifiedBackupStatus().then(setDiskStatus);
      setNotice(`Exported 1 unified file containing all 3 studios (${dateStr}).`);
    } catch (err) {
      setNotice(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const runRestorePayload = async (body: { fromDisk?: boolean; bundle?: unknown }) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch('/api/unified-backup/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        ok: boolean;
        svgCount: number;
        videoRestored: number;
        imageRestored: number;
        svgProjects: unknown[];
      };
      let svgAddedOrUpdated = 0;
      if (Array.isArray(data.svgProjects) && data.svgProjects.length > 0) {
        const imported = await projectGallery.importBackupPayload(
          JSON.stringify({ version: 1, projects: data.svgProjects })
        );
        svgAddedOrUpdated = imported.addedCount + imported.updatedCount;
      }
      await refreshAllStudioLists();
      setNotice(
        `Restored cleanly: SVG (${svgAddedOrUpdated}), Video (${data.videoRestored}), Image (${data.imageRestored}). Zero old work deleted.`
      );
    } catch (err) {
      setNotice(`Restore failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleImportSingleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      await runRestorePayload({ bundle: parsed });
    } catch (err) {
      setNotice(`Invalid JSON backup file: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleImportFolder = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;

    try {
      const fullFile = files.find((f) => f.name === 'vectormotion-full-backup-latest.json');
      if (fullFile) {
        await runRestorePayload({ bundle: JSON.parse(await fullFile.text()) });
        return;
      }

      const assembled: { svg?: unknown; video?: unknown; image?: unknown } = {};
      for (const f of files) {
        if (!f.name.endsWith('.json')) continue;
        const lower = (f.webkitRelativePath || f.name).toLowerCase();
        if (lower.includes('gallery-backup')) assembled.svg = JSON.parse(await f.text());
        else if (lower.includes('video-catalog-backup') || lower.includes('/video/')) {
          assembled.video = JSON.parse(await f.text());
        } else if (lower.includes('image-catalog-backup') || lower.includes('/image/')) {
          assembled.image = JSON.parse(await f.text());
        }
      }
      await runRestorePayload({ bundle: assembled });
    } catch (err) {
      setNotice(`Folder import failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Unified Backup & Restore"
      className="fixed inset-0 z-[130] bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4 select-none"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-full max-w-xl bg-[#10141C] border border-[#252E44] rounded-xl shadow-[0_24px_80px_rgba(0,0,0,0.8)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-[#1E2638] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <HardDriveDownload className="w-4 h-4 text-[#38BDF8]" />
            <h2 className="text-[13.5px] font-semibold text-[#F1F5F9]">
              Unified Backup &amp; Restore (All 3 Studios)
            </h2>
          </div>
          <Button size="icon" variant="ghost" onClick={() => setOpen(false)} className="w-7 h-7">
            <X className="w-4 h-4" />
          </Button>
        </div>

        <div className="p-4 flex flex-col gap-4 max-h-[82vh] overflow-y-auto studio-scroll">
          {/* 3-Studio Counters */}
          <div className="grid grid-cols-3 gap-2.5">
            <div className="rounded-lg border border-[#1E293B] bg-[#0B0E15] p-3 text-center">
              <div className="text-[10.5px] text-[#94A3B8]">SVG Gallery</div>
              <div className="text-lg font-mono font-semibold text-[#60A5FA]">{svgCount}</div>
            </div>
            <div className="rounded-lg border border-[#1E293B] bg-[#0B0E15] p-3 text-center">
              <div className="text-[10.5px] text-[#94A3B8]">Video Catalog</div>
              <div className="text-lg font-mono font-semibold text-[#38BDF8]">{videoCount}</div>
            </div>
            <div className="rounded-lg border border-[#1E293B] bg-[#0B0E15] p-3 text-center">
              <div className="text-[10.5px] text-[#94A3B8]">Image Catalog</div>
              <div className="text-lg font-mono font-semibold text-[#22D3EE]">{imageCount}</div>
            </div>
          </div>

          {/* 1-File Export & Import Actions */}
          <div className="rounded-lg border border-[#1D2538] bg-[#0B0E15] p-3 flex flex-col gap-2.5">
            <div className="text-[11.5px] font-semibold text-[#E2E8F0]">
              Single-File / Folder Backup (SVG + Video + Image Together)
            </div>

            <input
              ref={singleFileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => void handleImportSingleFile(e)}
            />
            <input
              ref={folderInputRef}
              type="file"
              {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
              multiple
              className="hidden"
              onChange={(e) => void handleImportFolder(e)}
            />

            <div className="grid grid-cols-2 gap-2">
              <Button
                disabled={busy}
                onClick={() => void handleExportOneFile()}
                className="h-9 gap-1.5 text-[11.5px] font-semibold bg-[#2563EB] hover:bg-[#3B82F6] text-white"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                Export 1 File (.json)
              </Button>

              <Button
                variant="outline"
                disabled={busy}
                onClick={() => singleFileInputRef.current?.click()}
                className="h-9 gap-1.5 text-[11.5px]"
              >
                <Upload className="w-3.5 h-3.5 text-[#38BDF8]" />
                Import 1 File (.json)
              </Button>

              <Button
                variant="outline"
                disabled={busy}
                onClick={() => folderInputRef.current?.click()}
                className="h-8 gap-1.5 text-[11px]"
              >
                <FolderUp className="w-3.5 h-3.5 text-[#FBBF24]" />
                Select Backup Folder
              </Button>

              <Button
                variant="outline"
                disabled={busy || !diskStatus?.ok}
                onClick={() => void runRestorePayload({ fromDisk: true })}
                className="h-8 gap-1.5 text-[11px]"
              >
                <RefreshCw className="w-3.5 h-3.5 text-[#34D399]" />
                Restore Latest from D:
              </Button>
            </div>
          </div>

          {/* Clear Google Drive Folder Guide */}
          <div className="rounded-lg border border-[#1E3A5F]/60 bg-[#0A1322] p-3 flex flex-col gap-2 text-[11px] text-[#CBD5E1]">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[#7DD3FC] inline-flex items-center gap-1.5">
                <Cloud className="w-3.5 h-3.5" /> Google Drive Sync Folder
              </span>
              {diskStatus?.driveSynced && (
                <span className="text-[10px] font-medium text-[#34D399] inline-flex items-center gap-1">
                  <CheckCircle2 className="w-3 h-3" /> Auto-Synced to Drive
                </span>
              )}
            </div>
            <div className="font-mono text-[10.5px] bg-[#070B12] border border-[#1D2B44] rounded px-2.5 py-1.5 text-[#E2E8F0]">
              {diskStatus?.latestDir || 'D:\\VectorMotion-Backups\\latest'}
            </div>
            <p className="text-[10.5px] text-[#94A3B8] leading-relaxed">
              Every project change automatically updates <code>vectormotion-full-backup-latest.json</code> and subfolders (<code>svg/</code>, <code>video/</code>, <code>image/</code>) inside this single folder. Point <strong>Google Drive for Desktop</strong> once at this folder to keep everything synced safely.
            </p>
            <div className="flex items-center gap-2 pt-0.5">
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleSyncToDisk()} className="h-7 gap-1.5 text-[11px]">
                <RefreshCw className={`w-3 h-3 ${busy ? 'animate-spin' : ''}`} />
                Sync Now to D:
              </Button>
              <Button size="sm" variant="outline" onClick={() => void openUnifiedBackupFolder()} className="h-7 gap-1.5 text-[11px]">
                <FolderOpen className="w-3 h-3 text-[#34D399]" />
                Open Folder
              </Button>
            </div>
          </div>

          {notice && (
            <div className="rounded-lg border border-[#1E3A5F] bg-[#0F1E34] px-3 py-2 text-[11.5px] text-[#E0F2FE]">
              {notice}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

import React, { useEffect, useState } from 'react';
import { FolderOpen, HardDriveDownload, RefreshCw } from 'lucide-react';
import { Button } from './shadcn/button';
import { useWorkspaceStore } from '../../video/useWorkspaceStore';
import {
  fetchUnifiedBackupStatus,
  openUnifiedBackupFolder,
  syncAllStudiosBackup,
  type UnifiedBackupStatus,
} from '../../utils/unifiedBackup';

interface UnifiedBackupFooterProps {
  onSynced?: (summaryText: string) => void;
}

export const UnifiedBackupFooter: React.FC<UnifiedBackupFooterProps> = ({ onSynced }) => {
  const [status, setStatus] = useState<UnifiedBackupStatus | null>(null);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    let active = true;
    void fetchUnifiedBackupStatus().then((res) => {
      if (active) setStatus(res);
    });
    return () => {
      active = false;
    };
  }, []);

  const svgN = status?.svgCount ?? status?.counts?.svg;
  const vidN = status?.videoCount ?? status?.counts?.video;
  const imgN = status?.imageCount ?? status?.counts?.image;

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await syncAllStudiosBackup('unified-ui');
      setStatus(res);
      if (res.ok) {
        const sCount = res.svgCount ?? res.counts?.svg ?? 0;
        const vCount = res.videoCount ?? res.counts?.video ?? 0;
        const iCount = res.imageCount ?? res.counts?.image ?? 0;
        onSynced?.(
          `Unified Backup synced (SVG ${sCount} · Video ${vCount} · Image ${iCount}) to D:\\VectorMotion-Backups\\latest${res.driveSynced ? ' + Google Drive' : ''}`
        );
      } else {
        onSynced?.(`Unified Backup failed: ${res.error || 'Offline'}`);
      }
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="px-4 py-2 border-t border-[#1A2133] bg-[#0B0E15] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#7D89A6] shrink-0">
      <div className="flex items-center gap-2 min-w-0">
        <HardDriveDownload className="w-3.5 h-3.5 text-[#38BDF8] shrink-0" />
        <span className="truncate">
          Unified Backup ({status?.driveSynced ? 'D:\\VectorMotion-Backups\\latest + Drive' : 'D:\\VectorMotion-Backups\\latest'}):{' '}
          {svgN !== undefined || vidN !== undefined || imgN !== undefined
            ? `SVG ${svgN ?? 0} · Video ${vidN ?? 0} · Image ${imgN ?? 0}`
            : 'svg/ · video/ · image/'}
        </span>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => useWorkspaceStore.getState().setBackupDialogOpen(true)}
          className="h-6 px-2 text-[10.5px] text-[#E2E8F0] gap-1"
          title="Open Unified 1-File & Folder Backup Manager"
        >
          <HardDriveDownload className="w-3 h-3 text-[#38BDF8]" />
          Manage Backup
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={syncing}
          onClick={() => void handleSync()}
          className="h-6 px-2 text-[10.5px] text-[#93C5FD] hover:text-white gap-1"
        >
          <RefreshCw className={`w-3 h-3 ${syncing ? 'animate-spin' : ''}`} />
          Sync All
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => void openUnifiedBackupFolder()}
          className="h-6 px-2 text-[10.5px] text-[#8B97B4] hover:text-white gap-1"
          title="Open D:\VectorMotion-Backups\latest for Google Drive Sync"
        >
          <FolderOpen className="w-3 h-3 text-[#34D399]" />
          Folder
        </Button>
      </div>
    </div>
  );
};

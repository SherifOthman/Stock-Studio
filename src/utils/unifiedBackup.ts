import { projectGallery } from '../core/storage/projectGallery';

export interface UnifiedBackupStatus {
  ok: boolean;
  savedAt?: string;
  latestDir?: string;
  driveDir?: string | null;
  driveSynced?: boolean;
  counts?: {
    svg: number;
    video: number;
    image: number;
  };
  svgCount?: number;
  videoCount?: number;
  imageCount?: number;
  error?: string;
}

export async function fetchUnifiedBackupStatus(): Promise<UnifiedBackupStatus> {
  if (typeof fetch === 'undefined') return { ok: false, error: 'Fetch unavailable' };
  try {
    const res = await fetch('/api/unified-backup/status');
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return (await res.json()) as UnifiedBackupStatus;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function syncAllStudiosBackup(reason = 'unified-manual'): Promise<UnifiedBackupStatus> {
  if (typeof fetch === 'undefined') return { ok: false, error: 'Fetch unavailable' };
  try {
    const svgPayload = await projectGallery.exportBackupPayload().catch(() => null);
    const res = await fetch('/api/unified-backup/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reason,
        exportedAt: new Date().toISOString(),
        ...(svgPayload ? { projects: svgPayload.projects } : {}),
      }),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return (await res.json()) as UnifiedBackupStatus;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function openUnifiedBackupFolder(): Promise<void> {
  if (typeof fetch === 'undefined') return;
  await fetch('/api/unified-backup/open', { method: 'POST' }).catch(() => {});
}

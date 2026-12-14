import { triggerBlobDownload } from '../adapters/renderAdapter';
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

export interface UnifiedReviewConfig {
  ok: boolean;
  reviewDir: string;
  defaultReviewDir?: string;
  maxFiles: number;
  fileCount: number;
}

export async function fetchReviewFolderConfig(): Promise<UnifiedReviewConfig | null> {
  if (typeof fetch === 'undefined') return null;
  try {
    const res = await fetch('/api/unified-backup/review-config');
    if (!res.ok) return null;
    return (await res.json()) as UnifiedReviewConfig;
  } catch {
    return null;
  }
}

export async function saveReviewFolderConfig(params: {
  reviewDir?: string;
  reset?: boolean;
}): Promise<UnifiedReviewConfig | null> {
  if (typeof fetch === 'undefined') return null;
  try {
    const res = await fetch('/api/unified-backup/review-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (!res.ok) return null;
    return (await res.json()) as UnifiedReviewConfig;
  } catch {
    return null;
  }
}

export async function openUnifiedReviewFolder(): Promise<void> {
  if (typeof fetch === 'undefined') return;
  await fetch('/api/unified-backup/open-review', { method: 'POST' }).catch(() => {});
}

export async function saveUnifiedReviewShot(
  blob: Blob,
  filename: string
): Promise<{ saved: boolean; filename: string; filePath?: string }> {
  const isNodeTest = typeof process !== 'undefined' && Boolean(process.env?.NODE_TEST_CONTEXT);
  if (typeof fetch !== 'undefined' && typeof window !== 'undefined' && !isNodeTest) {
    try {
      const contentBase64 = uint8ToBase64(new Uint8Array(await blob.arrayBuffer()));
      const res = await fetch('/api/unified-backup/save-review-shot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename, contentBase64 }),
      });
      if (res.ok) {
        const json = (await res.json()) as { filename?: string; filePath?: string };
        return { saved: true, filename: json.filename || filename, filePath: json.filePath };
      }
    } catch {
      // ignore
    }
  }
  const fallback = await triggerBlobDownload(blob, filename);
  return fallback;
}

export async function openSvgExportsFolder(): Promise<void> {
  if (typeof fetch === 'undefined') return;
  await fetch('/api/svg-export/open', { method: 'POST' }).catch(() => {});
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Direct-saves SVG/PNG/JPG/MP4 exports into the unified D:\Stock Content\_INBOX\AI\VectorMotion\SVG
 * folder with ZERO browser Save-As popup, falling back to browser download only if Vite is offline.
 */
export async function saveSvgExportDirect(
  blob: Blob,
  filename: string
): Promise<{ saved: boolean; filename: string; filePath?: string; direct?: boolean }> {
  const isNodeTest = typeof process !== 'undefined' && Boolean(process.env?.NODE_TEST_CONTEXT);
  if (typeof fetch !== 'undefined' && typeof window !== 'undefined' && !isNodeTest) {
    try {
      const isText = filename.toLowerCase().endsWith('.svg') || blob.type.includes('svg');
      const payload = isText
        ? { filename, text: await blob.text() }
        : { filename, contentBase64: uint8ToBase64(new Uint8Array(await blob.arrayBuffer())) };
      const res = await fetch('/api/svg-export/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const json = (await res.json()) as { filename?: string; filePath?: string };
        return {
          saved: true,
          filename: json.filename || filename,
          filePath: json.filePath,
          direct: true,
        };
      }
    } catch {
      // Fall back cleanly to browser download if local dev server is unavailable
    }
  }
  const fallback = await triggerBlobDownload(blob, filename);
  return { ...fallback, direct: false };
}

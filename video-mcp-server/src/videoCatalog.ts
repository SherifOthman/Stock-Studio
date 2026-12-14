import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathInsideDir,
  ensureVideoOutputDirs,
  resolveVideoOutputDirs,
} from './outputPaths.js';
import type {
  VideoAspectRatio,
  VideoBackgroundMode,
  VideoEngineMode,
  VideoFps,
  VideoLoopMode,
  VideoResolutionPreset,
} from './sessionState.js';

export type VideoCatalogEntryStatus = 'draft' | 'exported';

export interface VideoCatalogEntry {
  id: string;
  title: string;
  engine: VideoEngineMode;
  niche: string;
  summary: string;
  tags: string[];
  backgroundMode: VideoBackgroundMode;
  resolution: VideoResolutionPreset;
  aspectRatio?: VideoAspectRatio;
  fps: VideoFps;
  durationSec: number;
  loopMode: VideoLoopMode;
  exportFilename: string;
  thumbnailFilename?: string;
  thumbnailUrl?: string;
  status?: VideoCatalogEntryStatus;
  hasSavedCode?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface AppendVideoCatalogInput {
  id?: string;
  title: string;
  engine: VideoEngineMode;
  niche?: string;
  summary?: string;
  tags?: string[];
  backgroundMode: VideoBackgroundMode;
  resolution: VideoResolutionPreset;
  aspectRatio?: VideoAspectRatio;
  fps: VideoFps;
  durationSec: number;
  loopMode: VideoLoopMode;
  exportFilename: string;
  thumbnailFilename?: string;
  status?: VideoCatalogEntryStatus;
  code?: string;
  createdAt?: string;
  updatedAt?: string;
}

export const VIDEO_CATALOG_FILENAME = 'video-catalog.json';
export const CATALOG_SCENES_DIRNAME = 'catalog-scenes';
export const CATALOG_THUMBS_DIRNAME = 'catalog-thumbs';

export function getVideoCatalogPath(overrideRoot?: string): string {
  const dirs = resolveVideoOutputDirs({ overrideRoot });
  const catalogPath = path.join(dirs.rootDir, VIDEO_CATALOG_FILENAME);
  assertPathInsideDir(dirs.rootDir, catalogPath);
  return catalogPath;
}

function normalizeEntry(raw: unknown): VideoCatalogEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : '';
  if (!id || !title) return null;

  const engine: VideoEngineMode = obj.engine === '2d-canvas' ? '2d-canvas' : '3d-webgl';
  const backgroundMode: VideoBackgroundMode =
    obj.backgroundMode === 'black' ||
    obj.backgroundMode === 'greenscreen' ||
    obj.backgroundMode === 'transparent'
      ? obj.backgroundMode
      : 'studio';
  const resolution: VideoResolutionPreset = obj.resolution === '4k' ? '4k' : '1080p';
  const fps: VideoFps = Number(obj.fps) === 60 ? 60 : 30;
  const durationSec = Math.max(1, Math.min(60, Number(obj.durationSec) || 10));
  const loopMode: VideoLoopMode = obj.loopMode === 'oneshot-3act' ? 'oneshot-3act' : 'seamless';
  const tags = Array.isArray(obj.tags)
    ? obj.tags
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim().slice(0, 40))
        .slice(0, 16)
    : [];

  const status: VideoCatalogEntryStatus = obj.status === 'draft' ? 'draft' : 'exported';
  const createdAt =
    typeof obj.createdAt === 'string' && obj.createdAt.trim()
      ? obj.createdAt.trim()
      : new Date().toISOString();
  const updatedAt =
    typeof obj.updatedAt === 'string' && obj.updatedAt.trim()
      ? obj.updatedAt.trim()
      : createdAt;

  return {
    id: id.slice(0, 80),
    title: title.slice(0, 120),
    engine,
    niche: typeof obj.niche === 'string' ? obj.niche.trim().slice(0, 64) : '',
    summary: typeof obj.summary === 'string' ? obj.summary.trim().slice(0, 320) : '',
    tags,
    backgroundMode,
    resolution,
    aspectRatio: obj.aspectRatio === '9:16' ? '9:16' : '16:9',
    fps,
    durationSec,
    loopMode,
    exportFilename: typeof obj.exportFilename === 'string' ? obj.exportFilename.trim().slice(0, 200) : '',
    thumbnailFilename:
      typeof obj.thumbnailFilename === 'string' ? obj.thumbnailFilename.trim().slice(0, 120) : undefined,
    status,
    hasSavedCode: Boolean(obj.hasSavedCode),
    createdAt,
    updatedAt,
  };
}

export function loadVideoCatalog(overrideRoot?: string): VideoCatalogEntry[] {
  const catalogPath = getVideoCatalogPath(overrideRoot);
  if (!fs.existsSync(catalogPath)) return [];
  try {
    const raw = fs.readFileSync(catalogPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown[] }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : [];
    const entries: VideoCatalogEntry[] = [];
    for (const item of list) {
      const normalized = normalizeEntry(item);
      if (normalized) entries.push(normalized);
    }
    return entries.sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
  } catch {
    return [];
  }
}

export function getVideoCatalogCount(overrideRoot?: string): number {
  return loadVideoCatalog(overrideRoot).length;
}

function syncVideoUnifiedBackupIfLive(overrideRoot?: string): void {
  if (overrideRoot || process.env.NODE_TEST_CONTEXT || process.env.VITEST) return;
  try {
    const bundle = exportCatalogBackupBundle();
    const backupDirs = [
      process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\VectorMotion-Backups' : '',
      process.platform === 'win32' && fs.existsSync('G:\\My Drive')
        ? 'G:\\My Drive\\VectorMotion-Backups'
        : process.platform === 'win32' && fs.existsSync('H:\\My Drive')
          ? 'H:\\My Drive\\VectorMotion-Backups'
          : '',
    ].filter(Boolean);
    const savedAt = new Date().toISOString();
    for (const dir of backupDirs) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const dest = path.join(dir, 'vectormotion-full-backup-latest.json');
        let existing: Record<string, unknown> = {};
        if (fs.existsSync(dest)) {
          try {
            existing = JSON.parse(fs.readFileSync(dest, 'utf8')) as Record<string, unknown>;
          } catch { /* ignore */ }
        }
        const updated = {
          version: 2,
          app: 'VectorMotion Studio Full Backup',
          savedAt,
          svg: existing.svg ?? { projectCount: 0, projects: [] },
          video: { count: bundle.entries.length, entries: bundle.entries },
          image: existing.image ?? { count: 0, entries: [] },
        };
        const tmp = `${dest}.tmp_${process.pid}_${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(updated), 'utf8');
        fs.renameSync(tmp, dest);
      } catch {
        // Non-fatal backup sync error
      }
    }
  } catch {
    // Non-fatal
  }
}

function saveVideoCatalog(entries: VideoCatalogEntry[], overrideRoot?: string): string {
  const dirs = ensureVideoOutputDirs(resolveVideoOutputDirs({ overrideRoot }));
  const catalogPath = path.join(dirs.rootDir, VIDEO_CATALOG_FILENAME);
  assertPathInsideDir(dirs.rootDir, catalogPath);
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    count: entries.length,
    entries,
  };
  const tmpPath = `${catalogPath}.tmp_${process.pid}_${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, catalogPath);
  syncVideoUnifiedBackupIfLive(overrideRoot);
  return catalogPath;
}

export function saveCatalogSceneCode(
  id: string,
  code: string,
  overrideRoot?: string
): string | null {
  const cleanId = id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleanId || !code.trim()) return null;
  const dirs = ensureVideoOutputDirs(resolveVideoOutputDirs({ overrideRoot }));
  const scenesDir = path.join(dirs.rootDir, CATALOG_SCENES_DIRNAME);
  fs.mkdirSync(scenesDir, { recursive: true });
  const sceneFile = path.join(scenesDir, `${cleanId}.js`);
  assertPathInsideDir(scenesDir, sceneFile);
  fs.writeFileSync(sceneFile, code, 'utf8');
  return sceneFile;
}

export function saveCatalogThumbnailBuffer(
  id: string,
  jpgBuffer: Buffer,
  overrideRoot?: string
): string | null {
  const cleanId = id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleanId || jpgBuffer.length === 0) return null;
  const dirs = ensureVideoOutputDirs(resolveVideoOutputDirs({ overrideRoot }));
  const thumbsDir = path.join(dirs.rootDir, CATALOG_THUMBS_DIRNAME);
  fs.mkdirSync(thumbsDir, { recursive: true });
  const thumbFileName = `${cleanId}.jpg`;
  const thumbPath = path.join(thumbsDir, thumbFileName);
  assertPathInsideDir(thumbsDir, thumbPath);
  fs.writeFileSync(thumbPath, jpgBuffer);

  // Update catalog entry thumbnailFilename if present
  const existing = loadVideoCatalog(overrideRoot);
  const idx = existing.findIndex((e) => e.id === cleanId);
  if (idx >= 0 && existing[idx].thumbnailFilename !== thumbFileName) {
    existing[idx] = { ...existing[idx], thumbnailFilename: thumbFileName };
    saveVideoCatalog(existing, overrideRoot);
  } else {
    syncVideoUnifiedBackupIfLive(overrideRoot);
  }
  return thumbFileName;
}

export function resolveCatalogThumbnailPath(
  fileName: string,
  overrideRoot?: string
): string | null {
  const safeName = path.basename(fileName);
  if (!safeName || safeName !== fileName || safeName.includes('..')) return null;
  const dirs = resolveVideoOutputDirs({ overrideRoot });
  const thumbsDir = path.join(dirs.rootDir, CATALOG_THUMBS_DIRNAME);
  const target = path.join(thumbsDir, safeName);
  try {
    assertPathInsideDir(thumbsDir, target);
    return fs.existsSync(target) ? target : null;
  } catch {
    return null;
  }
}

export interface ExportedCatalogBackupItem extends VideoCatalogEntry {
  code?: string;
  thumbnailBase64?: string;
}

export function exportCatalogBackupBundle(overrideRoot?: string): {
  version: number;
  exportedAt: string;
  entries: ExportedCatalogBackupItem[];
} {
  const entries = loadVideoCatalog(overrideRoot);
  const dirs = resolveVideoOutputDirs({ overrideRoot });
  const thumbsDir = path.join(dirs.rootDir, CATALOG_THUMBS_DIRNAME);
  const items: ExportedCatalogBackupItem[] = entries.map((entry) => {
    const code = loadCatalogSceneCode(entry.id, overrideRoot) ?? undefined;
    let thumbnailBase64: string | undefined;
    const tName = entry.thumbnailFilename || `${entry.id.replace(/[^a-zA-Z0-9_-]/g, '_')}.jpg`;
    try {
      const tPath = path.join(thumbsDir, path.basename(tName));
      if (fs.existsSync(tPath)) {
        thumbnailBase64 = `data:image/jpeg;base64,${fs.readFileSync(tPath).toString('base64')}`;
      }
    } catch {
      // ignore
    }
    return { ...entry, code, thumbnailBase64 };
  });
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    entries: items,
  };
}

export function importCatalogBackupBundle(
  bundle: { entries?: unknown[] },
  overrideRoot?: string
): { importedCount: number; totalCount: number } {
  const list = Array.isArray(bundle?.entries) ? bundle.entries : [];
  let importedCount = 0;
  let totalCount = loadVideoCatalog(overrideRoot).length;

  for (const raw of list) {
    const norm = normalizeEntry(raw);
    if (!norm) continue;
    const rawObj = raw as { code?: unknown; thumbnailBase64?: unknown };
    const code = typeof rawObj.code === 'string' && rawObj.code.trim() ? rawObj.code : undefined;
    const saved = appendVideoCatalogEntry(
      {
        id: norm.id,
        title: norm.title,
        engine: norm.engine,
        niche: norm.niche,
        summary: norm.summary,
        tags: norm.tags,
        backgroundMode: norm.backgroundMode,
        resolution: norm.resolution,
        aspectRatio: norm.aspectRatio,
        fps: norm.fps,
        durationSec: norm.durationSec,
        loopMode: norm.loopMode,
        exportFilename: norm.exportFilename,
        thumbnailFilename: norm.thumbnailFilename,
        status: norm.status,
        code,
        createdAt: norm.createdAt,
        updatedAt: norm.updatedAt,
      },
      overrideRoot
    );
    totalCount = saved.count;
    importedCount++;

    if (typeof rawObj.thumbnailBase64 === 'string' && rawObj.thumbnailBase64.includes('base64,')) {
      const b64 = rawObj.thumbnailBase64.split('base64,').pop() || '';
      if (b64) {
        try {
          saveCatalogThumbnailBuffer(norm.id, Buffer.from(b64, 'base64'), overrideRoot);
        } catch {
          // ignore
        }
      }
    }
  }

  return { importedCount, totalCount };
}

export function loadCatalogSceneCode(id: string, overrideRoot?: string): string | null {
  const cleanId = id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleanId) return null;
  const dirs = resolveVideoOutputDirs({ overrideRoot });
  const scenesDir = path.join(dirs.rootDir, CATALOG_SCENES_DIRNAME);
  const sceneFile = path.join(scenesDir, `${cleanId}.js`);
  assertPathInsideDir(scenesDir, sceneFile);
  if (!fs.existsSync(sceneFile)) return null;
  try {
    return fs.readFileSync(sceneFile, 'utf8');
  } catch {
    return null;
  }
}

export function appendVideoCatalogEntry(
  input: AppendVideoCatalogInput,
  overrideRoot?: string
): { entry: VideoCatalogEntry; catalogPath: string; count: number } {
  const existing = loadVideoCatalog(overrideRoot);
  const cleanId =
    input.id?.trim().slice(0, 80) ||
    `vid_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  let hasSavedCode = Boolean(input.code && input.code.trim().length > 0);
  if (hasSavedCode && input.code) {
    saveCatalogSceneCode(cleanId, input.code, overrideRoot);
  } else if (loadCatalogSceneCode(cleanId, overrideRoot)) {
    hasSavedCode = true;
  }

  const existingEntry = existing.find((item) => item.id === cleanId);
  const nowIso = new Date().toISOString();
  const nextStatus: VideoCatalogEntryStatus =
    input.status === 'exported'
      ? 'exported'
      : existingEntry?.status === 'exported' && !input.status
        ? 'exported'
        : input.status ?? existingEntry?.status ?? 'exported';
  const expectedThumbName = `${cleanId.replace(/[^a-zA-Z0-9_-]/g, '_')}.jpg`;
  const existingThumbOnDisk = resolveCatalogThumbnailPath(
    input.thumbnailFilename || existingEntry?.thumbnailFilename || expectedThumbName,
    overrideRoot
  );

  const entry: VideoCatalogEntry = {
    id: cleanId,
    title: input.title.trim().slice(0, 120) || 'Untitled Procedural Video',
    engine: input.engine,
    niche: (input.niche ?? existingEntry?.niche ?? '').trim().slice(0, 64),
    summary: (input.summary ?? existingEntry?.summary ?? '').trim().slice(0, 320),
    tags: (input.tags ?? existingEntry?.tags ?? [])
      .map((t) => t.trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 16),
    backgroundMode: input.backgroundMode,
    resolution: input.resolution,
    aspectRatio: input.aspectRatio === '9:16' ? '9:16' : '16:9',
    fps: input.fps,
    durationSec: input.durationSec,
    loopMode: input.loopMode,
    exportFilename: (input.exportFilename || existingEntry?.exportFilename || '').trim().slice(0, 200),
    thumbnailFilename:
      input.thumbnailFilename ||
      existingEntry?.thumbnailFilename ||
      (existingThumbOnDisk ? expectedThumbName : undefined),
    status: nextStatus,
    hasSavedCode,
    createdAt: input.createdAt || existingEntry?.createdAt || nowIso,
    updatedAt: input.updatedAt || nowIso,
  };

  const deduped = existing.filter((item) => item.id !== entry.id);
  const next = [entry, ...deduped];
  const catalogPath = saveVideoCatalog(next, overrideRoot);
  return { entry, catalogPath, count: next.length };
}

export function deleteVideoCatalogEntry(
  id: string,
  overrideRoot?: string
): { deleted: boolean; count: number; catalogPath: string } {
  const targetId = id.trim();
  const existing = loadVideoCatalog(overrideRoot);
  const next = existing.filter((item) => item.id !== targetId);
  const deleted = next.length !== existing.length;
  const catalogPath = deleted
    ? saveVideoCatalog(next, overrideRoot)
    : getVideoCatalogPath(overrideRoot);
  const cleanId = targetId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (cleanId) {
    const dirs = resolveVideoOutputDirs({ overrideRoot });
    const sceneFile = path.join(dirs.rootDir, CATALOG_SCENES_DIRNAME, `${cleanId}.js`);
    try {
      assertPathInsideDir(path.join(dirs.rootDir, CATALOG_SCENES_DIRNAME), sceneFile);
      if (fs.existsSync(sceneFile)) fs.unlinkSync(sceneFile);
    } catch {
      // ignore
    }
    const thumbFile = path.join(dirs.rootDir, CATALOG_THUMBS_DIRNAME, `${cleanId}.jpg`);
    try {
      assertPathInsideDir(path.join(dirs.rootDir, CATALOG_THUMBS_DIRNAME), thumbFile);
      if (fs.existsSync(thumbFile)) fs.unlinkSync(thumbFile);
    } catch {
      // ignore
    }
  }
  return { deleted, count: next.length, catalogPath };
}

export function filterVideoCatalog(
  entries: VideoCatalogEntry[],
  filter?: {
    query?: string;
    engine?: VideoEngineMode;
    niche?: string;
    backgroundMode?: VideoBackgroundMode;
    limit?: number;
  }
): VideoCatalogEntry[] {
  let out = entries;
  if (filter?.engine) {
    out = out.filter((e) => e.engine === filter.engine);
  }
  if (filter?.backgroundMode) {
    out = out.filter((e) => e.backgroundMode === filter.backgroundMode);
  }
  if (filter?.niche && filter.niche.trim()) {
    const qNiche = filter.niche.trim().toLowerCase();
    out = out.filter((e) => e.niche.toLowerCase().includes(qNiche));
  }
  if (filter?.query && filter.query.trim()) {
    const q = filter.query.trim().toLowerCase();
    out = out.filter(
      (e) =>
        e.title.toLowerCase().includes(q) ||
        e.niche.toLowerCase().includes(q) ||
        e.summary.toLowerCase().includes(q) ||
        e.exportFilename.toLowerCase().includes(q) ||
        e.tags.some((t) => t.toLowerCase().includes(q))
    );
  }
  if (filter?.limit && filter.limit > 0) {
    out = out.slice(0, filter.limit);
  }
  return out;
}

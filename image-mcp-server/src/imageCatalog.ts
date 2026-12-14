import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathInsideDir,
  ensureImageOutputDirs,
  resolveImageOutputDirs,
} from './outputPaths.js';
import type {
  ImageBackgroundMode,
  ImageDimensionPreset,
  ImageEngineMode,
  ImageOutputFormat,
} from './sessionState.js';

export type ImageCatalogEntryStatus = 'draft' | 'exported';

export interface ImageCatalogEntry {
  id: string;
  title: string;
  engine: ImageEngineMode;
  niche: string;
  summary: string;
  tags: string[];
  preset: ImageDimensionPreset;
  width: number;
  height: number;
  backgroundMode: ImageBackgroundMode;
  format: ImageOutputFormat;
  seedPhase: number;
  exportFilename: string;
  thumbnailFilename?: string;
  status?: ImageCatalogEntryStatus;
  hasSavedCode?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface AppendImageCatalogInput {
  id?: string;
  title: string;
  engine: ImageEngineMode;
  niche?: string;
  summary?: string;
  tags?: string[];
  preset: ImageDimensionPreset;
  width: number;
  height: number;
  backgroundMode: ImageBackgroundMode;
  format: ImageOutputFormat;
  seedPhase?: number;
  exportFilename: string;
  thumbnailFilename?: string;
  status?: ImageCatalogEntryStatus;
  code?: string;
  createdAt?: string;
  updatedAt?: string;
}

export const IMAGE_CATALOG_FILENAME = 'image-catalog.json';
export const CATALOG_SCENES_DIRNAME = 'catalog-scenes';
export const CATALOG_THUMBS_DIRNAME = 'catalog-thumbs';

export function getImageCatalogPath(overrideRoot?: string): string {
  const dirs = resolveImageOutputDirs({ overrideRoot });
  const catalogPath = path.join(dirs.rootDir, IMAGE_CATALOG_FILENAME);
  assertPathInsideDir(dirs.rootDir, catalogPath);
  return catalogPath;
}

function normalizeEntry(raw: unknown): ImageCatalogEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : '';
  if (!id || !title) return null;

  const engine: ImageEngineMode = obj.engine === '3d-webgl' ? '3d-webgl' : '2d-canvas';
  const backgroundMode: ImageBackgroundMode =
    obj.backgroundMode === 'black' || obj.backgroundMode === 'transparent'
      ? obj.backgroundMode
      : 'studio';
  const format: ImageOutputFormat =
    backgroundMode === 'transparent' || obj.format === 'png' ? 'png' : 'jpg';
  const preset: ImageDimensionPreset =
    obj.preset === '3:2-photo' ||
    obj.preset === '1:1-square' ||
    obj.preset === '2:3-portrait' ||
    obj.preset === '16:9-8k' ||
    obj.preset === '3:1-banner' ||
    obj.preset === 'custom'
      ? obj.preset
      : '16:9-wallpaper';
  const width = Math.max(640, Math.min(12000, Math.round(Number(obj.width) || 6720)));
  const height = Math.max(640, Math.min(12000, Math.round(Number(obj.height) || 3780)));
  const seedPhase = Number.isFinite(Number(obj.seedPhase)) ? Number(obj.seedPhase) : 0;
  const tags = Array.isArray(obj.tags)
    ? obj.tags
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim().slice(0, 40))
        .slice(0, 16)
    : [];
  const status: ImageCatalogEntryStatus = obj.status === 'draft' ? 'draft' : 'exported';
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
    preset,
    width,
    height,
    backgroundMode,
    format,
    seedPhase,
    exportFilename: typeof obj.exportFilename === 'string' ? obj.exportFilename.trim().slice(0, 200) : '',
    thumbnailFilename:
      typeof obj.thumbnailFilename === 'string' ? obj.thumbnailFilename.trim().slice(0, 120) : undefined,
    status,
    hasSavedCode: Boolean(obj.hasSavedCode),
    createdAt,
    updatedAt,
  };
}

export function loadImageCatalog(overrideRoot?: string): ImageCatalogEntry[] {
  const catalogPath = getImageCatalogPath(overrideRoot);
  if (!fs.existsSync(catalogPath)) return [];
  try {
    const raw = fs.readFileSync(catalogPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown[] }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : [];
    const entries: ImageCatalogEntry[] = [];
    for (const item of list) {
      const normalized = normalizeEntry(item);
      if (normalized) entries.push(normalized);
    }
    return entries.sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
  } catch {
    return [];
  }
}

export function getImageCatalogCount(overrideRoot?: string): number {
  return loadImageCatalog(overrideRoot).length;
}

function syncImageUnifiedBackupIfLive(overrideRoot?: string): void {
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
          video: existing.video ?? { count: 0, entries: [] },
          image: { count: bundle.entries.length, entries: bundle.entries },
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

function saveImageCatalog(entries: ImageCatalogEntry[], overrideRoot?: string): string {
  const dirs = ensureImageOutputDirs(resolveImageOutputDirs({ overrideRoot }));
  const catalogPath = path.join(dirs.rootDir, IMAGE_CATALOG_FILENAME);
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
  syncImageUnifiedBackupIfLive(overrideRoot);
  return catalogPath;
}

export function saveCatalogSceneCode(id: string, code: string, overrideRoot?: string): string | null {
  const cleanId = id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleanId || !code.trim()) return null;
  const dirs = ensureImageOutputDirs(resolveImageOutputDirs({ overrideRoot }));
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
  const dirs = ensureImageOutputDirs(resolveImageOutputDirs({ overrideRoot }));
  const thumbsDir = path.join(dirs.rootDir, CATALOG_THUMBS_DIRNAME);
  fs.mkdirSync(thumbsDir, { recursive: true });
  const thumbFileName = `${cleanId}.jpg`;
  const thumbPath = path.join(thumbsDir, thumbFileName);
  assertPathInsideDir(thumbsDir, thumbPath);
  fs.writeFileSync(thumbPath, jpgBuffer);

  const existing = loadImageCatalog(overrideRoot);
  const idx = existing.findIndex((e) => e.id === cleanId);
  if (idx >= 0 && existing[idx].thumbnailFilename !== thumbFileName) {
    existing[idx] = { ...existing[idx], thumbnailFilename: thumbFileName };
    saveImageCatalog(existing, overrideRoot);
  } else {
    syncImageUnifiedBackupIfLive(overrideRoot);
  }
  return thumbFileName;
}

export function resolveCatalogThumbnailPath(fileName: string, overrideRoot?: string): string | null {
  const safeName = path.basename(fileName);
  if (!safeName || safeName !== fileName || safeName.includes('..')) return null;
  const dirs = resolveImageOutputDirs({ overrideRoot });
  const thumbsDir = path.join(dirs.rootDir, CATALOG_THUMBS_DIRNAME);
  const target = path.join(thumbsDir, safeName);
  try {
    assertPathInsideDir(thumbsDir, target);
    return fs.existsSync(target) ? target : null;
  } catch {
    return null;
  }
}

export interface ExportedImageCatalogBackupItem extends ImageCatalogEntry {
  code?: string;
  thumbnailBase64?: string;
}

export function exportCatalogBackupBundle(overrideRoot?: string): {
  version: number;
  exportedAt: string;
  entries: ExportedImageCatalogBackupItem[];
} {
  const entries = loadImageCatalog(overrideRoot);
  const fullEntries: ExportedImageCatalogBackupItem[] = entries.map((entry) => {
    const code = loadCatalogSceneCode(entry.id, overrideRoot) ?? undefined;
    let thumbnailBase64: string | undefined;
    if (entry.thumbnailFilename) {
      const thumbPath = resolveCatalogThumbnailPath(entry.thumbnailFilename, overrideRoot);
      if (thumbPath) {
        try {
          thumbnailBase64 = fs.readFileSync(thumbPath).toString('base64');
        } catch {
          // ignore
        }
      }
    }
    return { ...entry, code, thumbnailBase64 };
  });
  return { version: 1, exportedAt: new Date().toISOString(), entries: fullEntries };
}

export function importCatalogBackupBundle(
  rawBundle: unknown,
  overrideRoot?: string
): { importedCount: number; totalCount: number } {
  if (!rawBundle || typeof rawBundle !== 'object') {
    throw new Error('Invalid backup bundle: expected JSON object.');
  }
  const obj = rawBundle as { entries?: unknown[] };
  if (!Array.isArray(obj.entries)) {
    throw new Error('Invalid backup bundle: missing entries array.');
  }
  let importedCount = 0;
  for (const item of obj.entries) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const norm = normalizeEntry(raw);
    if (!norm) continue;
    const code = typeof raw.code === 'string' && raw.code.trim() ? raw.code : undefined;
    appendImageCatalogEntry(
      {
        id: norm.id,
        title: norm.title,
        engine: norm.engine,
        niche: norm.niche,
        summary: norm.summary,
        tags: norm.tags,
        preset: norm.preset,
        width: norm.width,
        height: norm.height,
        backgroundMode: norm.backgroundMode,
        format: norm.format,
        seedPhase: norm.seedPhase,
        exportFilename: norm.exportFilename,
        thumbnailFilename: norm.thumbnailFilename,
        status: norm.status,
        code,
        createdAt: norm.createdAt,
        updatedAt: norm.updatedAt,
      },
      overrideRoot
    );
    if (typeof raw.thumbnailBase64 === 'string' && raw.thumbnailBase64.trim()) {
      try {
        saveCatalogThumbnailBuffer(norm.id, Buffer.from(raw.thumbnailBase64, 'base64'), overrideRoot);
      } catch {
        // ignore invalid thumb
      }
    }
    importedCount++;
  }
  return { importedCount, totalCount: getImageCatalogCount(overrideRoot) };
}

export function loadCatalogSceneCode(id: string, overrideRoot?: string): string | null {
  const cleanId = id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleanId) return null;
  const dirs = resolveImageOutputDirs({ overrideRoot });
  const scenesDir = path.join(dirs.rootDir, CATALOG_SCENES_DIRNAME);
  const sceneFile = path.join(scenesDir, `${cleanId}.js`);
  try {
    assertPathInsideDir(scenesDir, sceneFile);
    if (!fs.existsSync(sceneFile)) return null;
    return fs.readFileSync(sceneFile, 'utf8');
  } catch {
    return null;
  }
}

export function deleteImageCatalogEntry(
  id: string,
  overrideRoot?: string
): { removed: boolean; entry?: ImageCatalogEntry; totalCount: number } {
  const cleanId = id.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleanId) return { removed: false, totalCount: getImageCatalogCount(overrideRoot) };
  const existing = loadImageCatalog(overrideRoot);
  const targetIdx = existing.findIndex((e) => e.id === cleanId || e.id === id.trim());
  if (targetIdx < 0) return { removed: false, totalCount: existing.length };

  const [removedEntry] = existing.splice(targetIdx, 1);
  saveImageCatalog(existing, overrideRoot);

  const dirs = resolveImageOutputDirs({ overrideRoot });
  const scenesDir = path.join(dirs.rootDir, CATALOG_SCENES_DIRNAME);
  const thumbsDir = path.join(dirs.rootDir, CATALOG_THUMBS_DIRNAME);
  try {
    const sf = path.join(scenesDir, `${removedEntry.id}.js`);
    if (fs.existsSync(sf)) fs.unlinkSync(sf);
  } catch { /* ignore */ }
  if (removedEntry.thumbnailFilename) {
    try {
      const tf = path.join(thumbsDir, removedEntry.thumbnailFilename);
      if (fs.existsSync(tf)) fs.unlinkSync(tf);
    } catch { /* ignore */ }
  }
  return { removed: true, entry: removedEntry, totalCount: existing.length };
}

export function appendImageCatalogEntry(
  input: AppendImageCatalogInput,
  overrideRoot?: string
): { entry: ImageCatalogEntry; catalogPath: string; totalCount: number } {
  const existing = loadImageCatalog(overrideRoot);
  const cleanId = (
    input.id ||
    `${input.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32)}-${crypto.randomBytes(3).toString('hex')}`
  ).replace(/[^a-zA-Z0-9_-]/g, '_');

  const prev = existing.find((e) => e.id === cleanId);
  let hasSavedCode = prev?.hasSavedCode ?? false;
  if (input.code && input.code.trim()) {
    saveCatalogSceneCode(cleanId, input.code, overrideRoot);
    hasSavedCode = true;
  }
  const nowIso = new Date().toISOString();
  const nextStatus: ImageCatalogEntryStatus =
    input.status === 'exported' || prev?.status === 'exported' ? 'exported' : 'draft';

  const normalized = normalizeEntry({
    id: cleanId,
    title: input.title,
    engine: input.engine,
    niche: input.niche ?? prev?.niche ?? '',
    summary: input.summary ?? prev?.summary ?? '',
    tags: input.tags ?? prev?.tags ?? [],
    preset: input.preset,
    width: input.width,
    height: input.height,
    backgroundMode: input.backgroundMode,
    format: input.format,
    seedPhase: input.seedPhase ?? prev?.seedPhase ?? 0,
    exportFilename: input.exportFilename || prev?.exportFilename || '',
    thumbnailFilename: input.thumbnailFilename ?? prev?.thumbnailFilename,
    status: nextStatus,
    hasSavedCode,
    createdAt: input.createdAt || prev?.createdAt || nowIso,
    updatedAt: input.updatedAt || nowIso,
  });

  if (!normalized) {
    throw new Error('Failed to create normalized image catalog entry.');
  }
  const filtered = existing.filter((e) => e.id !== cleanId);
  const nextEntries = [normalized, ...filtered];
  const catalogPath = saveImageCatalog(nextEntries, overrideRoot);
  return { entry: normalized, catalogPath, totalCount: nextEntries.length };
}

export function filterImageCatalog(
  entries: ImageCatalogEntry[],
  opts?: { query?: string; engine?: ImageEngineMode; niche?: string; status?: ImageCatalogEntryStatus }
): ImageCatalogEntry[] {
  const q = opts?.query?.trim().toLowerCase() ?? '';
  const niche = opts?.niche?.trim().toLowerCase() ?? '';
  return entries.filter((entry) => {
    if (opts?.engine && entry.engine !== opts.engine) return false;
    if (opts?.status && (entry.status ?? 'exported') !== opts.status) return false;
    if (niche && !entry.niche.toLowerCase().includes(niche)) return false;
    if (q) {
      const hay = [entry.id, entry.title, entry.niche, entry.summary, ...entry.tags]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

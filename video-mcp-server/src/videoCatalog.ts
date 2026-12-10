import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathInsideDir,
  ensureVideoOutputDirs,
  resolveVideoOutputDirs,
} from './outputPaths.js';
import type {
  VideoBackgroundMode,
  VideoEngineMode,
  VideoFps,
  VideoLoopMode,
  VideoResolutionPreset,
} from './sessionState.js';

export interface VideoCatalogEntry {
  id: string;
  title: string;
  engine: VideoEngineMode;
  niche: string;
  summary: string;
  tags: string[];
  backgroundMode: VideoBackgroundMode;
  resolution: VideoResolutionPreset;
  fps: VideoFps;
  durationSec: number;
  loopMode: VideoLoopMode;
  exportFilename: string;
  createdAt: string;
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
  fps: VideoFps;
  durationSec: number;
  loopMode: VideoLoopMode;
  exportFilename: string;
  createdAt?: string;
}

export const VIDEO_CATALOG_FILENAME = 'video-catalog.json';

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

  return {
    id: id.slice(0, 80),
    title: title.slice(0, 120),
    engine,
    niche: typeof obj.niche === 'string' ? obj.niche.trim().slice(0, 64) : '',
    summary: typeof obj.summary === 'string' ? obj.summary.trim().slice(0, 320) : '',
    tags,
    backgroundMode,
    resolution,
    fps,
    durationSec,
    loopMode,
    exportFilename: typeof obj.exportFilename === 'string' ? obj.exportFilename.trim().slice(0, 200) : '',
    createdAt:
      typeof obj.createdAt === 'string' && obj.createdAt.trim()
        ? obj.createdAt.trim()
        : new Date().toISOString(),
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
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

export function getVideoCatalogCount(overrideRoot?: string): number {
  return loadVideoCatalog(overrideRoot).length;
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
  fs.writeFileSync(catalogPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return catalogPath;
}

export function appendVideoCatalogEntry(
  input: AppendVideoCatalogInput,
  overrideRoot?: string
): { entry: VideoCatalogEntry; catalogPath: string; count: number } {
  const existing = loadVideoCatalog(overrideRoot);
  const cleanId =
    input.id?.trim().slice(0, 80) ||
    `vid_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  const entry: VideoCatalogEntry = {
    id: cleanId,
    title: input.title.trim().slice(0, 120) || 'Untitled Procedural Video',
    engine: input.engine,
    niche: (input.niche || '').trim().slice(0, 64),
    summary: (input.summary || '').trim().slice(0, 320),
    tags: (input.tags || [])
      .map((t) => t.trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 16),
    backgroundMode: input.backgroundMode,
    resolution: input.resolution,
    fps: input.fps,
    durationSec: input.durationSec,
    loopMode: input.loopMode,
    exportFilename: input.exportFilename.trim().slice(0, 200),
    createdAt: input.createdAt || new Date().toISOString(),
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

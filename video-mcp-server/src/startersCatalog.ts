import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveRepoRoot } from './repoRoot.js';
import type { VideoBackgroundMode, VideoEngineMode, VideoLoopMode } from './sessionState.js';

export interface VideoStarterRecord {
  id: string;
  title: string;
  engine: VideoEngineMode;
  description: string;
  recommendedDurationSec: number;
  recommendedLoopMode: VideoLoopMode;
  recommendedBackgroundMode: VideoBackgroundMode;
  recommendedIntroSec: number;
  recommendedOutroSec: number;
  tags: string[];
  code: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let cachedStarters: VideoStarterRecord[] | null = null;

/**
 * Dynamically loads the single source-of-truth starter scenes from `src/video/starters/startersData.mjs`.
 * Works identically in `tsx` dev mode and compiled Node `dist/`.
 */
export async function loadVideoStartersCatalog(): Promise<VideoStarterRecord[]> {
  if (cachedStarters) return cachedStarters;
  const repoRoot = resolveRepoRoot(__dirname);
  const dataPath = path.join(repoRoot, 'src', 'video', 'starters', 'startersData.mjs');
  if (!fs.existsSync(dataPath)) {
    throw new Error(`Video starters catalog not found at ${dataPath}`);
  }
  const mod = (await import(pathToFileURL(dataPath).href)) as {
    VIDEO_STARTER_SCENES?: VideoStarterRecord[];
  };
  cachedStarters = Array.isArray(mod.VIDEO_STARTER_SCENES) ? mod.VIDEO_STARTER_SCENES : [];
  return cachedStarters;
}

export async function findVideoStarterById(id: string): Promise<VideoStarterRecord | undefined> {
  const list = await loadVideoStartersCatalog();
  const normalized = id.trim().toLowerCase();
  return list.find((s) => s.id.toLowerCase() === normalized);
}

import fs from 'node:fs';
import path from 'node:path';
import { resolveRepoRoot, resolveVideoMcpServerDir } from './repoRoot.js';

export interface DistBuildMeta {
  builtAtIso: string;
  builtAtMs: number;
  maxSourceMtimeMs: number;
  sourceFileCount: number;
}

export interface DistFreshnessResult {
  runningFromDist: boolean;
  isFresh: boolean;
  reason?: string;
  newestSourceFile?: string;
  newestSourceMtimeMs?: number;
  builtAtMs?: number;
}

function collectTsFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
}

export function getTrackedVideoMcpSourceFiles(startDir: string): string[] {
  const serverDir = resolveVideoMcpServerDir(startDir);
  const files: string[] = [];
  collectTsFiles(path.join(serverDir, 'src'), files);
  return files;
}

/**
 * Freshness guard ensuring compiled `video-mcp-server/dist/` never silently
 * drifts behind `video-mcp-server/src/` TypeScript sources.
 */
export function checkDistFreshness(startDir: string): DistFreshnessResult {
  const normalizedDir = path.resolve(startDir).replace(/\\/g, '/');
  const runningFromDist = normalizedDir.includes('/video-mcp-server/dist');
  const serverDir = resolveVideoMcpServerDir(startDir);
  const distDir = path.join(serverDir, 'dist');
  const metaPath = path.join(distDir, '.build-meta.json');
  const rootShimPath = path.join(distDir, 'index.js');

  if (!fs.existsSync(distDir) || !fs.existsSync(rootShimPath)) {
    return {
      runningFromDist,
      isFresh: false,
      reason:
        'video-mcp-server/dist/index.js is missing. Run: npm --prefix video-mcp-server run build',
    };
  }

  let builtAtMs = fs.statSync(rootShimPath).mtimeMs;
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<DistBuildMeta>;
      if (typeof meta.builtAtMs === 'number' && Number.isFinite(meta.builtAtMs)) {
        builtAtMs = meta.builtAtMs;
      }
    } catch {
      return {
        runningFromDist,
        isFresh: false,
        reason:
          'video-mcp-server/dist/.build-meta.json is unreadable. Run: npm --prefix video-mcp-server run build',
      };
    }
  } else {
    return {
      runningFromDist,
      isFresh: false,
      reason:
        'video-mcp-server/dist/.build-meta.json is missing. Run: npm --prefix video-mcp-server run build',
    };
  }

  const sources = getTrackedVideoMcpSourceFiles(startDir);
  let newestMs = 0;
  let newestFile: string | undefined;
  for (const f of sources) {
    try {
      const mtime = fs.statSync(f).mtimeMs;
      if (mtime > newestMs) {
        newestMs = mtime;
        newestFile = f;
      }
    } catch {
      // Ignore transient stat errors
    }
  }

  if (newestMs > builtAtMs + 1000) {
    const rel = newestFile
      ? path.relative(resolveRepoRoot(startDir), newestFile).replace(/\\/g, '/')
      : 'unknown';
    return {
      runningFromDist,
      isFresh: false,
      newestSourceFile: rel,
      newestSourceMtimeMs: newestMs,
      builtAtMs,
      reason: `Compiled video-mcp-server/dist/ is STALE (${rel} was modified after last build). Run: npm --prefix video-mcp-server run build`,
    };
  }

  return {
    runningFromDist,
    isFresh: true,
    newestSourceFile: newestFile
      ? path.relative(resolveRepoRoot(startDir), newestFile).replace(/\\/g, '/')
      : undefined,
    newestSourceMtimeMs: newestMs,
    builtAtMs,
  };
}

export function warnIfDistStale(startDir: string): DistFreshnessResult {
  const result = checkDistFreshness(startDir);
  if (!result.isFresh) {
    console.error(`[vectormotion-video] WARNING: ${result.reason}`);
  }
  return result;
}

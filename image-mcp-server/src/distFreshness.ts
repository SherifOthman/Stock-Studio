import fs from 'node:fs';
import path from 'node:path';
import { resolveImageMcpServerDir } from './repoRoot.js';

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

export function getTrackedImageMcpSourceFiles(startDir: string): string[] {
  const serverDir = resolveImageMcpServerDir(startDir);
  const files: string[] = [];
  collectTsFiles(path.join(serverDir, 'src'), files);
  return files;
}

/**
 * Freshness guard ensuring compiled `image-mcp-server/dist/` never silently
 * drifts behind `image-mcp-server/src/` TypeScript sources.
 */
export function checkDistFreshness(startDir: string): DistFreshnessResult {
  const normalizedDir = path.resolve(startDir).replace(/\\/g, '/');
  const runningFromDist = normalizedDir.includes('/image-mcp-server/dist');
  const serverDir = resolveImageMcpServerDir(startDir);
  const distDir = path.join(serverDir, 'dist');
  const metaPath = path.join(distDir, '.build-meta.json');
  const rootShimPath = path.join(distDir, 'index.js');

  if (!fs.existsSync(distDir) || !fs.existsSync(rootShimPath)) {
    return {
      runningFromDist,
      isFresh: false,
      reason:
        'image-mcp-server/dist/index.js is missing. Run: npm --prefix image-mcp-server run build',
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
          'image-mcp-server/dist/.build-meta.json is unreadable. Run: npm --prefix image-mcp-server run build',
      };
    }
  } else {
    return {
      runningFromDist,
      isFresh: false,
      reason:
        'image-mcp-server/dist/.build-meta.json is missing. Run: npm --prefix image-mcp-server run build',
    };
  }

  const sources = getTrackedImageMcpSourceFiles(startDir);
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
    return {
      runningFromDist,
      isFresh: false,
      reason: `Compiled image-mcp-server/dist/ is stale (${path.basename(
        newestFile || ''
      )} modified after build). Run: npm --prefix image-mcp-server run build`,
      newestSourceFile: newestFile,
      newestSourceMtimeMs: newestMs,
      builtAtMs,
    };
  }

  return {
    runningFromDist,
    isFresh: true,
    newestSourceFile: newestFile,
    newestSourceMtimeMs: newestMs,
    builtAtMs,
  };
}

export function warnIfDistStale(startDir: string): DistFreshnessResult {
  const result = checkDistFreshness(startDir);
  if (!result.isFresh && result.reason) {
    console.error(`[vectormotion-image] WARNING: ${result.reason}`);
  }
  return result;
}

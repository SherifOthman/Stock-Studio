import fs from 'node:fs';
import path from 'node:path';
import { resolveMcpServerDir, resolveRepoRoot } from './repoRoot.js';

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

export function getTrackedMcpSourceFiles(startDir: string): string[] {
  const repoRoot = resolveRepoRoot(startDir);
  const mcpDir = resolveMcpServerDir(startDir);
  const files: string[] = [];
  collectTsFiles(path.join(mcpDir, 'src'), files);

  const sharedCoreFiles = [
    path.join(repoRoot, 'src', 'core', 'types.ts'),
    path.join(repoRoot, 'src', 'core', 'document', 'svgPathTokens.ts'),
    path.join(repoRoot, 'src', 'core', 'audit', 'stockAudit.ts'),
    path.join(repoRoot, 'src', 'core', 'audit', 'seamAudit.ts'),
    path.join(repoRoot, 'src', 'core', 'audit', 'layoutPrecisionAudit.ts'),
  ];
  for (const f of sharedCoreFiles) {
    if (fs.existsSync(f)) files.push(f);
  }
  return files;
}

/**
 * Lightweight freshness guard ensuring compiled `mcp-server/dist/` never silently
 * drifts behind `mcp-server/src/` or shared `src/core/audit/*.ts` files.
 */
export function checkDistFreshness(startDir: string): DistFreshnessResult {
  const normalizedDir = path.resolve(startDir).replace(/\\/g, '/');
  const runningFromDist = normalizedDir.includes('/mcp-server/dist');
  const mcpDir = resolveMcpServerDir(startDir);
  const distDir = path.join(mcpDir, 'dist');
  const metaPath = path.join(distDir, '.build-meta.json');
  const rootShimPath = path.join(distDir, 'index.js');

  if (!fs.existsSync(distDir) || !fs.existsSync(rootShimPath)) {
    return {
      runningFromDist,
      isFresh: false,
      reason: 'mcp-server/dist/index.js is missing. Run: npm --prefix mcp-server run build',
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
        reason: 'mcp-server/dist/.build-meta.json is unreadable. Run: npm --prefix mcp-server run build',
      };
    }
  } else {
    return {
      runningFromDist,
      isFresh: false,
      reason: 'mcp-server/dist/.build-meta.json is missing (legacy dist build). Run: npm --prefix mcp-server run build',
    };
  }

  const sources = getTrackedMcpSourceFiles(startDir);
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

  // Allow 1000ms filesystem timestamp granularity tolerance
  if (newestMs > builtAtMs + 1000) {
    const rel = newestFile ? path.relative(resolveRepoRoot(startDir), newestFile).replace(/\\/g, '/') : 'unknown';
    return {
      runningFromDist,
      isFresh: false,
      newestSourceFile: rel,
      newestSourceMtimeMs: newestMs,
      builtAtMs,
      reason: `Compiled mcp-server/dist/ is STALE (${rel} was modified after last build). Run: npm --prefix mcp-server run build`,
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
    console.error(`[vectormotion-mcp] WARNING: ${result.reason}`);
  }
  return result;
}

import fs from 'node:fs';
import path from 'node:path';
import { resolveHubMcpServerDir } from './repoRoot.js';

export interface DistFreshnessResult {
  isFresh: boolean;
  reason?: string;
}

function collectTsFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
  }
}

export function checkDistFreshness(startDir: string): DistFreshnessResult {
  const serverDir = resolveHubMcpServerDir(startDir);
  const distDir = path.join(serverDir, 'dist');
  const metaPath = path.join(distDir, '.build-meta.json');
  if (!fs.existsSync(metaPath)) return { isFresh: false, reason: 'unified-mcp-server/dist/.build-meta.json missing.' };
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { builtAtMs?: number };
    const sources: string[] = [];
    collectTsFiles(path.join(serverDir, 'src'), sources);
    let newest = 0;
    for (const s of sources) newest = Math.max(newest, fs.statSync(s).mtimeMs);
    if (newest > (meta.builtAtMs ?? 0) + 1000) {
      return { isFresh: false, reason: 'unified-mcp-server/dist/ is stale. Run build.' };
    }
    return { isFresh: true };
  } catch {
    return { isFresh: false, reason: 'Failed reading dist metadata.' };
  }
}

export function warnIfDistStale(startDir: string): void {
  const res = checkDistFreshness(startDir);
  if (!res.isFresh && res.reason) console.error(`[vectormotion-hub] WARNING: ${res.reason}`);
}

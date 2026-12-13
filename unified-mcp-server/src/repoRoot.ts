import fs from 'node:fs';
import path from 'node:path';

export function resolveRepoRoot(startDir: string): string {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(cur, 'vite.config.ts')) ||
      (fs.existsSync(path.join(cur, 'package.json')) &&
        fs.existsSync(path.join(cur, 'unified-mcp-server', 'package.json')))
    ) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir, '..', '..');
}

export function resolveHubMcpServerDir(startDir: string): string {
  return path.join(resolveRepoRoot(startDir), 'unified-mcp-server');
}

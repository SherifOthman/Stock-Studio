import fs from 'node:fs';
import path from 'node:path';

/**
 * Walks upward from `__dirname` to reliably locate the repository root
 * whether running via `tsx` from `mcp-server/src/` or compiled JS from
 * `mcp-server/dist/mcp-server/src/`.
 */
export function resolveRepoRoot(startDir: string): string {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(cur, 'vite.config.ts')) ||
      (fs.existsSync(path.join(cur, 'package.json')) &&
        fs.existsSync(path.join(cur, 'mcp-server', 'package.json')))
    ) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir, '..', '..');
}

export function resolveMcpServerDir(startDir: string): string {
  return path.join(resolveRepoRoot(startDir), 'mcp-server');
}

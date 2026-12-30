#!/usr/bin/env node
/**
 * Cleanly builds `mcp-server/dist/` from TypeScript sources, writes root ESM entry shims
 * (`dist/index.js`, `dist/stdio.js`, `dist/httpServer.js`) so `node mcp-server/dist/index.js`
 * always boots the freshly compiled `dist/mcp-server/src/` bundle, and stamps
 * `dist/.build-meta.json` for runtime freshness detection.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mcpDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(mcpDir, '..');
const distDir = path.join(mcpDir, 'dist');

function collectTsFiles(dir, out) {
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

// 1. Clean stale dist directory completely so orphaned root *.js files never survive
fs.rmSync(distDir, { recursive: true, force: true });

// 2. Run tsc typecheck + emit via node directly (safe for workspace paths containing spaces on Windows)
const tscJs = path.join(mcpDir, 'node_modules', 'typescript', 'bin', 'tsc');
if (!fs.existsSync(tscJs)) {
  throw new Error(`TypeScript compiler not found at ${tscJs}. Run: npm --prefix mcp-server install`);
}
execFileSync(process.execPath, [tscJs, '--noEmit'], { cwd: mcpDir, stdio: 'inherit' });
execFileSync(process.execPath, [tscJs], { cwd: mcpDir, stdio: 'inherit' });

// 3. Verify compiled entrypoint exists
const compiledIndex = path.join(distDir, 'mcp-server', 'src', 'index.js');
if (!fs.existsSync(compiledIndex)) {
  throw new Error(`Expected compiled entrypoint at ${compiledIndex}, but it was not generated.`);
}

// Rewrite ../../shared/ imports inside dist/mcp-server/src/ to reach repo-root shared/
for (const rel of ['httpServer.js', 'bridge.js', 'tools.js']) {
  const filePath = path.join(distDir, 'mcp-server', 'src', rel);
  if (fs.existsSync(filePath)) {
    fs.writeFileSync(
      filePath,
      fs.readFileSync(filePath, 'utf8').replaceAll("from '../../shared/", "from '../../../../shared/")
    );
  }
}

// 4. Write thin root ESM shims so `node mcp-server/dist/index.js` stays 100% compatible with mcp_config.json
fs.writeFileSync(
  path.join(distDir, 'index.js'),
  "import './mcp-server/src/index.js';\n",
  'utf8'
);
fs.writeFileSync(
  path.join(distDir, 'stdio.js'),
  "export * from './mcp-server/src/stdio.js';\nimport './mcp-server/src/stdio.js';\n",
  'utf8'
);
fs.writeFileSync(
  path.join(distDir, 'httpServer.js'),
  "export * from './mcp-server/src/httpServer.js';\nimport './mcp-server/src/httpServer.js';\n",
  'utf8'
);

// 5. Write freshness metadata stamp
const trackedFiles = [];
collectTsFiles(path.join(mcpDir, 'src'), trackedFiles);
for (const rel of [
  ['src', 'core', 'types.ts'],
  ['src', 'core', 'document', 'svgPathTokens.ts'],
  ['src', 'core', 'audit', 'stockAudit.ts'],
  ['src', 'core', 'audit', 'seamAudit.ts'],
  ['src', 'core', 'audit', 'layoutPrecisionAudit.ts'],
]) {
  const full = path.join(repoRoot, ...rel);
  if (fs.existsSync(full)) trackedFiles.push(full);
}

let maxSourceMtimeMs = 0;
for (const f of trackedFiles) {
  const m = fs.statSync(f).mtimeMs;
  if (m > maxSourceMtimeMs) maxSourceMtimeMs = m;
}

const nowMs = Math.max(Date.now(), Math.ceil(maxSourceMtimeMs));
const meta = {
  builtAtIso: new Date(nowMs).toISOString(),
  builtAtMs: nowMs,
  maxSourceMtimeMs,
  sourceFileCount: trackedFiles.length,
};
fs.writeFileSync(path.join(distDir, '.build-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
console.log(`[vectormotion-mcp] Built fresh dist/ (${trackedFiles.length} tracked sources, builtAt=${meta.builtAtIso})`);

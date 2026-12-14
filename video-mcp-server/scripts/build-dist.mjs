#!/usr/bin/env node
/**
 * Cleanly builds `video-mcp-server/dist/` from TypeScript sources, writes root ESM entry shims
 * (`dist/index.js`, `dist/stdio.js`, `dist/httpServer.js`) so `node video-mcp-server/dist/index.js`
 * always boots the freshly compiled `dist/src/` bundle, and stamps `dist/.build-meta.json`
 * for runtime freshness detection.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverDir = path.resolve(__dirname, '..');
const distDir = path.join(serverDir, 'dist');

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

// 1. Clean stale dist directory completely so orphaned files never survive
fs.rmSync(distDir, { recursive: true, force: true });

// 2. Run tsc typecheck + emit via node directly (safe for workspace paths containing spaces on Windows)
const tscJs = path.join(serverDir, 'node_modules', 'typescript', 'bin', 'tsc');
if (!fs.existsSync(tscJs)) {
  throw new Error(
    `TypeScript compiler not found at ${tscJs}. Run: npm --prefix video-mcp-server install`
  );
}
execFileSync(process.execPath, [tscJs, '--noEmit'], { cwd: serverDir, stdio: 'inherit' });
execFileSync(process.execPath, [tscJs], { cwd: serverDir, stdio: 'inherit' });

// Resolve the shared render coordinator from the compiled directory.
const pipelinePath = path.join(distDir, 'src', 'renderPipeline.js');
fs.writeFileSync(pipelinePath, fs.readFileSync(pipelinePath, 'utf8').replace('../../shared/renderHost.mjs', '../../../shared/renderHost.mjs'));

// 3. Verify compiled entrypoint exists
const compiledIndex = path.join(distDir, 'src', 'index.js');
if (!fs.existsSync(compiledIndex)) {
  throw new Error(`Expected compiled entrypoint at ${compiledIndex}, but it was not generated.`);
}

// 4. Write thin root ESM shims for direct node execution
fs.writeFileSync(path.join(distDir, 'index.js'), "import './src/index.js';\n", 'utf8');
fs.writeFileSync(
  path.join(distDir, 'stdio.js'),
  "export * from './src/stdio.js';\nimport './src/stdio.js';\n",
  'utf8'
);
fs.writeFileSync(
  path.join(distDir, 'httpServer.js'),
  "export * from './src/httpServer.js';\nimport './src/httpServer.js';\n",
  'utf8'
);

// 5. Write freshness metadata stamp
const trackedFiles = [];
collectTsFiles(path.join(serverDir, 'src'), trackedFiles);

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
fs.writeFileSync(
  path.join(distDir, '.build-meta.json'),
  JSON.stringify(meta, null, 2) + '\n',
  'utf8'
);
console.log(
  `[vectormotion-video] Built fresh dist/ (${trackedFiles.length} tracked sources, builtAt=${meta.builtAtIso})`
);

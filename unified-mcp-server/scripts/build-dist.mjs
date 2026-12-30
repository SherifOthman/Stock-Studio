#!/usr/bin/env node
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
    if (entry.isDirectory()) collectTsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
  }
}

fs.rmSync(distDir, { recursive: true, force: true });
const tscJs = path.join(serverDir, 'node_modules', 'typescript', 'bin', 'tsc');
if (!fs.existsSync(tscJs)) throw new Error(`TypeScript not found at ${tscJs}. Run: npm --prefix unified-mcp-server install`);
execFileSync(process.execPath, [tscJs, '--noEmit'], { cwd: serverDir, stdio: 'inherit' });
execFileSync(process.execPath, [tscJs], { cwd: serverDir, stdio: 'inherit' });

for (const rel of ['httpServer.js', 'hubClient.js', 'tools.js']) {
  const filePath = path.join(distDir, 'src', rel);
  if (fs.existsSync(filePath)) {
    fs.writeFileSync(
      filePath,
      fs.readFileSync(filePath, 'utf8').replaceAll("from '../../shared/", "from '../../../shared/")
    );
  }
}

fs.writeFileSync(path.join(distDir, 'index.js'), "import './src/httpServer.js';\n", 'utf8');
const trackedFiles = [];
collectTsFiles(path.join(serverDir, 'src'), trackedFiles);
let maxSourceMtimeMs = 0;
for (const f of trackedFiles) maxSourceMtimeMs = Math.max(maxSourceMtimeMs, fs.statSync(f).mtimeMs);
const nowMs = Math.max(Date.now(), Math.ceil(maxSourceMtimeMs));
const meta = { builtAtIso: new Date(nowMs).toISOString(), builtAtMs: nowMs, maxSourceMtimeMs, sourceFileCount: trackedFiles.length };
fs.writeFileSync(path.join(distDir, '.build-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
console.log(`[vectormotion-hub] Built fresh dist/ (${trackedFiles.length} tracked sources)`);

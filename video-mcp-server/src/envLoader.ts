import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveRepoRoot, resolveVideoMcpServerDir } from './repoRoot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VIDEO_MCP_DIR = resolveVideoMcpServerDir(__dirname);
const REPO_ROOT = resolveRepoRoot(__dirname);
const VIDEO_ENV_PATH = path.join(VIDEO_MCP_DIR, '.env');
const SVG_SHARED_ENV_PATH = path.join(REPO_ROOT, 'mcp-server', '.env');

let loaded = false;

function parseEnvFile(filePath: string, allowKeys?: Set<string>): void {
  if (!fs.existsSync(filePath)) return;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (allowKeys && !allowKeys.has(key)) continue;
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.error(`[vectormotion-video] Failed reading ${filePath}:`, err);
  }
}

/**
 * Zero-dependency loader for `video-mcp-server/.env`.
 * Optionally reads tunnel domain hints (read-only) from `mcp-server/.env` if unset locally,
 * without ever modifying or coupling to SVG Studio configuration.
 */
export function loadVideoMcpEnv(): void {
  if (loaded) return;
  loaded = true;
  parseEnvFile(VIDEO_ENV_PATH);
  parseEnvFile(SVG_SHARED_ENV_PATH, new Set(['TAILSCALE_DOMAIN', 'NGROK_DOMAIN']));
}

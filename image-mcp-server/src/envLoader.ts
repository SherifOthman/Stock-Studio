import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveImageMcpServerDir, resolveRepoRoot } from './repoRoot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IMAGE_MCP_DIR = resolveImageMcpServerDir(__dirname);
const REPO_ROOT = resolveRepoRoot(__dirname);
const IMAGE_ENV_PATH = path.join(IMAGE_MCP_DIR, '.env');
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
    console.error(`[vectormotion-image] Failed reading ${filePath}:`, err);
  }
}

/**
 * Zero-dependency loader for `image-mcp-server/.env`.
 * Optionally reads tunnel domain hints (read-only) from `mcp-server/.env` if unset locally.
 */
export function loadImageMcpEnv(): void {
  if (loaded) return;
  loaded = true;
  parseEnvFile(IMAGE_ENV_PATH);
  parseEnvFile(SVG_SHARED_ENV_PATH, new Set(['TAILSCALE_DOMAIN', 'NGROK_DOMAIN']));
}

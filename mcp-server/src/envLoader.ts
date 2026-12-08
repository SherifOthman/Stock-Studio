import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveMcpServerDir } from './repoRoot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MCP_SERVER_DIR = resolveMcpServerDir(__dirname);
const MCP_ENV_PATH = path.join(MCP_SERVER_DIR, '.env');

let loaded = false;

/**
 * Zero-dependency loader for `mcp-server/.env`.
 * Loads variables into `process.env` without overwriting values already set in the shell.
 */
export function loadMcpServerEnv(): void {
  if (loaded) return;
  loaded = true;

  if (!fs.existsSync(MCP_ENV_PATH)) return;

  try {
    const raw = fs.readFileSync(MCP_ENV_PATH, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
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
    console.error('[vectormotion-mcp] Failed reading mcp-server/.env:', err);
  }
}

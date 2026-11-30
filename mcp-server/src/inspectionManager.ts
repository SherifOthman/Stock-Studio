import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Works cleanly from both mcp-server/src/ (tsx) and mcp-server/dist/ (compiled js)
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_INSPECTION_DIR = path.join(REPO_ROOT, 'inspection-shots');

export interface InspectionShotImageInput {
  label: string;
  dataUrl: string;
}

export interface SaveInspectionShotsResult {
  folderPath: string;
  files: string[];
}

export function getInspectionShotsDir(overrideDir?: string): string {
  return path.resolve(overrideDir || DEFAULT_INSPECTION_DIR);
}

/**
 * Strictly sanitizes a shot label into a safe filename slug (no path separators or dots).
 */
export function sanitizeShotSlug(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'shot';
}

function assertPathConfined(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Refusing to access file outside inspection-shots directory.');
  }
}

function decodeBase64Image(dataUrl: string): Buffer {
  const match = dataUrl.match(/^data:image\/(?:jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  const rawBase64 = match ? match[1] : dataUrl.replace(/^data:[^;]+;base64,/i, '');
  const trimmed = rawBase64.replace(/\s+/g, '');
  if (!trimmed) {
    throw new Error('Inspection shot returned empty image data.');
  }
  return Buffer.from(trimmed, 'base64');
}

/**
 * Clears any previous files inside `inspection-shots/` and writes `01_<label>.jpg` ... `10_<label>.jpg`.
 */
export function saveInspectionShotsToDisk(
  shots: InspectionShotImageInput[],
  overrideDir?: string
): SaveInspectionShotsResult {
  if (!shots || shots.length === 0) {
    throw new Error('No inspection shots were rendered to save.');
  }
  if (shots.length > 10) {
    throw new Error('At most 10 inspection shots can be saved per request.');
  }

  const baseDir = getInspectionShotsDir(overrideDir);
  fs.mkdirSync(baseDir, { recursive: true });

  // Clear all previous files in inspection-shots/ cleanly (never traverse outside baseDir)
  for (const entry of fs.readdirSync(baseDir)) {
    const entryPath = path.resolve(baseDir, entry);
    assertPathConfined(baseDir, entryPath);
    try {
      const stat = fs.lstatSync(entryPath);
      if (stat.isFile() || stat.isSymbolicLink()) {
        fs.unlinkSync(entryPath);
      }
    } catch {
      // Ignore transient unlink errors
    }
  }

  const files: string[] = [];
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const indexStr = String(i + 1).padStart(2, '0');
    const slug = sanitizeShotSlug(shot.label);
    const filename = `${indexStr}_${slug}.jpg`;
    const fullPath = path.resolve(baseDir, filename);
    assertPathConfined(baseDir, fullPath);

    const bytes = decodeBase64Image(shot.dataUrl);
    fs.writeFileSync(fullPath, bytes);
    files.push(filename);
  }

  return {
    folderPath: baseDir,
    files,
  };
}

/**
 * Opens `inspection-shots/` in the host OS file manager (`explorer.exe` on Windows, `open` on macOS, `xdg-open` on Linux)
 * using direct argv spawning (`shell: false`) so no shell interpolation can ever occur.
 */
export function openInspectionFolderInOS(overrideDir?: string): {
  opened: boolean;
  folderPath: string;
  platform: NodeJS.Platform;
  error?: string;
} {
  const folderPath = getInspectionShotsDir(overrideDir);
  fs.mkdirSync(folderPath, { recursive: true });

  const platform = process.platform;
  const cmd = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open';

  try {
    const child = spawn(cmd, [folderPath], {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
    });
    child.on('error', () => {
      // Ignore headless OS errors where no GUI file manager exists
    });
    child.unref();
    return { opened: true, folderPath, platform };
  } catch (err) {
    return {
      opened: false,
      folderPath,
      platform,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

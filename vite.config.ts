import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { spawn } from 'child_process';
import fs from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import os from 'os';
import path from 'path';
import { defineConfig, type Plugin } from 'vite';

function sanitizeKitId(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || `kit_${Date.now().toString(36)}`;
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

const WINDOWS_FOCUS_EXPLORER_PS_SCRIPT = `
$target = [System.IO.Path]::GetFullPath($env:VM_TARGET_FOLDER).TrimEnd('\\')
$targetLower = $target.ToLowerInvariant()

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinFocusHelper {
    [DllImport("user32.dll")]
    public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);
}
"@

$shell = New-Object -ComObject Shell.Application
foreach ($w in @($shell.Windows())) {
    try {
        $locUrl = [string]$w.LocationURL
        if (-not $locUrl) { continue }
        $uri = [System.Uri]$locUrl
        if (-not $uri.IsFile) { continue }
        $openPath = [System.IO.Path]::GetFullPath($uri.LocalPath).TrimEnd('\\').ToLowerInvariant()
        if ($openPath -eq $targetLower) {
            $hwnd = [IntPtr]::new([int64]$w.HWND)
            if ($hwnd -ne [IntPtr]::Zero) {
                [void][WinFocusHelper]::ShowWindowAsync($hwnd, 9)
                [void][WinFocusHelper]::BringWindowToTop($hwnd)
                [void][WinFocusHelper]::SetForegroundWindow($hwnd)
                Write-Output 'FOCUSED'
                exit 0
            }
        }
    } catch { }
}
Write-Output 'NOT_FOUND'
exit 1
`.trim();

const WINDOWS_FOCUS_EXPLORER_ENCODED = Buffer.from(WINDOWS_FOCUS_EXPLORER_PS_SCRIPT, 'utf16le').toString('base64');
const inFlightFolderOpens = new Map<string, Promise<boolean>>();

async function tryFocusWindowsExplorer(folderPath: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', WINDOWS_FOCUS_EXPLORER_ENCODED],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
          shell: false,
          windowsHide: true,
          env: { ...process.env, VM_TARGET_FOLDER: folderPath },
        }
      );
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdout += chunk.toString();
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        resolve(false);
      }, 2200);
      child.once('error', () => { clearTimeout(timer); resolve(false); });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0 && stdout.includes('FOCUSED'));
      });
    } catch {
      resolve(false);
    }
  });
}

async function openFolderReuseExplorer(folderPath: string): Promise<{ reusedExistingWindow: boolean }> {
  const normalized = path.resolve(folderPath);
  const key = `${process.platform}::${normalized.toLowerCase()}`;
  const existing = inFlightFolderOpens.get(key);
  if (existing) {
    const reused = await existing;
    return { reusedExistingWindow: reused };
  }

  const run = (async (): Promise<boolean> => {
    fs.mkdirSync(normalized, { recursive: true });
    if (process.platform === 'win32') {
      const reused = await tryFocusWindowsExplorer(normalized);
      if (reused) return true;
    }
    const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [normalized], { detached: true, stdio: 'ignore', shell: false });
    child.on('error', () => {});
    child.unref();
    return false;
  })().finally(() => {
    inFlightFolderOpens.delete(key);
  });

  inFlightFolderOpens.set(key, run);
  const reusedExistingWindow = await run;
  return { reusedExistingWindow };
}

function vectorMotionKitApiPlugin(): Plugin {
  const kitDir = path.resolve(__dirname, 'workspace', 'my-kit');

  const ensureKitDir = () => {
    fs.mkdirSync(kitDir, { recursive: true });
  };

  return {
    name: 'vectormotion-kit-api',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const urlStr = req.url || '';
        if (!urlStr.startsWith('/api/kit')) {
          next();
          return;
        }

        const parsedUrl = new URL(urlStr, 'http://localhost');
        const pathname = parsedUrl.pathname;

        try {
          ensureKitDir();

          // GET /api/kit — list all saved kit SVG components
          if (req.method === 'GET' && pathname === '/api/kit') {
            const entries = fs.readdirSync(kitDir);
            const svgFiles = entries.filter((f) => f.endsWith('.svg'));
            const items = svgFiles
              .map((svgFile) => {
                const id = svgFile.slice(0, -4);
                const svgPath = path.join(kitDir, svgFile);
                const metaPath = path.join(kitDir, `${id}.json`);
                const svg = fs.readFileSync(svgPath, 'utf8');
                const stat = fs.statSync(svgPath);
                let meta: {
                  id?: string;
                  name?: string;
                  category?: string;
                  tags?: string[];
                  updatedAt?: string;
                } = {};
                if (fs.existsSync(metaPath)) {
                  try {
                    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as typeof meta;
                  } catch {
                    // ignore malformed meta
                  }
                }
                return {
                  id: meta.id || id,
                  name: meta.name || id.replace(/_/g, ' '),
                  category: meta.category || 'general',
                  tags: Array.isArray(meta.tags) ? meta.tags : [],
                  svg,
                  updatedAt: meta.updatedAt || stat.mtime.toISOString(),
                };
              })
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

            sendJson(res, 200, { ok: true, count: items.length, items });
            return;
          }

          // POST /api/kit — save reusable SVG component to workspace/my-kit/
          if (req.method === 'POST' && pathname === '/api/kit') {
            const raw = await readRequestBody(req);
            const body = JSON.parse(raw || '{}') as {
              id?: string;
              name?: string;
              category?: string;
              tags?: string[];
              svg?: string;
            };

            if (!body.svg || typeof body.svg !== 'string' || body.svg.trim().length < 5) {
              sendJson(res, 400, { ok: false, error: 'Missing valid svg markup' });
              return;
            }

            const name = (body.name || 'Custom Component').trim().slice(0, 120);
            const safeId = sanitizeKitId(body.id || name);
            const svgPath = path.resolve(kitDir, `${safeId}.svg`);
            const metaPath = path.resolve(kitDir, `${safeId}.json`);

            if (!svgPath.startsWith(kitDir + path.sep)) {
              sendJson(res, 400, { ok: false, error: 'Invalid kit item id' });
              return;
            }

            const metadata = {
              id: safeId,
              name,
              category: (body.category || 'general').trim().slice(0, 60),
              tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
              updatedAt: new Date().toISOString(),
            };

            fs.writeFileSync(svgPath, body.svg.trim() + '\n', 'utf8');
            fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2) + '\n', 'utf8');

            sendJson(res, 201, {
              ok: true,
              item: { ...metadata, svg: body.svg.trim() },
            });
            return;
          }

          // DELETE /api/kit/:id — delete component from workspace/my-kit/
          if (req.method === 'DELETE' && pathname.startsWith('/api/kit/')) {
            const rawId = decodeURIComponent(pathname.slice('/api/kit/'.length));
            const safeId = sanitizeKitId(rawId);
            const svgPath = path.resolve(kitDir, `${safeId}.svg`);
            const metaPath = path.resolve(kitDir, `${safeId}.json`);

            if (!svgPath.startsWith(kitDir + path.sep)) {
              sendJson(res, 400, { ok: false, error: 'Invalid kit item id' });
              return;
            }

            if (fs.existsSync(svgPath)) fs.unlinkSync(svgPath);
            if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);

            sendJson(res, 200, { ok: true, deletedId: safeId });
            return;
          }

          sendJson(res, 404, { ok: false, error: 'Not found' });
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    },
  };
}

function resolveBackupDirs(repoRoot: string): {
  localDir: string;
  latestDir: string;
  driveDir: string | null;
} {
  const hasDDrive = fs.existsSync('D:\\');
  const localDir = hasDDrive ? 'D:\\VectorMotion-Backups' : path.resolve(repoRoot, '.backups');
  const latestDir = localDir;

  // The centralized coordinator owns the cloud copy; the local backup stays enabled.
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.win32.join(os.homedir(), 'AppData', 'Local');
    const coordinatorMarker = path.win32.join(localAppData, 'StockBackupCoordinator', 'centralized-backup.enabled');
    if (fs.existsSync(coordinatorMarker)) return { localDir, latestDir, driveDir: null };
  }
  const gDriveRoot = 'G:\\My Drive';
  const hDriveRoot = 'H:\\My Drive';
  const driveRoot = fs.existsSync(gDriveRoot)
    ? gDriveRoot
    : fs.existsSync(hDriveRoot)
      ? hDriveRoot
      : null;
  const driveDir = driveRoot ? path.join(driveRoot, 'VectorMotion-Backups') : null;
  return { localDir, latestDir, driveDir };
}

function resolveAppDataStudioDir(studio: 'video' | 'image', repoRoot: string): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.win32.join(os.homedir(), 'AppData', 'Local');
    return path.win32.join(localAppData, 'VectorMotion', studio);
  }
  return path.resolve(repoRoot, `${studio}-outputs`);
}

function resolveSvgExportsInboxDir(repoRoot: string): string {
  if (process.platform === 'win32' && fs.existsSync('D:\\')) {
    return path.win32.join('D:\\', 'Stock Content', '_INBOX', 'VectorMotion', 'SVG');
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.win32.join(os.homedir(), 'AppData', 'Local');
    return path.win32.join(localAppData, 'VectorMotion', 'exports', 'svg');
  }
  return path.resolve(repoRoot, 'svg-exports');
}

function writeTextAtomically(destPath: string, content: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp_${process.pid}_${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, destPath);
}

function collectDiskStudioCatalogBackup(params: {
  sourceRoot: string;
  catalogFilename: string;
  appTitle: string;
}): { count: number; jsonText: string } | null {
  const catalogFile = path.join(params.sourceRoot, params.catalogFilename);
  if (!fs.existsSync(catalogFile)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(catalogFile, 'utf8')) as { entries?: unknown[] } | unknown[];
    const rawEntries = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray(raw.entries)
        ? raw.entries
        : [];
    const scenesDir = path.join(params.sourceRoot, 'catalog-scenes');
    const thumbsDir = path.join(params.sourceRoot, 'catalog-thumbs');
    const bundledEntries = rawEntries.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const obj = item as Record<string, unknown>;
      const id = String(obj.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      let code: string | undefined;
      if (id) {
        const scenePath = path.join(scenesDir, `${id}.js`);
        if (fs.existsSync(scenePath)) {
          try { code = fs.readFileSync(scenePath, 'utf8'); } catch { /* ignore */ }
        }
      }
      let thumbnailBase64: string | undefined;
      const thumbName = typeof obj.thumbnailFilename === 'string' && obj.thumbnailFilename
        ? path.basename(obj.thumbnailFilename)
        : id ? `${id}.jpg` : '';
      if (thumbName) {
        const thumbPath = path.join(thumbsDir, thumbName);
        if (fs.existsSync(thumbPath)) {
          try {
            thumbnailBase64 = `data:image/jpeg;base64,${fs.readFileSync(thumbPath).toString('base64')}`;
          } catch { /* ignore */ }
        }
      }
      return { ...obj, ...(code ? { code } : {}), ...(thumbnailBase64 ? { thumbnailBase64 } : {}) };
    });
    const exportedAt = new Date().toISOString();
    const jsonText = JSON.stringify({
      version: 1,
      app: params.appTitle,
      exportedAt,
      count: bundledEntries.length,
      entries: bundledEntries,
    });
    return { count: bundledEntries.length, jsonText };
  } catch {
    return null;
  }
}

function vectorMotionGalleryBackupPlugin(): Plugin {
  const { localDir, latestDir, driveDir } = resolveBackupDirs(__dirname);
  const fullUnifiedFile = path.join(localDir, 'vectormotion-full-backup-latest.json');
  const legacySubLatestDir = path.join(localDir, 'latest');
  const legacyHistoryDir = path.join(localDir, 'history');
  const legacySubUnifiedFile = path.join(legacySubLatestDir, 'vectormotion-full-backup-latest.json');
  const latestLocalFile = path.join(legacySubLatestDir, 'gallery-backup-latest.json');
  const svgSubFile = path.join(legacySubLatestDir, 'svg', 'gallery-backup-latest.json');
  const videoSubFile = path.join(legacySubLatestDir, 'video', 'video-catalog-backup.json');
  const imageSubFile = path.join(legacySubLatestDir, 'image', 'image-catalog-backup.json');
  const manifestFile = path.join(legacySubLatestDir, 'manifest.json');
  const legacyRootLatestFile = path.join(localDir, 'gallery-backup-latest.json');

  const videoRootDir = resolveAppDataStudioDir('video', __dirname);
  const imageRootDir = resolveAppDataStudioDir('image', __dirname);
  const svgExportsDir = resolveSvgExportsInboxDir(__dirname);
  const defaultReviewDir =
    process.platform === 'win32'
      ? path.win32.join(process.env.LOCALAPPDATA?.trim() || path.win32.join(os.homedir(), 'AppData', 'Local'), 'VectorMotion', 'review-shots')
      : path.join(os.homedir(), '.vectormotion', 'review-shots');
  const reviewConfigFile =
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local'), 'VectorMotion', 'review-config.json')
      : path.join(os.homedir(), '.vectormotion', 'review-config.json');

  const resolveUnifiedReviewDir = (): string => {
    const envDir = (process.env.VM_REVIEW_DIR ?? '').trim();
    if (envDir) return path.resolve(envDir);
    try {
      if (fs.existsSync(reviewConfigFile)) {
        const parsed = JSON.parse(fs.readFileSync(reviewConfigFile, 'utf8')) as { reviewDir?: string };
        if (typeof parsed.reviewDir === 'string' && parsed.reviewDir.trim()) {
          return path.resolve(parsed.reviewDir.trim());
        }
      }
    } catch { /* ignore */ }
    return defaultReviewDir;
  };

  const countReviewMediaFiles = (dir: string): number => {
    if (!fs.existsSync(dir)) return 0;
    try {
      return fs.readdirSync(dir).filter((n) => /\.(?:jpg|jpeg|png|webp|mp4)$/i.test(n) && !n.startsWith('_tmp_')).length;
    } catch {
      return 0;
    }
  };

  const enforceUnifiedReviewCap = (dir: string, keepName?: string) => {
    try {
      const files = fs.readdirSync(dir)
        .filter((n) => /\.(?:jpg|jpeg|png|webp|mp4)$/i.test(n) && !n.startsWith('_tmp_'))
        .map((n) => ({ n, full: path.join(dir, n), mtimeMs: fs.statSync(path.join(dir, n)).mtimeMs }));
      if (files.length <= 10) return;
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let rem = files.length;
      for (const f of files) {
        if (rem <= 10) break;
        if (keepName && f.n === keepName) continue;
        try { fs.unlinkSync(f.full); rem--; } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  };

  const resolveReadableLatestFile = (): string | null => {
    if (fs.existsSync(fullUnifiedFile)) return fullUnifiedFile;
    if (fs.existsSync(legacySubUnifiedFile)) return legacySubUnifiedFile;
    if (fs.existsSync(svgSubFile)) return svgSubFile;
    if (fs.existsSync(latestLocalFile)) return latestLocalFile;
    if (fs.existsSync(legacyRootLatestFile)) return legacyRootLatestFile;
    return null;
  };

  const readSvgTextFromBackupFile = (filePath: string): string | undefined => {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = fs.readFileSync(filePath, 'utf8');
    try {
      const parsed = JSON.parse(raw) as {
        savedAt?: string;
        exportedAt?: string;
        svg?: { projects?: unknown[]; projectCount?: number };
        projects?: unknown[];
      };
      if (parsed.svg && Array.isArray(parsed.svg.projects)) {
        return JSON.stringify({
          version: 1,
          app: 'VectorMotion Studio',
          exportedAt: parsed.savedAt || parsed.exportedAt || new Date().toISOString(),
          projectCount: parsed.svg.projects.length,
          projects: parsed.svg.projects,
        });
      }
      if (Array.isArray(parsed.projects)) {
        return raw;
      }
    } catch { /* ignore */ }
    return undefined;
  };

  const cleanupRedundantLatestCopies = (): void => {
    if (!fs.existsSync(fullUnifiedFile)) return;
    for (const redundantFile of [legacyRootLatestFile]) {
      try {
        if (fs.existsSync(redundantFile)) fs.rmSync(redundantFile, { force: true });
      } catch { /* ignore */ }
    }
    for (const redundantDir of [legacySubLatestDir, legacyHistoryDir]) {
      try {
        if (fs.existsSync(redundantDir)) fs.rmSync(redundantDir, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  };

  const syncAllStudiosToLatest = (svgJsonText?: string): {
    savedAt: string;
    svgCount: number;
    videoCount: number;
    imageCount: number;
    driveSynced: boolean;
  } => {
    fs.mkdirSync(latestDir, { recursive: true });
    let svgText = svgJsonText;
    let svgCount = 0;

    if (!svgText) {
      const existingSvgFile = resolveReadableLatestFile();
      if (existingSvgFile) {
        svgText = readSvgTextFromBackupFile(existingSvgFile);
      }
    }
    if (svgText) {
      try {
        const parsedSvg = JSON.parse(svgText) as { projectCount?: number; projects?: unknown[] };
        svgCount = typeof parsedSvg.projectCount === 'number'
          ? parsedSvg.projectCount
          : Array.isArray(parsedSvg.projects) ? parsedSvg.projects.length : 0;
      } catch { /* ignore */ }
    }

    const videoBundle = collectDiskStudioCatalogBackup({
      sourceRoot: videoRootDir,
      catalogFilename: 'video-catalog.json',
      appTitle: 'VectorMotion Video Studio',
    });
    const imageBundle = collectDiskStudioCatalogBackup({
      sourceRoot: imageRootDir,
      catalogFilename: 'image-catalog.json',
      appTitle: 'VectorMotion Image Studio',
    });

    const savedAt = new Date().toISOString();
    let parsedSvgObj: { exportedAt?: string; projects?: unknown[] } | null = null;
    if (svgText) {
      try { parsedSvgObj = JSON.parse(svgText) as { exportedAt?: string; projects?: unknown[] }; } catch { /* ignore */ }
    }
    const parsedVideoObj = videoBundle ? JSON.parse(videoBundle.jsonText) as { entries?: unknown[] } : { entries: [] };
    const parsedImageObj = imageBundle ? JSON.parse(imageBundle.jsonText) as { entries?: unknown[] } : { entries: [] };
    const fullBundleJson = JSON.stringify({
      version: 2,
      app: 'VectorMotion Studio Full Backup',
      savedAt,
      svg: { projectCount: svgCount, projects: Array.isArray(parsedSvgObj?.projects) ? parsedSvgObj.projects : [] },
      video: { count: videoBundle?.count ?? 0, entries: Array.isArray(parsedVideoObj.entries) ? parsedVideoObj.entries : [] },
      image: { count: imageBundle?.count ?? 0, entries: Array.isArray(parsedImageObj.entries) ? parsedImageObj.entries : [] },
    });
    writeTextAtomically(fullUnifiedFile, fullBundleJson);
    cleanupRedundantLatestCopies();

    let driveSynced = false;
    if (driveDir) {
      try {
        writeTextAtomically(path.join(driveDir, 'vectormotion-full-backup-latest.json'), fullBundleJson);
        driveSynced = true;
      } catch {
        driveSynced = false;
      }
    }

    return {
      savedAt,
      svgCount,
      videoCount: videoBundle?.count ?? 0,
      imageCount: imageBundle?.count ?? 0,
      driveSynced,
    };
  };

  const mergeEntriesToCatalogDisk = (params: {
    targetRoot: string;
    catalogFilename: string;
    incomingEntries: unknown[];
  }): number => {
    if (!Array.isArray(params.incomingEntries) || params.incomingEntries.length === 0) return 0;
    fs.mkdirSync(params.targetRoot, { recursive: true });
    const scenesDir = path.join(params.targetRoot, 'catalog-scenes');
    const thumbsDir = path.join(params.targetRoot, 'catalog-thumbs');
    fs.mkdirSync(scenesDir, { recursive: true });
    fs.mkdirSync(thumbsDir, { recursive: true });

    const catFile = path.join(params.targetRoot, params.catalogFilename);
    let existingEntries: Array<Record<string, unknown>> = [];
    if (fs.existsSync(catFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(catFile, 'utf8')) as { entries?: unknown[] } | unknown[];
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [];
        existingEntries = list.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
      } catch { /* ignore */ }
    }

    const byId = new Map<string, Record<string, unknown>>();
    for (const e of existingEntries) {
      if (typeof e.id === 'string' && e.id.trim()) byId.set(e.id.trim(), e);
    }

    let restored = 0;
    for (const raw of params.incomingEntries) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = { ...(raw as Record<string, unknown>) };
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      if (!id) continue;
      const cleanId = id.replace(/[^a-zA-Z0-9_-]/g, '_');

      if (typeof obj.code === 'string' && obj.code.trim()) {
        writeTextAtomically(path.join(scenesDir, `${cleanId}.js`), obj.code);
        obj.hasSavedCode = true;
      }
      if (typeof obj.thumbnailBase64 === 'string' && obj.thumbnailBase64.trim()) {
        try {
          const b64 = obj.thumbnailBase64.includes(',') ? obj.thumbnailBase64.split(',')[1] : obj.thumbnailBase64;
          const thumbName = typeof obj.thumbnailFilename === 'string' && obj.thumbnailFilename ? path.basename(obj.thumbnailFilename) : `${cleanId}.jpg`;
          fs.writeFileSync(path.join(thumbsDir, thumbName), Buffer.from(b64, 'base64'));
          obj.thumbnailFilename = thumbName;
        } catch { /* ignore */ }
      }
      delete obj.code;
      delete obj.thumbnailBase64;
      byId.set(id, obj);
      restored++;
    }

    const merged = Array.from(byId.values()).sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
    );
    writeTextAtomically(
      catFile,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), count: merged.length, entries: merged }, null, 2) + '\n'
    );
    return restored;
  };

  return {
    name: 'vectormotion-gallery-backup-api',
    configureServer(server) {
      try {
        if (fs.existsSync(localDir)) {
          fs.mkdirSync(latestDir, { recursive: true });
          if (!fs.existsSync(fullUnifiedFile)) {
            syncAllStudiosToLatest();
          } else {
            cleanupRedundantLatestCopies();
          }
        }
      } catch {
        // Non-fatal
      }

      server.middlewares.use(async (req, res, next) => {
        const urlStr = req.url || '';
        const isGalleryApi = urlStr.startsWith('/api/gallery-backup');
        const isUnifiedApi = urlStr.startsWith('/api/unified-backup');
        const isSvgExportApi = urlStr.startsWith('/api/svg-export');
        const isLocalCatalogApi = urlStr.startsWith('/api/local-catalog');
        if (!isGalleryApi && !isUnifiedApi && !isSvgExportApi && !isLocalCatalogApi) {
          next();
          return;
        }

        const parsedUrl = new URL(urlStr, 'http://localhost');
        const pathname = parsedUrl.pathname;

        try {
          if (isLocalCatalogApi) {
            const studio = parsedUrl.searchParams.get('studio') === 'image' || pathname.endsWith('/image') ? 'image' : 'video';
            const studioRoot = studio === 'image' ? imageRootDir : videoRootDir;
            const catFilename = studio === 'image' ? 'image-catalog.json' : 'video-catalog.json';
            const catFile = path.join(studioRoot, catFilename);
            const scenesDir = path.join(studioRoot, 'catalog-scenes');
            const thumbsDir = path.join(studioRoot, 'catalog-thumbs');
            const exportsInboxDir = process.platform === 'win32' && fs.existsSync('D:\\')
              ? path.win32.join('D:\\', 'Stock Content', '_INBOX', 'VectorMotion', studio === 'image' ? 'Images' : 'Video')
              : path.join(studioRoot, 'exports');

            if (req.method === 'GET' && (pathname === '/api/local-catalog/video' || pathname === '/api/local-catalog/image')) {
              let rawEntries: Array<Record<string, unknown>> = [];
              if (fs.existsSync(catFile)) {
                try {
                  const parsed = JSON.parse(fs.readFileSync(catFile, 'utf8')) as { entries?: unknown[] } | unknown[];
                  const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [];
                  rawEntries = arr.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
                } catch { /* ignore */ }
              }
              const entries = rawEntries.map((item) => {
                const id = String(item.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
                const thumbName = typeof item.thumbnailFilename === 'string' && item.thumbnailFilename
                  ? path.basename(item.thumbnailFilename)
                  : id ? `${id}.jpg` : '';
                const hasThumb = Boolean(thumbName && fs.existsSync(path.join(thumbsDir, thumbName)));
                const hasSavedCode = Boolean(id && fs.existsSync(path.join(scenesDir, `${id}.js`)));
                return {
                  ...item,
                  hasSavedCode,
                  ...(hasThumb ? { thumbnailUrl: `/api/local-catalog/thumb?studio=${studio}&file=${encodeURIComponent(thumbName)}` } : {}),
                };
              });
              sendJson(res, 200, { ok: true, entries, catalogPath: catFile });
              return;
            }

            if (req.method === 'GET' && pathname === '/api/local-catalog/thumb') {
              const file = path.basename(parsedUrl.searchParams.get('file') || '');
              const thumbPath = path.join(thumbsDir, file);
              if (!file || !fs.existsSync(thumbPath)) {
                sendJson(res, 404, { ok: false, error: 'Thumbnail not found' });
                return;
              }
              res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
              fs.createReadStream(thumbPath).pipe(res);
              return;
            }

            if (req.method === 'GET' && pathname === '/api/local-catalog/load') {
              const id = String(parsedUrl.searchParams.get('id') || '').trim();
              const cleanId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
              let entry: Record<string, unknown> | undefined;
              if (fs.existsSync(catFile)) {
                try {
                  const parsed = JSON.parse(fs.readFileSync(catFile, 'utf8')) as { entries?: unknown[] } | unknown[];
                  const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [];
                  entry = arr.find((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && (x as { id?: string }).id === id));
                } catch { /* ignore */ }
              }
              const codePath = cleanId ? path.join(scenesDir, `${cleanId}.js`) : '';
              if (!entry || !codePath || !fs.existsSync(codePath)) {
                sendJson(res, 404, { ok: false, error: 'Saved scene code not found on disk.' });
                return;
              }
              const code = fs.readFileSync(codePath, 'utf8');
              sendJson(res, 200, { ok: true, entry, code });
              return;
            }

            if (req.method === 'DELETE' && (pathname === '/api/local-catalog/video' || pathname === '/api/local-catalog/image')) {
              const id = String(parsedUrl.searchParams.get('id') || '').trim();
              const cleanId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
              if (fs.existsSync(catFile) && id) {
                const parsed = JSON.parse(fs.readFileSync(catFile, 'utf8')) as { entries?: unknown[] } | unknown[];
                const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [];
                const kept = arr.filter((x) => !x || typeof x !== 'object' || (x as { id?: string }).id !== id);
                writeTextAtomically(catFile, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), count: kept.length, entries: kept }, null, 2) + '\n');
                if (cleanId) {
                  try { fs.rmSync(path.join(scenesDir, `${cleanId}.js`), { force: true }); } catch { /* ignore */ }
                  try { fs.rmSync(path.join(thumbsDir, `${cleanId}.jpg`), { force: true }); } catch { /* ignore */ }
                }
                syncAllStudiosToLatest();
                sendJson(res, 200, { ok: true, count: kept.length });
                return;
              }
              sendJson(res, 404, { ok: false, error: 'Catalog entry not found' });
              return;
            }

            if (req.method === 'POST' && pathname === '/api/local-catalog/open-exports') {
              fs.mkdirSync(exportsInboxDir, { recursive: true });
              const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
              const child = spawn(cmd, [exportsInboxDir], { detached: true, stdio: 'ignore', shell: false });
              child.unref();
              sendJson(res, 200, { ok: true, dir: exportsInboxDir });
              return;
            }

            sendJson(res, 404, { ok: false, error: 'Unknown local-catalog endpoint' });
            return;
          }
          if (isSvgExportApi) {
            if (req.method === 'POST' && pathname === '/api/svg-export/save') {
              const raw = await readRequestBody(req);
              const body = JSON.parse(raw || '{}') as {
                filename?: string;
                text?: string;
                contentBase64?: string;
              };
              const safeBase = path.basename(String(body.filename || 'vectormotion-export.svg'))
                .replace(/[^a-zA-Z0-9._-]+/g, '_') || 'vectormotion-export.svg';
              fs.mkdirSync(svgExportsDir, { recursive: true });
              const outPath = path.join(svgExportsDir, safeBase);
              const tmpPath = `${outPath}.tmp_${process.pid}_${Date.now()}`;
              if (typeof body.contentBase64 === 'string' && body.contentBase64.length > 0) {
                fs.writeFileSync(tmpPath, Buffer.from(body.contentBase64, 'base64'));
              } else {
                fs.writeFileSync(tmpPath, String(body.text ?? ''), 'utf8');
              }
              fs.renameSync(tmpPath, outPath);
              sendJson(res, 200, { ok: true, filename: safeBase, filePath: outPath, dir: svgExportsDir });
              return;
            }
            if (req.method === 'POST' && pathname === '/api/svg-export/open') {
              const { reusedExistingWindow } = await openFolderReuseExplorer(svgExportsDir);
              sendJson(res, 200, { ok: true, dir: svgExportsDir, reusedExistingWindow });
              return;
            }
            sendJson(res, 404, { ok: false, error: 'Unknown svg-export endpoint' });
            return;
          }
          if (isUnifiedApi) {
            if (req.method === 'GET' && pathname === '/api/unified-backup/status') {
              let counts = { svg: 0, video: 0, image: 0 };
              let savedAt: string | undefined;
              if (fs.existsSync(fullUnifiedFile)) {
                try {
                  const full = JSON.parse(fs.readFileSync(fullUnifiedFile, 'utf8')) as {
                    savedAt?: string;
                    svg?: { projectCount?: number; projects?: unknown[] };
                    video?: { count?: number; entries?: unknown[] };
                    image?: { count?: number; entries?: unknown[] };
                  };
                  savedAt = full.savedAt;
                  counts = {
                    svg: full.svg?.projectCount ?? (Array.isArray(full.svg?.projects) ? full.svg.projects.length : 0),
                    video: full.video?.count ?? (Array.isArray(full.video?.entries) ? full.video.entries.length : 0),
                    image: full.image?.count ?? (Array.isArray(full.image?.entries) ? full.image.entries.length : 0),
                  };
                } catch { /* ignore */ }
              } else if (fs.existsSync(manifestFile)) {
                try {
                  const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as {
                    savedAt?: string;
                    counts?: { svg?: number; video?: number; image?: number };
                  };
                  savedAt = m.savedAt;
                  counts = {
                    svg: m.counts?.svg ?? 0,
                    video: m.counts?.video ?? 0,
                    image: m.counts?.image ?? 0,
                  };
                } catch { /* ignore */ }
              }
              sendJson(res, 200, {
                ok: fs.existsSync(fullUnifiedFile) || Boolean(resolveReadableLatestFile()),
                savedAt,
                latestDir,
                driveDir,
                driveSynced: Boolean(driveDir && fs.existsSync(path.join(driveDir, 'vectormotion-full-backup-latest.json'))),
                counts,
              });
              return;
            }

            if (req.method === 'POST' && pathname === '/api/unified-backup/sync') {
              const raw = await readRequestBody(req);
              let svgJson: string | undefined;
              if (raw.trim()) {
                const body = JSON.parse(raw) as { projects?: unknown[]; exportedAt?: string; reason?: string };
                if (Array.isArray(body.projects)) {
                  svgJson = JSON.stringify({
                    version: 1,
                    app: 'VectorMotion Studio',
                    exportedAt: body.exportedAt || new Date().toISOString(),
                    reason: body.reason || 'unified-sync',
                    projectCount: body.projects.length,
                    projects: body.projects,
                  });
                }
              }
              const summary = syncAllStudiosToLatest(svgJson);
              sendJson(res, 200, { ok: true, latestDir, driveDir, ...summary });
              return;
            }

            if (req.method === 'POST' && pathname === '/api/unified-backup/open') {
              fs.mkdirSync(latestDir, { recursive: true });
              const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
              const child = spawn(cmd, [latestDir], { detached: true, stdio: 'ignore', shell: false });
              child.unref();
              sendJson(res, 200, { ok: true, latestDir });
              return;
            }

            if (req.method === 'GET' && pathname === '/api/unified-backup/review-config') {
              const reviewDir = resolveUnifiedReviewDir();
              sendJson(res, 200, {
                ok: true,
                reviewDir,
                defaultReviewDir,
                maxFiles: 10,
                fileCount: countReviewMediaFiles(reviewDir),
              });
              return;
            }

            if (req.method === 'POST' && pathname === '/api/unified-backup/review-config') {
              const raw = await readRequestBody(req);
              const body = JSON.parse(raw || '{}') as { reviewDir?: string; reset?: boolean };
              fs.mkdirSync(path.dirname(reviewConfigFile), { recursive: true });
              if (body.reset) {
                try { if (fs.existsSync(reviewConfigFile)) fs.unlinkSync(reviewConfigFile); } catch { /* ignore */ }
              } else if (typeof body.reviewDir === 'string' && body.reviewDir.trim()) {
                const target = path.resolve(body.reviewDir.trim());
                fs.mkdirSync(target, { recursive: true });
                writeTextAtomically(reviewConfigFile, JSON.stringify({ reviewDir: target }, null, 2));
              }
              const reviewDir = resolveUnifiedReviewDir();
              sendJson(res, 200, {
                ok: true,
                reviewDir,
                defaultReviewDir,
                maxFiles: 10,
                fileCount: countReviewMediaFiles(reviewDir),
              });
              return;
            }

            if (req.method === 'POST' && pathname === '/api/unified-backup/open-review') {
              const reviewDir = resolveUnifiedReviewDir();
              const { reusedExistingWindow } = await openFolderReuseExplorer(reviewDir);
              sendJson(res, 200, { ok: true, reviewDir, reusedExistingWindow });
              return;
            }

            if (req.method === 'POST' && pathname === '/api/unified-backup/save-review-shot') {
              const raw = await readRequestBody(req);
              const body = JSON.parse(raw || '{}') as { filename?: string; contentBase64?: string };
              const cleanName = path.basename(String(body.filename || 'review_shot.png')).replace(/[^a-zA-Z0-9._-]+/g, '_');
              if (!cleanName || typeof body.contentBase64 !== 'string' || !body.contentBase64.trim()) {
                sendJson(res, 400, { ok: false, error: 'Invalid review shot payload' });
                return;
              }
              const reviewDir = resolveUnifiedReviewDir();
              fs.mkdirSync(reviewDir, { recursive: true });
              const fullPath = path.resolve(reviewDir, cleanName);
              if (!fullPath.startsWith(path.resolve(reviewDir) + path.sep)) {
                sendJson(res, 400, { ok: false, error: 'Invalid filename' });
                return;
              }
              fs.writeFileSync(fullPath, Buffer.from(body.contentBase64, 'base64'));
              enforceUnifiedReviewCap(reviewDir, cleanName);
              sendJson(res, 200, {
                ok: true,
                reviewDir,
                filename: cleanName,
                filePath: fullPath,
                fileCount: countReviewMediaFiles(reviewDir),
              });
              return;
            }

            if (req.method === 'POST' && pathname === '/api/unified-backup/export-bundle') {
              const raw = await readRequestBody(req);
              let svgJson: string | undefined;
              if (raw.trim()) {
                const body = JSON.parse(raw) as { projects?: unknown[]; exportedAt?: string };
                if (Array.isArray(body.projects)) {
                  svgJson = JSON.stringify({
                    version: 1,
                    app: 'VectorMotion Studio',
                    exportedAt: body.exportedAt || new Date().toISOString(),
                    reason: 'unified-export',
                    projectCount: body.projects.length,
                    projects: body.projects,
                  });
                }
              }
              syncAllStudiosToLatest(svgJson);
              const fullJson = fs.existsSync(fullUnifiedFile) ? fs.readFileSync(fullUnifiedFile, 'utf8') : '{}';
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
              res.end(fullJson);
              return;
            }

            if (req.method === 'POST' && pathname === '/api/unified-backup/restore') {
              const raw = await readRequestBody(req);
              const reqObj = JSON.parse(raw || '{}') as { fromDisk?: boolean; bundle?: Record<string, unknown> };
              let svgProjects: unknown[] = [];
              let videoEntries: unknown[] = [];
              let imageEntries: unknown[] = [];

              if (reqObj.fromDisk) {
                if (fs.existsSync(fullUnifiedFile)) {
                  const full = JSON.parse(fs.readFileSync(fullUnifiedFile, 'utf8')) as {
                    svg?: { projects?: unknown[] };
                    video?: { entries?: unknown[] };
                    image?: { entries?: unknown[] };
                  };
                  svgProjects = Array.isArray(full.svg?.projects) ? full.svg.projects : [];
                  videoEntries = Array.isArray(full.video?.entries) ? full.video.entries : [];
                  imageEntries = Array.isArray(full.image?.entries) ? full.image.entries : [];
                } else {
                  const svgF = resolveReadableLatestFile();
                  if (svgF && fs.existsSync(svgF)) {
                    const sp = JSON.parse(fs.readFileSync(svgF, 'utf8')) as { projects?: unknown[] };
                    if (Array.isArray(sp.projects)) svgProjects = sp.projects;
                  }
                  if (fs.existsSync(videoSubFile)) {
                    const vp = JSON.parse(fs.readFileSync(videoSubFile, 'utf8')) as { entries?: unknown[] };
                    if (Array.isArray(vp.entries)) videoEntries = vp.entries;
                  }
                  if (fs.existsSync(imageSubFile)) {
                    const ip = JSON.parse(fs.readFileSync(imageSubFile, 'utf8')) as { entries?: unknown[] };
                    if (Array.isArray(ip.entries)) imageEntries = ip.entries;
                  }
                }
              } else if (reqObj.bundle && typeof reqObj.bundle === 'object') {
                const b = reqObj.bundle as Record<string, unknown>;
                if (b.svg || b.video || b.image) {
                  const svgObj = b.svg as { projects?: unknown[] } | undefined;
                  const vidObj = b.video as { entries?: unknown[] } | undefined;
                  const imgObj = b.image as { entries?: unknown[] } | undefined;
                  if (Array.isArray(svgObj?.projects)) svgProjects = svgObj.projects;
                  if (Array.isArray(vidObj?.entries)) videoEntries = vidObj.entries;
                  if (Array.isArray(imgObj?.entries)) imageEntries = imgObj.entries;
                } else if (Array.isArray(b.projects)) {
                  svgProjects = b.projects;
                } else if (Array.isArray(b.entries)) {
                  const first = (b.entries[0] ?? {}) as Record<string, unknown>;
                  const isImage = typeof first.preset === 'string' || typeof first.seedPhase === 'number' || String(b.app || '').includes('Image');
                  if (isImage) imageEntries = b.entries;
                  else videoEntries = b.entries;
                }
              }

              const videoRestored = mergeEntriesToCatalogDisk({
                targetRoot: videoRootDir,
                catalogFilename: 'video-catalog.json',
                incomingEntries: videoEntries,
              });
              const imageRestored = mergeEntriesToCatalogDisk({
                targetRoot: imageRootDir,
                catalogFilename: 'image-catalog.json',
                incomingEntries: imageEntries,
              });

              sendJson(res, 200, {
                ok: true,
                svgCount: svgProjects.length,
                videoRestored,
                imageRestored,
                svgProjects,
              });
              return;
            }
          }

          if (req.method === 'GET' && pathname === '/api/gallery-backup/status') {
            const readableFile = resolveReadableLatestFile();
            const exists = Boolean(readableFile);
            let savedAt: string | undefined;
            let projectCount: number | undefined;
            if (readableFile) {
              try {
                const parsed = JSON.parse(fs.readFileSync(readableFile, 'utf8')) as {
                  savedAt?: string;
                  exportedAt?: string;
                  projectCount?: number;
                  projects?: unknown[];
                  svg?: { projectCount?: number; projects?: unknown[] };
                };
                savedAt = parsed.savedAt || parsed.exportedAt;
                projectCount =
                  parsed.svg?.projectCount ??
                  (Array.isArray(parsed.svg?.projects) ? parsed.svg.projects.length : undefined) ??
                  parsed.projectCount ??
                  (Array.isArray(parsed.projects) ? parsed.projects.length : undefined);
              } catch {
                savedAt = fs.statSync(readableFile).mtime.toISOString();
              }
            }
            const driveFile = driveDir ? path.join(driveDir, 'vectormotion-full-backup-latest.json') : null;
            sendJson(res, 200, {
              ok: exists,
              savedAt,
              projectCount,
              localPath: latestDir,
              drivePath: driveFile,
              driveSynced: Boolean(driveFile && fs.existsSync(driveFile)),
            });
            return;
          }

          if (req.method === 'GET' && pathname === '/api/gallery-backup/latest') {
            const readableFile = resolveReadableLatestFile();
            const content = readableFile ? readSvgTextFromBackupFile(readableFile) : undefined;
            if (!content) {
              sendJson(res, 404, { ok: false, error: 'No backup file found on D:' });
              return;
            }
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end(content);
            return;
          }

          if (req.method === 'POST' && pathname === '/api/gallery-backup') {
            const raw = await readRequestBody(req);
            const body = JSON.parse(raw || '{}') as {
              version?: number;
              exportedAt?: string;
              projects?: unknown[];
              reason?: string;
            };
            if (!Array.isArray(body.projects)) {
              sendJson(res, 400, { ok: false, error: 'Missing projects array' });
              return;
            }

            const savedAt = body.exportedAt || new Date().toISOString();
            const reason = body.reason || 'auto';
            const payload = {
              version: 1,
              app: 'VectorMotion Studio',
              exportedAt: savedAt,
              reason,
              projectCount: body.projects.length,
              projects: body.projects,
            };
            const jsonText = JSON.stringify(payload);

            // Single-file unified sync directly in D:\VectorMotion-Backups\ (+ G:\My Drive mirror)
            const unified = syncAllStudiosToLatest(jsonText);

            const driveFile = driveDir ? path.join(driveDir, 'vectormotion-full-backup-latest.json') : null;
            sendJson(res, 200, {
              ok: true,
              savedAt,
              projectCount: body.projects.length,
              localPath: latestDir,
              drivePath: driveFile,
              driveSynced: unified.driveSynced,
            });
            return;
          }

          sendJson(res, 404, { ok: false, error: 'Unknown gallery-backup endpoint' });
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    },
  };
}

function vectorMotionHubWorkspacePlugin(): Plugin {
  const sseClients = new Set<ServerResponse>();
  return {
    name: 'vectormotion-hub-workspace-api',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const urlStr = req.url || '';
        if (!urlStr.startsWith('/api/hub-workspace')) {
          next();
          return;
        }
        const parsed = new URL(urlStr, 'http://localhost');
        if (req.method === 'GET' && parsed.pathname === '/api/hub-workspace/stream') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(': connected\n\n');
          sseClients.add(res);
          req.on('close', () => sseClients.delete(res));
          return;
        }
        if (req.method === 'POST' && parsed.pathname === '/api/hub-workspace') {
          const raw = await readRequestBody(req);
          const body = JSON.parse(raw || '{}') as { studio?: string };
          const studio = body.studio === 'video' || body.studio === 'image' ? body.studio : 'svg';
          const payload = `data: ${JSON.stringify({ studio })}\n\n`;
          for (const client of sseClients) {
            try { client.write(payload); } catch { sseClients.delete(client); }
          }
          sendJson(res, 200, { ok: true, studio });
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      vectorMotionKitApiPlugin(),
      vectorMotionGalleryBackupPlugin(),
      vectorMotionHubWorkspacePlugin(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, { recursive: true, force: true });
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});

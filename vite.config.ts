import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { spawn } from 'child_process';
import fs from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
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

const MAX_HISTORY_SNAPSHOTS = 5;
const MIN_HISTORY_INTERVAL_MS = 10 * 60 * 1000;

function resolveBackupDirs(repoRoot: string): {
  localDir: string;
  latestDir: string;
  historyDir: string;
  driveDir: string | null;
} {
  const hasDDrive = fs.existsSync('D:\\');
  const localDir = hasDDrive ? 'D:\\VectorMotion-Backups' : path.resolve(repoRoot, '.backups');
  const latestDir = path.join(localDir, 'latest');
  const historyDir = path.join(localDir, 'history');
  // Optional direct sync if H:\My Drive is mounted (never copies history/)
  const driveRoot = 'H:\\My Drive';
  const driveDir = fs.existsSync(driveRoot)
    ? path.join(driveRoot, 'VectorMotion-Studio-Backups')
    : null;
  return { localDir, latestDir, historyDir, driveDir };
}

function getLatestHistoryFileMtimeMs(historyDir: string): number {
  if (!fs.existsSync(historyDir)) return 0;
  let newestMs = 0;
  for (const name of fs.readdirSync(historyDir)) {
    if (!name.startsWith('gallery-backup-') || !name.endsWith('.json')) continue;
    try {
      const mtime = fs.statSync(path.join(historyDir, name)).mtimeMs;
      if (mtime > newestMs) newestMs = mtime;
    } catch {
      // ignore stat errors
    }
  }
  return newestMs;
}

function pruneHistorySnapshots(historyDir: string, maxSnapshots = MAX_HISTORY_SNAPSHOTS): void {
  if (!fs.existsSync(historyDir)) return;
  const histFiles = fs
    .readdirSync(historyDir)
    .filter((f) => f.startsWith('gallery-backup-') && f.endsWith('.json'))
    .sort();
  while (histFiles.length > maxSnapshots) {
    const oldest = histFiles.shift();
    if (oldest) {
      fs.rmSync(path.join(historyDir, oldest), { force: true });
    }
  }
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
  const { localDir, latestDir, historyDir, driveDir } = resolveBackupDirs(__dirname);
  const latestLocalFile = path.join(latestDir, 'gallery-backup-latest.json');
  const fullUnifiedFile = path.join(latestDir, 'vectormotion-full-backup-latest.json');
  const svgSubFile = path.join(latestDir, 'svg', 'gallery-backup-latest.json');
  const videoSubFile = path.join(latestDir, 'video', 'video-catalog-backup.json');
  const imageSubFile = path.join(latestDir, 'image', 'image-catalog-backup.json');
  const manifestFile = path.join(latestDir, 'manifest.json');
  const legacyRootLatestFile = path.join(localDir, 'gallery-backup-latest.json');

  const hasDDrive = fs.existsSync('D:\\');
  const videoRootDir = hasDDrive ? 'D:\\VectorMotion-Videos' : path.resolve(__dirname, 'video-outputs');
  const imageRootDir = hasDDrive ? 'D:\\VectorMotion-Images' : path.resolve(__dirname, 'image-outputs');

  const resolveReadableLatestFile = (): string | null => {
    if (fs.existsSync(svgSubFile)) return svgSubFile;
    if (fs.existsSync(latestLocalFile)) return latestLocalFile;
    if (fs.existsSync(legacyRootLatestFile)) return legacyRootLatestFile;
    return null;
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
      if (existingSvgFile && fs.existsSync(existingSvgFile)) {
        svgText = fs.readFileSync(existingSvgFile, 'utf8');
      }
    }
    if (svgText) {
      try {
        const parsedSvg = JSON.parse(svgText) as { projectCount?: number; projects?: unknown[] };
        svgCount = typeof parsedSvg.projectCount === 'number'
          ? parsedSvg.projectCount
          : Array.isArray(parsedSvg.projects) ? parsedSvg.projects.length : 0;
      } catch { /* ignore */ }
      writeTextAtomically(latestLocalFile, svgText);
      writeTextAtomically(svgSubFile, svgText);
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

    if (videoBundle) writeTextAtomically(videoSubFile, videoBundle.jsonText);
    if (imageBundle) writeTextAtomically(imageSubFile, imageBundle.jsonText);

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

    const manifest = {
      version: 2,
      app: 'VectorMotion Studio Unified Backup',
      savedAt,
      singleFile: 'vectormotion-full-backup-latest.json',
      folders: { svg: 'svg/gallery-backup-latest.json', video: 'video/video-catalog-backup.json', image: 'image/image-catalog-backup.json' },
      counts: {
        svg: svgCount,
        video: videoBundle?.count ?? 0,
        image: imageBundle?.count ?? 0,
      },
    };
    writeTextAtomically(manifestFile, JSON.stringify(manifest, null, 2) + '\n');

    let driveSynced = false;
    if (driveDir) {
      try {
        writeTextAtomically(path.join(driveDir, 'vectormotion-full-backup-latest.json'), fullBundleJson);
        if (svgText) {
          writeTextAtomically(path.join(driveDir, 'gallery-backup-latest.json'), svgText);
          writeTextAtomically(path.join(driveDir, 'svg', 'gallery-backup-latest.json'), svgText);
        }
        if (videoBundle) writeTextAtomically(path.join(driveDir, 'video', 'video-catalog-backup.json'), videoBundle.jsonText);
        if (imageBundle) writeTextAtomically(path.join(driveDir, 'image', 'image-catalog-backup.json'), imageBundle.jsonText);
        writeTextAtomically(path.join(driveDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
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
          if (!fs.existsSync(latestLocalFile) && fs.existsSync(legacyRootLatestFile)) {
            fs.renameSync(legacyRootLatestFile, latestLocalFile);
          }
          if (fs.existsSync(latestLocalFile) && !fs.existsSync(svgSubFile)) {
            writeTextAtomically(svgSubFile, fs.readFileSync(latestLocalFile, 'utf8'));
          }
        }
      } catch {
        // Non-fatal
      }

      server.middlewares.use(async (req, res, next) => {
        const urlStr = req.url || '';
        const isGalleryApi = urlStr.startsWith('/api/gallery-backup');
        const isUnifiedApi = urlStr.startsWith('/api/unified-backup');
        if (!isGalleryApi && !isUnifiedApi) {
          next();
          return;
        }

        const parsedUrl = new URL(urlStr, 'http://localhost');
        const pathname = parsedUrl.pathname;

        try {
          if (isUnifiedApi) {
            if (req.method === 'GET' && pathname === '/api/unified-backup/status') {
              let counts = { svg: 0, video: 0, image: 0 };
              let savedAt: string | undefined;
              if (fs.existsSync(manifestFile)) {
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
                ok: fs.existsSync(manifestFile) || Boolean(resolveReadableLatestFile()),
                savedAt,
                latestDir,
                driveDir,
                driveSynced: Boolean(driveDir && fs.existsSync(path.join(driveDir, 'manifest.json'))),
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
                  exportedAt?: string;
                  projectCount?: number;
                  projects?: unknown[];
                };
                savedAt = parsed.exportedAt;
                projectCount =
                  typeof parsed.projectCount === 'number'
                    ? parsed.projectCount
                    : Array.isArray(parsed.projects)
                      ? parsed.projects.length
                      : undefined;
              } catch {
                savedAt = fs.statSync(readableFile).mtime.toISOString();
              }
            }
            const driveFile = driveDir ? path.join(driveDir, 'gallery-backup-latest.json') : null;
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
            if (!readableFile) {
              sendJson(res, 404, { ok: false, error: 'No backup file found on D:' });
              return;
            }
            const content = fs.readFileSync(readableFile, 'utf8');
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

            // Unified sync updates latest/ (root legacy SVG + svg/, video/, image/, manifest.json + H:\My Drive mirror)
            const unified = syncAllStudiosToLatest(jsonText);

            if (fs.existsSync(legacyRootLatestFile)) {
              try {
                fs.rmSync(legacyRootLatestFile, { force: true });
              } catch {
                // ignore
              }
            }

            fs.mkdirSync(historyDir, { recursive: true });
            const lastHistoryMtimeMs = getLatestHistoryFileMtimeMs(historyDir);
            const shouldWriteHistory =
              reason === 'manual-ui' ||
              lastHistoryMtimeMs === 0 ||
              Date.now() - lastHistoryMtimeMs >= MIN_HISTORY_INTERVAL_MS;
            if (shouldWriteHistory) {
              const stamp = savedAt.replace(/[:.]/g, '-').slice(0, 19);
              const historyFile = path.join(historyDir, `gallery-backup-${stamp}.json`);
              fs.writeFileSync(historyFile, jsonText, 'utf8');
            }
            pruneHistorySnapshots(historyDir, MAX_HISTORY_SNAPSHOTS);

            const driveFile = driveDir ? path.join(driveDir, 'gallery-backup-latest.json') : null;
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

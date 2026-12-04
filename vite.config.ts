import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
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

function resolveBackupDirs(repoRoot: string): {
  localDir: string;
  historyDir: string;
  driveDir: string | null;
} {
  const hasDDrive = fs.existsSync('D:\\');
  const localDir = hasDDrive ? 'D:\\VectorMotion-Backups' : path.resolve(repoRoot, '.backups');
  const historyDir = path.join(localDir, 'history');
  const driveRoot = 'G:\\My Drive';
  const driveDir = fs.existsSync(driveRoot)
    ? path.join(driveRoot, 'VectorMotion-Studio-Backups')
    : null;
  return { localDir, historyDir, driveDir };
}

function vectorMotionGalleryBackupPlugin(): Plugin {
  const { localDir, historyDir, driveDir } = resolveBackupDirs(__dirname);
  const latestLocalFile = path.join(localDir, 'gallery-backup-latest.json');

  return {
    name: 'vectormotion-gallery-backup-api',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const urlStr = req.url || '';
        if (!urlStr.startsWith('/api/gallery-backup')) {
          next();
          return;
        }

        const parsedUrl = new URL(urlStr, 'http://localhost');
        const pathname = parsedUrl.pathname;

        try {
          if (req.method === 'GET' && pathname === '/api/gallery-backup/status') {
            const exists = fs.existsSync(latestLocalFile);
            let savedAt: string | undefined;
            let projectCount: number | undefined;
            if (exists) {
              try {
                const parsed = JSON.parse(fs.readFileSync(latestLocalFile, 'utf8')) as {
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
                savedAt = fs.statSync(latestLocalFile).mtime.toISOString();
              }
            }
            const driveFile = driveDir ? path.join(driveDir, 'gallery-backup-latest.json') : null;
            sendJson(res, 200, {
              ok: exists,
              savedAt,
              projectCount,
              localPath: latestLocalFile,
              drivePath: driveFile,
              driveSynced: Boolean(driveFile && fs.existsSync(driveFile)),
            });
            return;
          }

          if (req.method === 'GET' && pathname === '/api/gallery-backup/latest') {
            const driveFile = driveDir ? path.join(driveDir, 'gallery-backup-latest.json') : null;
            const sourceFile = fs.existsSync(latestLocalFile)
              ? latestLocalFile
              : driveFile && fs.existsSync(driveFile)
                ? driveFile
                : null;
            if (!sourceFile) {
              sendJson(res, 404, { ok: false, error: 'No backup file found on D: or Google Drive' });
              return;
            }
            const content = fs.readFileSync(sourceFile, 'utf8');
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
            const payload = {
              version: 1,
              app: 'VectorMotion Studio',
              exportedAt: savedAt,
              reason: body.reason || 'auto',
              projectCount: body.projects.length,
              projects: body.projects,
            };
            const jsonText = JSON.stringify(payload, null, 2);

            fs.mkdirSync(localDir, { recursive: true });
            fs.mkdirSync(historyDir, { recursive: true });
            fs.writeFileSync(latestLocalFile, jsonText, 'utf8');

            // Save rolling history snapshot (keep latest 20 snapshots)
            const stamp = savedAt.replace(/[:.]/g, '-').slice(0, 19);
            const historyFile = path.join(historyDir, `gallery-backup-${stamp}.json`);
            fs.writeFileSync(historyFile, jsonText, 'utf8');
            const histFiles = fs
              .readdirSync(historyDir)
              .filter((f) => f.startsWith('gallery-backup-') && f.endsWith('.json'))
              .sort();
            while (histFiles.length > 20) {
              const oldest = histFiles.shift();
              if (oldest) {
                fs.rmSync(path.join(historyDir, oldest), { force: true });
              }
            }

            let driveFile: string | null = null;
            let driveSynced = false;
            if (driveDir) {
              try {
                fs.mkdirSync(driveDir, { recursive: true });
                driveFile = path.join(driveDir, 'gallery-backup-latest.json');
                fs.writeFileSync(driveFile, jsonText, 'utf8');
                driveSynced = true;
              } catch {
                driveSynced = false;
              }
            }

            sendJson(res, 200, {
              ok: true,
              savedAt,
              projectCount: body.projects.length,
              localPath: latestLocalFile,
              drivePath: driveFile,
              driveSynced,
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

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      vectorMotionKitApiPlugin(),
      vectorMotionGalleryBackupPlugin(),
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

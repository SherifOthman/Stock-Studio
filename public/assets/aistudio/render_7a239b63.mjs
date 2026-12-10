import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = path.join(__dirname, 'output');
const PREVIEWS_DIR = path.join(OUTPUT_DIR, 'previews');

const FPS = 30;
const DEFAULT_DURATION_SEC = 4;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8'
};

async function resolveBinary(name) {
  try {
    await execFileAsync(name, ['-version']);
    return name;
  } catch {
    if (name === 'ffmpeg') {
      try {
        const mod = await import('ffmpeg-static');
        if (mod.default && fs.existsSync(mod.default)) {
          return mod.default;
        }
      } catch {
        // ignore
      }
    }
    throw new Error(`Required binary "${name}" was not found in PATH.`);
  }
}

function parseCliArgs() {
  const args = process.argv.slice(2);
  let resMode = 'auto';
  let only = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--res' && args[i + 1]) {
      resMode = args[i + 1].toLowerCase();
      i++;
    } else if (args[i] === '--only' && args[i + 1]) {
      only = args[i + 1]
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      i++;
    }
  }
  return { resMode, only };
}

function startStaticAndIngestServer(getFrameSink) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');

      if (req.method === 'POST' && reqUrl.pathname === '/frame') {
        const sink = getFrameSink();
        if (!sink || !sink.stdin || sink.stdin.destroyed) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('No active ffmpeg stdin stream');
          return;
        }

        const chunks = [];
        let totalLen = 0;
        req.on('data', (chunk) => {
          chunks.push(chunk);
          totalLen += chunk.length;
        });
        req.on('end', () => {
          const buf = Buffer.concat(chunks, totalLen);
          if (buf.length !== sink.expectedBytes) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end(`Expected ${sink.expectedBytes} bytes, received ${buf.length}`);
            return;
          }
          const ok = sink.stdin.write(buf);
          if (ok) {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok');
          } else {
            sink.stdin.once('drain', () => {
              res.writeHead(200, { 'Content-Type': 'text/plain' });
              res.end('ok');
            });
          }
        });
        req.on('error', (err) => {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(err.message);
        });
        return;
      }

      if (req.method === 'GET') {
        let filePath;
        if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
          filePath = path.join(__dirname, 'public', 'index.html');
        } else if (reqUrl.pathname.startsWith('/scenes/')) {
          filePath = path.join(__dirname, 'public', reqUrl.pathname);
        } else if (reqUrl.pathname.startsWith('/three/')) {
          filePath = path.join(__dirname, 'node_modules', reqUrl.pathname);
        } else {
          res.writeHead(404);
          res.end('Not found');
          return;
        }

        const normalized = path.normalize(filePath);
        if (!normalized.startsWith(__dirname)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }

        fs.readFile(normalized, (err, content) => {
          if (err) {
            res.writeHead(404);
            res.end('Not found');
            return;
          }
          const ext = path.extname(normalized);
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          res.end(content);
        });
        return;
      }

      res.writeHead(405);
      res.end('Method not allowed');
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

async function launchBrowser() {
  const launchArgs = [
    '--use-gl=angle',
    '--use-angle=d3d11',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--disable-gpu-sandbox',
    '--no-sandbox'
  ];

  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      const opts = {
        headless: true,
        args: launchArgs
      };
      if (channel) opts.channel = channel;
      const browser = await chromium.launch(opts);
      return { browser, channel: channel || 'chromium' };
    } catch {
      // try next channel
    }
  }
  throw new Error('Could not launch Chromium/Chrome/Edge via Playwright.');
}

function spawnFfmpegEncoder(ffmpegBin, width, height, outPath, encoding = {}) {
  const vflip = encoding.vflip !== false;
  const crf = encoding.crf ?? 14;
  const level = width > 1920 ? '5.1' : '4.2';

  const args = [
    '-y',
    '-f', 'rawvideo',
    '-pixel_format', 'rgba',
    '-video_size', `${width}x${height}`,
    '-framerate', String(FPS),
    '-i', 'pipe:0'
  ];

  if (vflip) {
    args.push('-vf', 'vflip');
  }

  args.push(
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', String(crf)
  );

  if (encoding.maxrate && encoding.bufsize) {
    args.push('-maxrate', encoding.maxrate, '-bufsize', encoding.bufsize);
  }

  args.push(
    '-pix_fmt', 'yuv420p',
    '-profile:v', 'high',
    '-level:v', level,
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-color_range', 'tv',
    '-movflags', '+faststart',
    outPath
  );

  const proc = spawn(ffmpegBin, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  const done = new Promise((resolve, reject) => {
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}:\n${stderr}`));
    });
    proc.on('error', reject);
  });

  return { proc, done };
}

async function probeVideo(ffprobeBin, videoPath) {
  const { stdout } = await execFileAsync(ffprobeBin, [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    videoPath
  ]);
  const info = JSON.parse(stdout);
  const vStream = info.streams.find((s) => s.codec_type === 'video');
  const format = info.format;
  const bytes = Number(format.size);
  const bitRateBps = Number(vStream.bit_rate || format.bit_rate);

  return {
    width: vStream.width,
    height: vStream.height,
    codec: vStream.codec_name,
    pixFmt: vStream.pix_fmt,
    frames: Number(vStream.nb_frames),
    durationSec: Number(format.duration),
    bitrateMbps: bitRateBps / 1_000_000,
    sizeMB: bytes / (1024 * 1024),
    sizeBytes: bytes
  };
}

async function extractPreviews(ffmpegBin, videoPath, prefix, totalFrames) {
  const targets = [
    { label: 'start', frame: 0 },
    { label: 'mid', frame: Math.floor(totalFrames / 2) },
    { label: 'end', frame: totalFrames - 1 }
  ];
  const paths = [];
  for (const t of targets) {
    const outJpg = path.join(PREVIEWS_DIR, `${prefix}_${t.label}.jpg`);
    await execFileAsync(ffmpegBin, [
      '-y',
      '-i', videoPath,
      '-vf', `select=eq(n\\,${t.frame})`,
      '-vframes', '1',
      '-q:v', '2',
      outJpg
    ]);
    paths.push({ label: t.label, frame: t.frame, path: outJpg });
  }
  return paths;
}

async function renderClip({ page, ffmpegBin, ffprobeBin, setFrameSink, clip, width, height, autoFallback }) {
  const outPath = path.join(OUTPUT_DIR, clip.filename);
  const totalFrames = (clip.durationSec ?? DEFAULT_DURATION_SEC) * FPS;
  const encodingOpts = {
    ...(clip.encoding || {}),
    vflip: clip.mode !== '2d'
  };
  let targetW = width;
  let targetH = height;

  await page.setViewportSize({ width: targetW, height: targetH });
  const glInfo = await page.evaluate(
    ({ sceneName, w, h }) => window.__initScene(sceneName, w, h),
    { sceneName: clip.sceneName, w: targetW, h: targetH }
  );

  console.log(`\n[${clip.id}] Renderer: ${glInfo.renderer}`);
  console.log(`[${clip.id}] Starting render @ ${targetW}x${targetH} (${totalFrames} frames @ ${FPS}fps)...`);

  let encoder = spawnFfmpegEncoder(ffmpegBin, targetW, targetH, outPath, encodingOpts);
  setFrameSink({ stdin: encoder.proc.stdin, expectedBytes: targetW * targetH * 4 });

  let startMs = performance.now();
  let restartedAt1080p = false;

  for (let i = 0; i < totalFrames; i++) {
    await page.evaluate(
      ({ idx, total }) => window.__renderAndSendFrame(idx, total),
      { idx: i, total: totalFrames }
    );

    // Safety guard: after 3 frames, if 4K is too slow (> 1.8s/frame), fall back to 1080p
    if (autoFallback && !restartedAt1080p && targetW > 1920 && i === 2) {
      const avgPerFrameSec = (performance.now() - startMs) / 1000 / 3;
      if (avgPerFrameSec > 1.8) {
        console.log(
          `[${clip.id}] 4K avg ${avgPerFrameSec.toFixed(2)}s/frame exceeds 1.8s threshold; switching cleanly to 1920x1080.`
        );
        encoder.proc.stdin.end();
        await encoder.done.catch(() => {});

        targetW = 1920;
        targetH = 1080;
        await page.setViewportSize({ width: targetW, height: targetH });
        await page.evaluate(
          ({ sceneName, w, h }) => window.__initScene(sceneName, w, h),
          { sceneName: clip.sceneName, w: targetW, h: targetH }
        );
        encoder = spawnFfmpegEncoder(ffmpegBin, targetW, targetH, outPath, encodingOpts);
        setFrameSink({ stdin: encoder.proc.stdin, expectedBytes: targetW * targetH * 4 });
        startMs = performance.now();
        i = -1;
        restartedAt1080p = true;
        continue;
      }
    }

    if ((i + 1) % 30 === 0 || i === totalFrames - 1) {
      const elapsed = ((performance.now() - startMs) / 1000).toFixed(2);
      console.log(`[${clip.id}] Frame ${i + 1}/${totalFrames} (${elapsed}s)`);
    }
  }

  encoder.proc.stdin.end();
  await encoder.done;
  setFrameSink(null);

  const totalRenderSec = (performance.now() - startMs) / 1000;
  const stats = await probeVideo(ffprobeBin, outPath);
  const previews = await extractPreviews(ffmpegBin, outPath, clip.previewPrefix, totalFrames);

  return {
    clip,
    outPath,
    glInfo,
    totalRenderSec,
    totalFrames,
    stats,
    previews
  };
}

async function main() {
  const { resMode, only } = parseCliArgs();
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.mkdirSync(PREVIEWS_DIR, { recursive: true });

  const ffmpegBin = await resolveBinary('ffmpeg');
  const ffprobeBin = await resolveBinary('ffprobe');

  let activeSink = null;
  const { server, port } = await startStaticAndIngestServer(() => activeSink);
  const baseUrl = `http://127.0.0.1:${port}/`;

  const { browser, channel } = await launchBrowser();
  console.log(`Browser channel: ${channel}`);
  console.log(`FFmpeg binary: ${ffmpegBin}`);

  const initialWidth = resMode === '1080p' ? 1920 : 3840;
  const initialHeight = resMode === '1080p' ? 1080 : 2160;
  const autoFallback = resMode === 'auto';

  const allClips = [
    {
      id: 'Sample 1',
      sceneName: 'abstract3d',
      filename: 'sample_01_abstract_3d.mp4',
      previewPrefix: 'sample_01',
      durationSec: 4,
      mode: 'webgl'
    },
    {
      id: 'Sample 2',
      sceneName: 'aiTech',
      filename: 'sample_02_ai_tech.mp4',
      previewPrefix: 'sample_02',
      durationSec: 4,
      mode: 'webgl'
    },
    {
      id: 'Sample 3',
      sceneName: 'glassRings3d',
      filename: 'sample_03_3d_glass_rings.mp4',
      previewPrefix: 'sample_03',
      durationSec: 8,
      mode: 'webgl',
      encoding: { crf: 18, maxrate: '12M', bufsize: '24M' }
    },
    {
      id: 'Sample 4',
      sceneName: 'growthChart2d',
      filename: 'sample_04_2d_growth_chart.mp4',
      previewPrefix: 'sample_04',
      durationSec: 6,
      mode: '2d',
      encoding: { crf: 18, maxrate: '12M', bufsize: '24M' }
    }
  ];

  const clips = only
    ? allClips.filter(
        (c) =>
          only.includes(c.previewPrefix.toLowerCase()) ||
          only.includes(c.sceneName.toLowerCase())
      )
    : allClips;

  if (clips.length === 0) {
    throw new Error(`No clips matched --only=${only?.join(',')}`);
  }

  const results = [];
  try {
    const context = await browser.newContext({
      viewport: { width: initialWidth, height: initialHeight },
      deviceScaleFactor: 1
    });
    const page = await context.newPage();
    page.on('pageerror', (err) => {
      console.error('Page error:', err);
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    for (const clip of clips) {
      const result = await renderClip({
        page,
        ffmpegBin,
        ffprobeBin,
        setFrameSink: (s) => {
          activeSink = s;
        },
        clip,
        width: initialWidth,
        height: initialHeight,
        autoFallback
      });
      results.push(result);
    }

    await context.close();
  } finally {
    await browser.close();
    server.close();
  }

  console.log('\n==================== RENDER SUMMARY ====================');
  for (const r of results) {
    console.log(`${r.clip.id}: ${r.outPath}`);
    console.log(
      `  Resolution : ${r.stats.width}x${r.stats.height} | Codec: ${r.stats.codec} (${r.stats.pixFmt}) | Frames: ${r.stats.frames} (${r.stats.durationSec.toFixed(2)}s)`
    );
    console.log(
      `  Bitrate    : ${r.stats.bitrateMbps.toFixed(2)} Mbps | Size: ${r.stats.sizeMB.toFixed(2)} MB (${r.stats.sizeBytes} bytes)`
    );
    console.log(`  Render Time: ${r.totalRenderSec.toFixed(2)} s (${(r.totalRenderSec / r.totalFrames).toFixed(3)} s/frame)`);
    console.log(`  Previews   : ${r.previews.map((p) => `${p.label}=${path.basename(p.path)}`).join(', ')}`);
  }
  console.log('========================================================\n');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const mode = process.env.VM_RENDER_MODE === 'performance' ? 'performance' : 'stable';
export function browserOptions(engine) {
  const args = ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'];
  if (engine === '2d-canvas') args.push('--disable-gpu');
  else if (process.env.VM_WEBGL_BACKEND === 'software') args.push('--use-gl=angle', '--use-angle=swiftshader');
  return { headless: true, chromiumSandbox: true, args };
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readSmallJsonBody(req, limitBytes = 8192) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      resolve(val);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        finish({});
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        finish(raw ? JSON.parse(raw) : {});
      } catch {
        finish({});
      }
    });
    req.on('error', () => finish({}));
  });
}

async function bindCoordinatorServer(studio, engine, cancelled, port, yieldable) {
  const started = Date.now();
  const fastLaneQueue = [];
  const fastLaneListeners = new Set();
  let activeLease = null;
  let released = false;

  const notifyFastLane = () => {
    for (const fn of fastLaneListeners) {
      try { fn(); } catch { /* ignore listener errors */ }
    }
  };

  const server = createServer(async (req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && reqPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
      res.end(JSON.stringify({
        service: 'vectormotion-render',
        studio,
        engine,
        mode,
        started,
        elapsedMs: Date.now() - started,
        serverRssBytes: process.memoryUsage().rss,
        yieldable: Boolean(yieldable),
        fastLaneActive: Boolean(activeLease),
        pendingFastLaneCount: fastLaneQueue.length,
        fastLaneAvailable: true,
      }));
      return;
    }

    if (req.method === 'POST' && reqPath === '/fast-lane/acquire') {
      if (!yieldable || released) {
        res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
        res.end(JSON.stringify({ ok: false, yieldable: Boolean(yieldable), released }));
        return;
      }
      const body = await readSmallJsonBody(req);
      if (released) {
        res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
        res.end(JSON.stringify({ ok: false, released: true }));
        return;
      }
      const token = randomUUID();
      const waiter = {
        token,
        pid: typeof body?.pid === 'number' ? body.pid : null,
        studio: typeof body?.studio === 'string' ? body.studio : 'unknown',
        engine: typeof body?.engine === 'string' ? body.engine : 'unknown',
        granted: false,
        res,
      };
      fastLaneQueue.push(waiter);
      req.on('close', () => {
        if (waiter.granted) return;
        const idx = fastLaneQueue.indexOf(waiter);
        if (idx >= 0) fastLaneQueue.splice(idx, 1);
      });
      notifyFastLane();
      return;
    }

    if (req.method === 'POST' && reqPath === '/fast-lane/release') {
      const body = await readSmallJsonBody(req);
      const token = typeof body?.token === 'string' ? body.token : '';
      let matched = false;
      if (activeLease && activeLease.token === token) {
        matched = true;
        activeLease.finish();
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
      res.end(JSON.stringify({ ok: matched }));
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise((resolve, reject) => {
    function fail(err) { server.off('listening', ready); reject(err); }
    function ready() { server.off('error', fail); resolve(); }
    server.once('error', fail);
    server.once('listening', ready);
    server.listen({ port, host: '127.0.0.1', exclusive: true });
  });

  const acquired = Date.now();
  console.info('[render]', new Date().toISOString(), studio, engine, mode, 'waitMs', acquired - started);

  const hasFastLanePending = () => !released && fastLaneQueue.length > 0;

  const onFastLanePending = (listener) => {
    fastLaneListeners.add(listener);
    if (hasFastLanePending()) {
      try { listener(); } catch { /* ignore */ }
    }
    return () => fastLaneListeners.delete(listener);
  };

  const yieldIfFastLanePending = async () => {
    while (!released && fastLaneQueue.length > 0 && !cancelled?.()) {
      const waiter = fastLaneQueue.shift();
      if (!waiter || waiter.res.destroyed || !isPidAlive(waiter.pid)) {
        continue;
      }

      let resolveLease;
      const leaseDone = new Promise((resolve) => { resolveLease = resolve; });
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(safetyTimer);
        clearInterval(livenessTimer);
        if (activeLease?.token === waiter.token) activeLease = null;
        resolveLease();
      };

      const safetyTimer = setTimeout(finish, 180_000);
      if (typeof safetyTimer.unref === 'function') safetyTimer.unref();

      const livenessTimer = setInterval(() => {
        if (released || cancelled?.() || !isPidAlive(waiter.pid)) {
          finish();
        }
      }, 1000);
      if (typeof livenessTimer.unref === 'function') livenessTimer.unref();

      activeLease = { token: waiter.token, pid: waiter.pid, finish };
      waiter.granted = true;
      try {
        waiter.res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
        waiter.res.end(JSON.stringify({ ok: true, token: waiter.token }));
      } catch {
        finish();
        continue;
      }

      await leaseDone;
    }
  };

  const release = () => {
    if (released) return;
    released = true;
    while (fastLaneQueue.length > 0) {
      const w = fastLaneQueue.shift();
      if (w && !w.res.destroyed) {
        try {
          w.res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
          w.res.end(JSON.stringify({ ok: false, slotReleased: true }));
        } catch { /* ignore */ }
      }
    }
    activeLease?.finish();
    server.close();
    server.closeAllConnections();
    console.info('[render]', new Date().toISOString(), studio, 'runnerMs', Date.now() - acquired, 'serverRss', process.memoryUsage().rss);
  };

  return { release, hasFastLanePending, yieldIfFastLanePending, onFastLanePending };
}

async function requestFastLaneLease(studio, engine, cancelled, port) {
  const ac = new AbortController();
  let checkTimer = null;
  if (cancelled) {
    checkTimer = setInterval(() => {
      if (cancelled()) ac.abort();
    }, 150);
    if (typeof checkTimer.unref === 'function') checkTimer.unref();
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/fast-lane/acquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studio, engine, pid: process.pid }),
      signal: ac.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.ok || typeof data.token !== 'string') return null;
    const token = data.token;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      void fetch(`http://127.0.0.1:${port}/fast-lane/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(2000),
      }).catch(() => {});
    };
  } catch {
    return null;
  } finally {
    if (checkTimer) clearInterval(checkTimer);
  }
}

// The OS releases this loopback listener if a worker exits, including a hard crash.
// Image and video servers run in separate processes, so a JS semaphore is insufficient.
export async function acquireYieldableRenderSlot(studio, engine, cancelled = () => false, port = 4141) {
  const started = Date.now();
  for (;;) {
    if (cancelled()) throw new Error('Render cancelled while waiting');
    try {
      return await bindCoordinatorServer(studio, engine, cancelled, port, true);
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      const status = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(1500) })
        .then((r) => r.json()).catch(() => null);
      if (status && status.service !== 'vectormotion-render') throw Error('Render coordination port is busy: ' + port);
      if (Date.now() - started > 900000) throw Error('Timed out waiting for another render. Check the queue.');
      await delay(400);
    }
  }
}

export async function acquireRenderSlot(studio, engine, cancelled = () => false, port = 4141, options = {}) {
  const started = Date.now();
  const isFastLane = options?.priority === 'fast-lane';
  for (;;) {
    if (cancelled()) throw new Error('Render cancelled while waiting');
    try {
      const ctrl = await bindCoordinatorServer(studio, engine, cancelled, port, false);
      return ctrl.release;
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      const status = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(1500) })
        .then((r) => r.json()).catch(() => null);
      if (status && status.service !== 'vectormotion-render') throw Error('Render coordination port is busy: ' + port);
      if (isFastLane && status?.yieldable) {
        const leaseRelease = await requestFastLaneLease(studio, engine, cancelled, port);
        if (leaseRelease) {
          console.info('[render]', new Date().toISOString(), studio, engine, 'fast-lane waitMs', Date.now() - started);
          return leaseRelease;
        }
        await delay(50);
        continue;
      }
      if (Date.now() - started > 900000) throw Error('Timed out waiting for another render. Check the queue.');
      await delay(isFastLane ? 150 : 400);
    }
  }
}

export async function withRenderSlot(studio, engine, launch, cancelled, options = {}) {
  const release = await acquireRenderSlot(studio, engine, cancelled, 4141, options);
  try {
    if (cancelled?.()) throw Error('Render cancelled');
    const browser = await launch();
    browser.once('disconnected', release);
    if (!browser.isConnected()) throw Error('Renderer exited during startup');
    if (cancelled?.()) { await browser.close(); throw Error('Render cancelled'); }
    return browser;
  } catch (err) { release(); throw err; }
}

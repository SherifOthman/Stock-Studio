import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export const mode = process.env.VM_RENDER_MODE === 'performance' ? 'performance' : 'stable';
export function browserOptions(engine) {
  const args = ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'];
  if (engine === '2d-canvas') args.push('--disable-gpu');
  else if (process.env.VM_WEBGL_BACKEND === 'software') args.push('--use-gl=angle', '--use-angle=swiftshader');
  return { headless: true, chromiumSandbox: true, args };
}

// The OS releases this loopback listener if a worker exits, including a hard crash.
// Image and video servers run in separate processes, so a JS semaphore is insufficient.
export async function acquireRenderSlot(studio, engine, cancelled = () => false, port = 4141) {
  const started = Date.now();
  const server = createServer((req, res) => {
    if (req.url !== '/health') return res.writeHead(404).end();
    res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store','Connection':'close'});
    res.end(JSON.stringify({service:'vectormotion-render', studio, engine, mode, started,
      elapsedMs: Date.now()-started, serverRssBytes: process.memoryUsage().rss}));
  });
  for (;;) {
    if (cancelled()) throw new Error('Render cancelled while waiting');
    try {
      await new Promise((resolve, reject) => {
        function fail(err) { server.off('listening', ready); reject(err); }
        function ready() { server.off('error', fail); resolve(); }
        server.once('error', fail);
        server.once('listening', ready);
        server.listen({port, host:'127.0.0.1', exclusive:true});
      });
      break;
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      const status = await fetch('http://127.0.0.1:'+port+'/health',{signal: AbortSignal.timeout(1500)})
        .then(r=>r.json()).catch(()=>null);
      if (status && status.service !== 'vectormotion-render') throw Error('Render coordination port is busy: '+port);
      if (Date.now()-started > 900000) throw Error('Timed out waiting for another render. Check the queue.');
      await delay(400);
    }
  }
  const acquired = Date.now();
  console.info('[render]',new Date().toISOString(),studio,engine,mode,'waitMs',acquired-started);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    server.close();
    server.closeAllConnections();
    console.info('[render]',new Date().toISOString(),studio,'runnerMs',Date.now()-acquired,'serverRss',process.memoryUsage().rss);
  };
}

export async function withRenderSlot(studio, engine, launch, cancelled) {
  const release = await acquireRenderSlot(studio, engine, cancelled);
  try {
    if (cancelled?.()) throw Error('Render cancelled');
    const browser = await launch();
    browser.once('disconnected', release);
    if (!browser.isConnected()) throw Error('Renderer exited during startup');
    if (cancelled?.()) { await browser.close(); throw Error('Render cancelled'); }
    return browser;
  } catch (err) { release(); throw err; }
}

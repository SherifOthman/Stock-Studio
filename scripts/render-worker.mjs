// No MCP, editor, Vite dev server or open browser required.
import fs from 'node:fs';
import path from 'node:path';
import {createServer} from 'node:http';
import {setTimeout as wait} from 'node:timers/promises';
import {workerFiles,atomic} from '../shared/renderWorker.mjs';
import {build} from 'esbuild';
import {register} from 'tsx/esm/api';

const [, , directory, studio] = process.argv;
if (!['image','video'].includes(studio)) throw Error('Unknown studio');
const files = workerFiles(directory,studio);
const journal = path.join(directory,studio+'-pending-exports-v1.json');
const video = studio === 'video';
const name = video ? 'Video' : 'Image';
const bundle = await build({
  stdin: {contents: 'import React from "react"; import {createRoot} from "react-dom/client"; import {'+
    name+'RenderRunnerPage as Page} from "./src/'+studio+'/'+name+'RenderRunnerPage";'+
    'createRoot(document.getElementById("root")).render(React.createElement(Page));',
    resolveDir:process.cwd(),loader:'tsx'},
  define:{'process.env.NODE_ENV':'"production"'},bundle:true,write:false,format:'iife',platform:'browser',jsx:'automatic'
});
const server = createServer((req,res) => {
  if (req.url === '/runner.js') return res.writeHead(200,{'Content-Type':'text/javascript'}).end(bundle.outputFiles[0].contents);
  if (req.url?.split('?')[0] !== '/') return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><div id="root"></div><script src="/runner.js"></script>');
});
await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
const runner = 'http://127.0.0.1:'+server.address().port;
process.env.VIDEO_STUDIO_UI_URL = process.env.IMAGE_STUDIO_UI_URL = runner;
register();
const base = '../'+studio+'-mcp-server/src/';
const { [name+'SessionStore']: Store } = await import(base+'sessionState.ts');
const { [name+'RenderPipeline']: Pipeline } = await import(base+'renderPipeline.ts');
const { [name+'StudioWebSocketBridge']: Bridge } = await import(base+'bridge.ts');
const port = Number(process.env[studio.toUpperCase()+'_MCP_HTTP_PORT'] || (video ? 4120 : 4130));
const store = new Store({persist:false});
const engine = new Pipeline(store,new Bridge(store,port),port);
const wake = video ? engine.getWakeLock() : engine.wakeLock;
async function run(job) {
  const id = job.item.jobId;
  let timer;
  try {
    const control = () => {
      const op = files.read(id,'command');
      if (op === 'cancel') void engine.cancelActiveRender({tier:'final',jobId:id});
      else if (video && op === 'pause') engine.pauseActiveExport();
      else if (video && op === 'resume') engine.resumeActiveExport();
    };
    if (files.read(id,'command') === 'cancel') return {ok:false,cancelled:true};
    wake.acquire(id);
    let previous = '';
    timer = setInterval(() => {
      try {
        control();
        const {frame,totalFrames,etaSec,elapsedSec,paused,message} = job.item;
        const progress = {frame,totalFrames,etaSec,elapsedSec,paused,message};
        if (JSON.stringify(progress) !== previous) {
          atomic(files.file(id,'progress'),progress);
          previous = JSON.stringify(progress);
        }
      } catch (err) { console.error(err); }
    },300);
    return await engine.runWorkerJob(job);
  } catch (error) {
    return {ok:false,error:String(error)};
  } finally {clearInterval(timer); wake.release(id);}
}

for (let w = 0; w < 10 && files.read('worker','pid') !== process.pid; w++) await wait(50);
let idle = Date.now();
while (files.read('worker','pid') === process.pid) {
  const jobs = JSON.parse(fs.readFileSync(journal,'utf8'));
  const job = jobs.find(j => ['queued','rendering'].includes(j.item.status) &&
    !fs.existsSync(files.file(j.item.jobId,'result')));
  if (!job) {
    if (Date.now()-idle > 60000) break;
    await wait(400);
    continue;
  }
  const result = await run(job);
  atomic(files.file(job.item.jobId,'result'), {...result, jobId:job.item.jobId,tabId:job.item.tabId,tier:'final'});
  idle = Date.now();
}
server.close();
process.exit(0);

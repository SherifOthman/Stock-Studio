import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
export function atomic(file, value) {
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value));
  fs.renameSync(temp, file);
}

export function workerFiles(directory, studio) {
  const dir = path.join(directory, studio + '-worker');
  fs.mkdirSync(dir, {recursive:true});
  const file = (id, ext) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('Invalid render ID');
    return path.join(dir, id + '.' + ext);
  };
  const read = (id, ext) => {
    const target = file(id,ext);
    return fs.existsSync(target) ? JSON.parse(fs.readFileSync(target,'utf8')) : null;
  };
  function running() {
    const pid = read('worker','pid');
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  function start() {
    if (running()) return;
    const log = fs.openSync(path.join(dir,'worker.log'),'a');
    try {
      const child = spawn(process.execPath, [path.join(root,'scripts','render-worker.mjs'),directory,studio], {
        cwd:root, detached:true, windowsHide:true, stdio:['ignore',log,log]
      });
      child.on('error', err => console.error('Render worker launch failed', err));
      if (!child.pid) throw Error('Unable to launch render worker');
      atomic(file('worker','pid'),child.pid);
      child.unref();
    } finally { fs.closeSync(log); }
  }
  const command = (id, op) => atomic(file(id,'command'),op);
  async function monitor(item, update) {
    const id = item.jobId;
    let previous = '';
    for (;;) {
      const done = read(id,'result');
      if (done) return done;
      if (!running()) {
        const last = read(id,'result');
        if (last) return last;
        throw Error('Render worker stopped. Check worker.log and retry.');
      }
      const progress = read(id,'progress');
      if (
        progress &&
        Number(progress.frame ?? 0) >= Number(item.frame ?? 0) &&
        previous !== JSON.stringify(progress)
      ) {
        previous = JSON.stringify(progress);
        Object.assign(item,progress);
        update(progress);
      }
      await wait(400);
    }
  }
  function clear(id) {
    for (const ext of ['result','progress','command']) {
      try { fs.unlinkSync(file(id,ext)); } catch { /* already removed */ }
    }
  }
  return {file,read,start,running,command,monitor,clear};
}

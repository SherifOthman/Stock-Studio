import {workerFiles} from './renderWorker.mjs';
import fs from 'node:fs';
import path from 'node:path';

// Only write on queue transitions. Progress broadcasts may arrive several times a second.
export function exportJournal(directory, studio) {
  const file = path.join(directory, studio + '-pending-exports-v1.json');
  const worker = workerFiles(directory,studio);
  let signature;
  let failure;
  return {
    worker,
    async monitor(item, update) {
      if (failure) throw failure;
      if (!worker.read(item.jobId,'result')) worker.start();
      return worker.monitor(item,update);
    },
    read() {
      try {
        if (!fs.existsSync(file)) return [];
        const jobs = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(jobs)) throw Error('Invalid export queue');
        return jobs.filter(job => job?.item?.jobId && typeof job.scene?.code === 'string' && job.settings)
          .map(job => worker.read(job.item.jobId,'result') || (worker.running() && job.item.status !== 'error')
            ? {...job, resolveWaiters:[], item:{...job.item,status:'queued',paused:false,error:undefined}}
            : ({
            ...job, resolveWaiters: [],
            item: { ...job.item, status: 'error', paused: false,
              error: job.item.error || 'Interrupted by a restart. Retry to render from the beginning.' }
          }));
      } catch (err) {
        console.error('Cannot load pending exports', err);
        return [];
      }
    },
    save(queue) {
      const pending = queue.filter(job => ['rendering','queued','error'].includes(job.item.status));
      const next = pending.map(job => job.item.jobId + ':' + job.item.status).join(',');
      if (signature === next) return;
      try {
        fs.mkdirSync(directory, {recursive:true});
        const tmp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(pending, (k,v) => k === 'resolveWaiters' ? undefined : v));
        fs.renameSync(tmp, file);
        signature = next;
        failure = undefined;
        for (const {item} of queue) {
          if (item.status === 'cancelled' && !worker.read(item.jobId,'result')) worker.command(item.jobId,'cancel');
          if (!['queued','rendering'].includes(item.status) && worker.read(item.jobId,'result')) worker.clear(item.jobId);
        }
      } catch (err) {
        failure = err;
        console.error('Cannot persist pending exports', err);
      }
    }
  };
}

import { randomUUID } from 'node:crypto';
import { dirname, extname, join } from 'node:path';
import { renameSync, statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';

// Same volume for atomic replacement. FFmpeg needs the actual container extension.
export function stageExport(destination) {
  const path = join(dirname(destination), '.vm-' + randomUUID() + extname(destination));
  let published = false;
  return {
    path,
    publish() {
      const file = statSync(path);
      if (!file.isFile() || !file.size) throw new Error('Encoder produced an empty file.');
      renameSync(path, destination);
      published = true;
    },
    async discard() {
      if (published) return;
      try {
        for (let attempt = 0; ; attempt++) {
          try { await unlink(path); return; }
          catch (err) {
            if (err.code === 'ENOENT') return;
            if (attempt >= 5 || !['EBUSY', 'EPERM'].includes(err.code)) throw err;
            await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
          }
        }
      } catch (err) {
        console.warn('Could not remove temporary export', path, err);
      }
    },
  };
}

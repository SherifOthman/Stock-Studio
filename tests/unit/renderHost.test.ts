import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireRenderSlot, browserOptions } from '../../shared/renderHost.mjs';
import { createServer } from 'node:net';

test('image and video workers serialize, support cancellation and release exactly once', async () => {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>(r => probe.close(() => r()));
  const release = await acquireRenderSlot('image','2d-canvas',undefined,address.port);
  try {
    let cancelled = false;
    const wait = acquireRenderSlot('video','3d-webgl',()=>cancelled,address.port);
    cancelled = true;
    await assert.rejects(wait,/cancelled/);
    assert.equal((await fetch('http://127.0.0.1:'+address.port+'/health').then(r=>r.json())).studio,'image');
  } finally { release(); release(); }
  (await acquireRenderSlot('video','3d-webgl',undefined,address.port))();
});

test('headless defaults retain sandbox and GPU compatibility checks', () => {
  for (const engine of ['2d-canvas','3d-webgl']) {
    const options = browserOptions(engine);
    assert.equal(options.chromiumSandbox,true);
    assert.doesNotMatch(options.args.join(' '),/no-sandbox|disable-gpu-sandbox|ignore-gpu-blocklist/);
  }
});

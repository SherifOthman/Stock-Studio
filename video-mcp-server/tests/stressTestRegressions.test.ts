import assert from 'node:assert/strict';
import test from 'node:test';
import { auditSceneSource } from '../src/auditEngine.js';
import { CancellableFifoLock } from '../src/draftQueueUtils.js';

test('Video auditEngine exempts W3C SVG/XML namespaces from zero_network while blocking real external URLs', () => {
  const svgCode = `
    export function createScene(ctx, vmVideo, tracker) {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>';
      return {
        engine: '2d-canvas',
        renderFrame(ctx2d, frame) {
          ctx2d.clearRect(0, 0, ctx.width, ctx.height);
          void svg;
        },
        dispose() {}
      };
    }
  `;
  const cleanChecks = auditSceneSource(svgCode);
  const netCheckClean = cleanChecks.find((c) => c.id === 'zero_network');
  assert.equal(netCheckClean?.status, 'pass', 'W3C SVG/XLink XML namespaces must not trigger zero_network fail');

  const badCode = `
    export function createScene(ctx, vmVideo, tracker) {
      const url = 'https://cdn.example.com/texture.png';
      return { engine: '2d-canvas', renderFrame() { void url; }, dispose() {} };
    }
  `;
  const badChecks = auditSceneSource(badCode);
  const netCheckBad = badChecks.find((c) => c.id === 'zero_network');
  assert.equal(netCheckBad?.status, 'fail', 'External CDN URLs must still fail zero_network');
});

test('CancellableFifoLock serializes parallel tasks in FIFO order and resolves cancelled queued tasks cleanly without hanging', async () => {
  const lock = new CancellableFifoLock();
  const order: string[] = [];

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const p1 = lock.enqueue(
    async () => {
      order.push('start-1');
      await firstGate;
      order.push('end-1');
      return { cancelled: false, value: 'res-1' };
    },
    () => ({ cancelled: true, value: '' })
  );

  const p2 = lock.enqueue(
    async () => {
      order.push('run-2');
      return { cancelled: false, value: 'res-2' };
    },
    () => ({ cancelled: true, value: '' })
  );

  const p3 = lock.enqueue(
    async () => {
      order.push('run-3');
      return { cancelled: false, value: 'res-3' };
    },
    () => ({ cancelled: true, value: '' })
  );

  // Wait one tick so p1 is actively running and p2/p3 are queued
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lock.pendingCount(), 2);

  // Cancel queued tasks while p1 is still running
  const cancelledCount = lock.cancelPending();
  assert.equal(cancelledCount, 2);

  // p2 and p3 must settle immediately with cancelled=true (no hanging Promises!)
  const [r2, r3] = await Promise.all([p2, p3]);
  assert.equal(r2.cancelled, true);
  assert.equal(r3.cancelled, true);

  // Finish p1
  releaseFirst();
  const r1 = await p1;
  assert.equal(r1.cancelled, false);
  assert.equal(r1.value, 'res-1');
  assert.deepEqual(order, ['start-1', 'end-1']);

  // Verify subsequent normal FIFO execution still works cleanly
  const fifoOrder: number[] = [];
  const [a, b] = await Promise.all([
    lock.enqueue(
      async () => {
        fifoOrder.push(1);
        await new Promise((r) => setTimeout(r, 20));
        fifoOrder.push(2);
        return 'A';
      },
      () => 'CANCELLED'
    ),
    lock.enqueue(
      async () => {
        fifoOrder.push(3);
        return 'B';
      },
      () => 'CANCELLED'
    ),
  ]);
  assert.deepEqual(fifoOrder, [1, 2, 3]);
  assert.equal(a, 'A');
  assert.equal(b, 'B');
});

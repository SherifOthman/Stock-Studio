import assert from 'node:assert/strict';
import test from 'node:test';
import { runImageCodeAudit } from '../src/auditEngine.js';
import { createDefaultImageSettings } from '../src/sessionState.js';

test('Image auditEngine exempts W3C SVG/XML namespaces from zero_network while blocking real external URLs', () => {
  const settings = createDefaultImageSettings();
  const svgCode = `
    export function createScene(ctx, vmVideo, tracker) {
      const logoSvg = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M0 0 L10 10 Z"/></svg>';
      return {
        engine: '2d-canvas',
        renderFrame(ctx2d) {
          ctx2d.clearRect(0, 0, ctx.width, ctx.height);
          void logoSvg;
        },
        dispose() {}
      };
    }
  `;
  const cleanReport = runImageCodeAudit(
    {
      sceneId: 'svg_ns_ok',
      title: 'SVG Namespace Test',
      engine: '2d-canvas',
      code: svgCode,
      updatedAt: new Date().toISOString(),
    },
    settings
  );
  const netClean = cleanReport.checks.find((c) => c.id === 'zero_network');
  assert.equal(netClean?.status.toLowerCase(), 'pass', 'W3C SVG/XLink XML namespaces must not fail zero_network');

  const badCode = `
    export function createScene(ctx, vmVideo, tracker) {
      const asset = 'https://assets.example.com/photo.jpg';
      return { engine: '2d-canvas', renderFrame() { void asset; }, dispose() {} };
    }
  `;
  const badReport = runImageCodeAudit(
    {
      sceneId: 'cdn_url_bad',
      title: 'Bad CDN URL Test',
      engine: '2d-canvas',
      code: badCode,
      updatedAt: new Date().toISOString(),
    },
    settings
  );
  const netBad = badReport.checks.find((c) => c.id === 'zero_network');
  assert.equal(netBad?.status.toLowerCase(), 'fail', 'External URLs must still fail zero_network');
});

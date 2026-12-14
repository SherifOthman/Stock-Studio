import test from 'node:test';
import assert from 'node:assert/strict';
import { examples } from '../../unified-mcp-server/src/studioGuidance';
import { compileVideoSceneCode, vmVideo } from '../../src/video/sdk';
import { ThreeResourceTracker } from '../../src/video/sdk/threeHelpers';

test('Hub examples instantiate with the actual studio SDK', () => {
  for (const [engine,code] of Object.entries(examples)) {
    const result = compileVideoSceneCode(code);
    if (!result.ok) throw Error(result.error);
    const tracker = new ThreeResourceTracker();
    try {
      const scene = result.factory.createScene({width:960,height:540} as never,vmVideo,tracker);
      assert.equal(scene.engine,engine);
      if(scene.engine === '3d-webgl') {
        scene.update({phase:0.25} as never);
        assert.ok(scene.scene.children.length >= 3);
      } else {
        let calls = 0;
        scene.renderFrame({clearRect(){},beginPath(){},arc(){calls++},fill(){}} as never,{phase:0.25} as never);
        assert.equal(calls,1);
      }
    } finally { tracker.disposeAll(); }
  }
});

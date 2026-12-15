import '../helpers/domEnv';
import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { defaultImageBridgeAdapter } from '../../src/image/imageBridgeAdapter';
import App from '../../src/App';
import { defaultBridgeAdapter } from '../../src/adapters/bridgeAdapter';
import { useStudioStore } from '../../src/store/useStudioStore';
import { useImageStudioStore } from '../../src/image/useImageStudioStore';
import { useWorkspaceStore } from '../../src/video/useWorkspaceStore';
import { useVideoStudioStore } from '../../src/video/useVideoStudioStore';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function mountApp(): { container: HTMLDivElement; root: Root; unmount: () => void } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(React.createElement(App));
  });
  return {
    container,
    root,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

test('Workspace Isolation: defaults to SVG Studio, keeps Gallery strictly SVG-only, and disposes Video runtime resources when switching back to SVG', () => {
  const origInit = useStudioStore.getState().initialize;
  useStudioStore.setState({ initialize: async () => {} });
  useWorkspaceStore.setState({ activeWorkspace: 'svg' });
  useVideoStudioStore.setState({
    scene: null,
    playing: false,
    bridgeStatus: 'disconnected',
    showRightPanel: true,
    viewMode: 'live',
  });

  const initialTabs = useStudioStore.getState().tabs.map((t) => t.id);
  const { container, unmount } = mountApp();

  try {
    // 1. Default workspace is SVG Studio with SVG Catalog + Import SVG buttons present and Video workspace absent
    assert.equal(useWorkspaceStore.getState().activeWorkspace, 'svg');
    assert.equal(container.querySelector('[data-testid="video-studio-workspace"]'), null);
    const svgHeaderButtons = Array.from(container.querySelectorAll('button')).map((b) =>
      (b.textContent || '').trim()
    );
    assert.ok(
      svgHeaderButtons.some((t) => t.includes('Projects')),
      'SVG Studio must render the unified Projects button'
    );
    assert.ok(
      svgHeaderButtons.some((t) => t.includes('Import SVG')),
      'SVG Studio must render the Import SVG button'
    );

    // 2. Click "Video Studio" tab in WorkspaceModeSwitch
    const videoTabBtn = container.querySelector(
      '[aria-label="Workspace Switcher"] button[role="tab"]:nth-of-type(2)'
    ) as HTMLButtonElement | null;
    assert.ok(videoTabBtn, 'Video Studio tab button must be rendered in StudioHeader');
    act(() => {
      videoTabBtn.click();
    });

    assert.equal(useWorkspaceStore.getState().activeWorkspace, 'video');
    assert.ok(
      container.querySelector('[data-testid="video-studio-workspace"]'),
      'Video Studio workspace must mount when activeWorkspace === "video"'
    );

    // 3. Verify ZERO SVG Import / SVG Gallery / EPS-10 modal triggers exist in Video Studio
    const videoText = container.textContent || '';
    assert.ok(
      !videoText.includes('Project Gallery') && !videoText.includes('Backup Workspace'),
      'Video Studio must never render SVG Gallery or SVG backup UI'
    );
    const videoButtons = Array.from(container.querySelectorAll('button')).map((b) =>
      (b.textContent || '').trim()
    );
    assert.ok(
      !videoButtons.some((t) => t.startsWith('Gallery') || t.includes('Import SVG')),
      'Video Studio header must NOT include SVG Gallery or Import SVG buttons'
    );

    // 4. Register a mock WebGL runtime disposer + draft scene + playing=true, then switch back to SVG Studio
    let disposerCalls = 0;
    const unregister = useVideoStudioStore.getState().registerRuntimeDisposer(() => {
      disposerCalls++;
    });
    act(() => {
      useVideoStudioStore.getState().setPlaying(true);
      useVideoStudioStore.setState({
        scene: {
          sceneId: 'vid_test_01',
          title: 'Glass Ribbons Loop',
          engine: '3d-webgl',
          code: 'export function renderFrame() {}',
          updatedAt: new Date().toISOString(),
        },
      });
    });

    // Updating backgroundMode to transparent auto-switches format to mov-prores4444
    act(() => {
      useVideoStudioStore.getState().updateSettings({ backgroundMode: 'transparent' });
    });
    assert.equal(useVideoStudioStore.getState().settings.format, 'mov-prores4444');

    // Click "Image Studio" tab to verify 3-way isolation & transparent PNG lock
    const imageTabBtn = container.querySelector(
      '[aria-label="Workspace Switcher"] button[role="tab"]:nth-of-type(3)'
    ) as HTMLButtonElement | null;
    assert.ok(imageTabBtn, 'Image Studio tab button must be rendered in WorkspaceModeSwitch');
    act(() => {
      imageTabBtn.click();
    });

    assert.equal(useWorkspaceStore.getState().activeWorkspace, 'image');
    assert.ok(
      container.querySelector('[data-testid="image-studio-workspace"]'),
      'Image Studio workspace must mount when activeWorkspace === "image"'
    );
    act(() => {
      useImageStudioStore.getState().updateSettings({ backgroundMode: 'transparent' });
    });
    assert.equal(useImageStudioStore.getState().settings.format, 'png');

    // Click "SVG Studio" tab to return to SVG Studio
    const svgTabBtn = container.querySelector(
      '[aria-label="Workspace Switcher"] button[role="tab"]:nth-of-type(1)'
    ) as HTMLButtonElement | null;
    assert.ok(svgTabBtn, 'SVG Studio tab button must be rendered in ImageStudioHeader');
    act(() => {
      svgTabBtn.click();
    });

    unregister();

    // 5. Verify runtime resources were released, playback paused, scene code preserved, and SVG tabs untouched
    assert.equal(useWorkspaceStore.getState().activeWorkspace, 'svg');
    assert.equal(disposerCalls, 1, 'Switching away from Video Studio must invoke GPU/runtime disposer');
    assert.equal(useVideoStudioStore.getState().playing, false, 'Playback must pause on workspace exit');
    assert.equal(
      useVideoStudioStore.getState().scene?.code,
      'export function renderFrame() {}',
      'Video scene code must remain preserved in Video store after releasing WebGL resources'
    );
    assert.deepEqual(
      useStudioStore.getState().tabs.map((t) => t.id),
      initialTabs,
      'SVG Studio tabs must remain completely untouched'
    );
  } finally {
    useStudioStore.setState({ initialize: origInit });
    defaultImageBridgeAdapter.disconnect();
    defaultBridgeAdapter.disconnect();
    useVideoStudioStore.getState().deactivateBridge();
    useWorkspaceStore.setState({ activeWorkspace: 'svg' });
    unmount();
  }
});

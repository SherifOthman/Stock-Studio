import '../helpers/domEnv';
import test from 'node:test';
import assert from 'node:assert/strict';
import { useStudioStore } from '../../src/store/useStudioStore';
import { useWorkspaceStore } from '../../src/video/useWorkspaceStore';
import { StudioBridgeAdapter } from '../../src/adapters/bridgeAdapter';
import { extractLayers } from '../../src/core/document/svgEngine';

function resetStoreToFreshSingleTab(): string {
  const store = useStudioStore.getState();
  // Create a fresh tab and close all other tabs to start clean
  const fresh = store.createDocumentTab({
    name: 'Test Workspace',
    width: 1600,
    height: 1000,
    backgroundColor: '#0F172A',
    activateInUi: true,
  });
  for (const t of useStudioStore.getState().tabs) {
    if (t.id !== fresh.id) {
      useStudioStore.getState().closeDocumentTab(t.id);
    }
  }
  useWorkspaceStore.setState({ followAiGlobal: false });
  useStudioStore.setState({
    followAiLive: false,
    aiActiveTabId: null,
    aiLastActivity: null,
    backgroundActivityTabIds: {},
    clipboardLayers: [],
    clipboardSourceTabId: null,
    selectedLayerIds: [],
    selectedLayerId: null,
    isolatedLayerIds: [],
    isolatedGroupId: null,
  });
  return fresh.id;
}

// =========================================================================
// 1. Multi-Tab Lifecycle, Follow AI Live Decoupling & Manual Click Auto-Pause
// =========================================================================

test('useStudioStore: Follow AI OFF keeps user tab isolated while AI writes to background tab; Follow AI ON syncs viewport; manual click auto-pauses Follow AI', async () => {
  const tabAId = resetStoreToFreshSingleTab();
  const store = useStudioStore.getState();

  const tabB = store.createDocumentTab({
    name: 'AI Background Scene',
    width: 2000,
    height: 1200,
    activateInUi: false,
  });

  // Follow AI is OFF: user stays on Tab A
  assert.equal(useStudioStore.getState().activeTabId, tabAId);
  assert.equal(useStudioStore.getState().followAiLive, false);

  // AI writes a layer specifically targeting Tab B via bridge command
  const resBg = await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      tabId: tabB.id,
      id: 'Hero_Vase',
      name: 'Hero Vase',
      innerSvg: '<rect x="500" y="300" width="240" height="400" rx="20" fill="#D97706" />',
    },
    'bridge'
  );
  assert.equal(resBg.ok, true);

  // User must NOT be hijacked away from Tab A
  assert.equal(useStudioStore.getState().activeTabId, tabAId);

  // Record AI tab activity event while Follow AI is OFF -> marks background badge without switching
  useStudioStore.getState().recordAiTabActivity({
    tabId: tabB.id,
    tabName: tabB.name,
    action: 'upsert_layer',
    timestamp: Date.now(),
  });
  assert.equal(useStudioStore.getState().activeTabId, tabAId);
  assert.equal(useStudioStore.getState().aiActiveTabId, tabB.id);
  assert.ok(useStudioStore.getState().backgroundActivityTabIds[tabB.id]);

  // Verify Tab B actually received Hero_Vase while Tab A stayed clean
  const tabBState = useStudioStore.getState().tabs.find((t) => t.id === tabB.id)!;
  const tabBLayers = extractLayers(tabBState.document.svgString, {}, {});
  assert.ok(tabBLayers.some((l) => l.id === 'Hero_Vase'));
  assert.ok(!useStudioStore.getState().layers.some((l) => l.id === 'Hero_Vase'));

  // Turning Follow AI ON jumps immediately to aiActiveTabId (Tab B) and clears its badge
  useStudioStore.getState().setFollowAiLive(true);
  assert.equal(useStudioStore.getState().followAiLive, true);
  assert.equal(useStudioStore.getState().activeTabId, tabB.id);
  assert.equal(useStudioStore.getState().backgroundActivityTabIds[tabB.id], undefined);

  // Manual tab click (`userInitiated: true`) back to Tab A MUST auto-pause Follow AI
  useStudioStore.getState().switchDocumentTab(tabAId, { userInitiated: true });
  assert.equal(useStudioStore.getState().activeTabId, tabAId);
  assert.equal(useStudioStore.getState().followAiLive, false);
  assert.equal(useStudioStore.getState().aiActiveTabId, tabB.id, 'aiActiveTabId must remain intact');

  // Re-enable Follow AI -> AI activity on Tab A or Tab B follows automatically
  useStudioStore.getState().setFollowAiLive(true);
  assert.equal(useStudioStore.getState().activeTabId, tabB.id);

  // Jump button works even when Follow AI is OFF
  useStudioStore.getState().switchDocumentTab(tabAId, { userInitiated: true });
  assert.equal(useStudioStore.getState().followAiLive, false);
  useStudioStore.getState().jumpToAiActiveTab();
  assert.equal(useStudioStore.getState().activeTabId, tabB.id);
});

// =========================================================================
// 2. Undo/Redo, runAtomicAction Coalescing & Closing Last Tab Recovery
// =========================================================================

test('useStudioStore: runAtomicAction groups multiple commands into a single Undo/Redo step and closing last tab spawns a blank canvas', async () => {
  const tabId = resetStoreToFreshSingleTab();

  // Execute 3 mutations inside one atomic action
  await useStudioStore.getState().runAtomicAction(async () => {
    await useStudioStore.getState().dispatchCommand(
      { type: 'upsert_layer', id: 'Part_1', innerSvg: '<rect x="100" y="100" width="80" height="80" fill="#EF4444" />' },
      'ui'
    );
    await useStudioStore.getState().dispatchCommand(
      { type: 'upsert_layer', id: 'Part_2', innerSvg: '<circle cx="300" cy="200" r="40" fill="#10B981" />' },
      'ui'
    );
    await useStudioStore.getState().dispatchCommand(
      { type: 'upsert_layer', id: 'Part_3', innerSvg: '<ellipse cx="500" cy="250" rx="60" ry="30" fill="#3B82F6" />' },
      'ui'
    );
  });

  assert.equal(useStudioStore.getState().historyPast.length, 1, '3 atomic ops must create exactly 1 undo step');
  assert.ok(useStudioStore.getState().layers.some((l) => l.id === 'Part_3'));

  // Single Undo reverts all 3 parts together
  useStudioStore.getState().undo();
  assert.ok(!useStudioStore.getState().layers.some((l) => l.id === 'Part_1'));
  assert.ok(!useStudioStore.getState().layers.some((l) => l.id === 'Part_3'));

  // Single Redo restores all 3 parts together
  useStudioStore.getState().redo();
  assert.ok(useStudioStore.getState().layers.some((l) => l.id === 'Part_1'));
  assert.ok(useStudioStore.getState().layers.some((l) => l.id === 'Part_2'));
  assert.ok(useStudioStore.getState().layers.some((l) => l.id === 'Part_3'));

  // Closing the only remaining tab spawns a fresh replacement tab instead of leaving 0 tabs
  useStudioStore.getState().closeDocumentTab(tabId);
  assert.equal(useStudioStore.getState().tabs.length, 1);
  assert.notEqual(useStudioStore.getState().activeTabId, tabId);
});

// =========================================================================
// 3. Cross-Tab Copy/Paste Preserving <defs>, Solo Isolation & Locking
// =========================================================================

test('useStudioStore: cross-tab copy/paste preserves referenced <defs> gradients and solo/lock toggles work', async () => {
  const tabAId = resetStoreToFreshSingleTab();

  await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      id: 'Hero_Orb',
      name: 'Hero Orb',
      defsSvg:
        '<radialGradient id="orb_grad" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#FDE047"/><stop offset="100%" stop-color="#D97706"/></radialGradient>',
      innerSvg: '<circle cx="800" cy="500" r="140" fill="url(#orb_grad)" />',
    },
    'ui'
  );

  // Select, lock, toggle solo, copy
  useStudioStore.getState().setSelectedLayerId('Hero_Orb');
  useStudioStore.getState().toggleLayerLock('Hero_Orb');
  assert.equal(useStudioStore.getState().document.lockedLayers?.['Hero_Orb'], true);
  useStudioStore.getState().toggleLayerLock('Hero_Orb');
  assert.equal(useStudioStore.getState().document.lockedLayers?.['Hero_Orb'], false);

  useStudioStore.getState().toggleSoloLayer('Hero_Orb');
  assert.deepEqual(useStudioStore.getState().isolatedLayerIds, ['Hero_Orb']);
  useStudioStore.getState().clearSoloLayers();
  assert.deepEqual(useStudioStore.getState().isolatedLayerIds, []);

  const copiedCount = useStudioStore.getState().copySelectedLayers();
  assert.equal(copiedCount, 1);

  // Create Tab B and paste across tabs
  const tabB = useStudioStore.getState().createDocumentTab({
    name: 'Paste Destination',
    activateInUi: true,
  });
  assert.equal(useStudioStore.getState().activeTabId, tabB.id);
  assert.notEqual(tabB.id, tabAId);

  const pastedIds = await useStudioStore.getState().pasteClipboardLayers();
  assert.equal(pastedIds.length, 1);
  const destSvg = useStudioStore.getState().document.svgString;
  assert.ok(destSvg.includes('orb_grad'), 'Cross-tab paste must bring referenced gradient <defs>');
  assert.ok(useStudioStore.getState().layers.some((l) => l.id === pastedIds[0]));
});

// =========================================================================
// 4. StudioBridgeAdapter WebSocket Lifecycle & Packet Routing
// =========================================================================

test('StudioBridgeAdapter: handles connect, ping/pong, bridge_status, kit_updated, inspection_shots_ready, ai:tab_activity, execute_command, and malformed packets safely', async () => {
  const sentMessages: string[] = [];
  let activeMockSocket: MockWebSocket | null = null;

  class MockWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readyState = MockWebSocket.CONNECTING;
    url: string;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(url: string) {
      this.url = url;
      activeMockSocket = this;
    }

    send(data: string) {
      sentMessages.push(data);
    }

    close() {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.();
    }

    triggerOpen() {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    }

    triggerMessage(payload: unknown) {
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
      this.onmessage?.({ data });
    }
  }

  const origWS = globalThis.WebSocket;
  (globalThis as unknown as Record<string, unknown>).WebSocket = MockWebSocket;

  try {
    const adapter = new StudioBridgeAdapter('ws://localhost:4199');
    const statuses: string[] = [];
    const healthUpdates: Array<{ wsConnected: boolean; tunnelActive: boolean }> = [];
    const aiEvents: Array<{ tabId: string; action: string }> = [];
    let kitEventFired = false;
    let inspectionDetail: { count?: number; folderPath?: string } | null = null;

    const onKit = () => {
      kitEventFired = true;
    };
    const onInspection = (e: Event) => {
      inspectionDetail = (e as CustomEvent).detail;
    };
    window.addEventListener('vm:kit-updated', onKit);
    window.addEventListener('vm:inspection-shots-ready', onInspection);

    const unsubStatus = adapter.subscribe((s) => statuses.push(s));
    const unsubHealth = adapter.subscribeHealth((h) =>
      healthUpdates.push({ wsConnected: h.wsConnected, tunnelActive: h.tunnelActive })
    );
    const unsubAi = adapter.subscribeAiTabActivity((ev) =>
      aiEvents.push({ tabId: ev.tabId, action: ev.action })
    );

    adapter.setCommandHandler(async (cmd) => ({
      ok: true,
      commandType: (cmd as { type: string }).type,
      durationMs: 1,
      data: { echoed: true },
    }));

    adapter.connect();
    const sock = activeMockSocket as MockWebSocket | null;
    assert.ok(sock);
    assert.equal(adapter.getStatus(), 'connecting');

    sock.triggerOpen();
    assert.equal(adapter.getStatus(), 'connected');
    assert.equal(adapter.isConnected(), true);
    assert.ok(sentMessages.some((m) => m.includes('"kind":"hello"')));

    // Ping -> Pong
    sock.triggerMessage({ kind: 'ping', requestId: 'p1' });
    assert.ok(sentMessages.some((m) => m.includes('"kind":"pong"') && m.includes('"requestId":"p1"')));

    // bridge_status
    sock.triggerMessage({
      kind: 'bridge_status',
      wsConnected: true,
      tunnelActive: true,
      tunnelUrl: 'https://demo.ngrok-free.app',
      lastMcpRequestAt: 1700000000000,
    });
    assert.equal(adapter.getHealth().tunnelActive, true);
    assert.equal(adapter.getHealth().tunnelUrl, 'https://demo.ngrok-free.app');

    // kit_updated & inspection_shots_ready
    sock.triggerMessage({ kind: 'kit_updated' });
    assert.equal(kitEventFired, true);

    sock.triggerMessage({
      kind: 'inspection_shots_ready',
      count: 3,
      folderPath: 'inspection-shots/',
      files: ['a.png', 'b.png', 'c.png'],
    });
    assert.equal((inspectionDetail as { count?: number } | null)?.count, 3);

    // ai:tab_activity
    sock.triggerMessage({
      kind: 'ai:tab_activity',
      tabId: 'tab_42',
      tabName: 'Espresso',
      action: 'upsert_layer',
    });
    assert.deepEqual(aiEvents, [{ tabId: 'tab_42', action: 'upsert_layer' }]);

    // execute_command round-trip
    sock.triggerMessage({
      kind: 'execute_command',
      requestId: 'cmd_9',
      payload: { type: 'inspect_scene' },
    });
    await new Promise((r) => setTimeout(r, 20));
    const cmdResp = sentMessages.find((m) => m.includes('"requestId":"cmd_9"'));
    assert.ok(cmdResp && cmdResp.includes('"kind":"command_result"') && cmdResp.includes('"echoed":true'));

    // Malformed JSON must not throw or crash adapter
    sock.triggerMessage('{broken json{{{');
    assert.equal(adapter.isConnected(), true);

    adapter.disconnect();
    assert.equal(adapter.getStatus(), 'disconnected');
    assert.equal(adapter.isConnected(), false);

    unsubStatus();
    unsubHealth();
    unsubAi();
    window.removeEventListener('vm:kit-updated', onKit);
    window.removeEventListener('vm:inspection-shots-ready', onInspection);
    assert.ok(statuses.includes('connected') && statuses.includes('disconnected'));
    assert.ok(healthUpdates.length > 0);
  } finally {
    (globalThis as unknown as Record<string, unknown>).WebSocket = origWS;
  }
});

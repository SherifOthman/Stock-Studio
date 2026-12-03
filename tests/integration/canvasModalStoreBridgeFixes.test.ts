import '../helpers/domEnv';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { StudioBridgeAdapter } from '../../src/adapters/bridgeAdapter';
import { useStudioStore } from '../../src/store/useStudioStore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function resetFreshTab(): string {
  const store = useStudioStore.getState();
  const fresh = store.createDocumentTab({
    name: 'Regression Workspace',
    width: 1200,
    height: 800,
    backgroundColor: '#0F172A',
    activateInUi: true,
  });
  for (const t of useStudioStore.getState().tabs) {
    if (t.id !== fresh.id) {
      useStudioStore.getState().closeDocumentTab(t.id);
    }
  }
  useStudioStore.setState({
    followAiLive: false,
    aiActiveTabId: null,
    aiLastActivity: null,
    backgroundActivityTabIds: {},
    hiddenRevealLayerIds: [],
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
// Bug #10: Non-destructive Live Reveal & Solo visibility via data attributes
// =========================================================================

test('Bug #10: CSS rules and CanvasStage use non-destructive data-vm-* attributes preserving author inline styles', () => {
  const cssSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.css'), 'utf8');
  assert.match(cssSrc, /\[data-vm-reveal-hidden=['"]true['"]\]/);
  assert.match(cssSrc, /\[data-vm-solo-hidden=['"]true['"]\]/);
  assert.match(cssSrc, /\[data-vm-solo-visible=['"]true['"]\]/);

  const canvasSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'features', 'canvas', 'CanvasStage.tsx'),
    'utf8'
  );
  // Ensure the Live Reveal & Solo effect in CanvasStage uses data-vm-* attributes instead of mutating inline style.opacity / style.display
  const soloStart = canvasSrc.indexOf('Clear prior studio solo attributes');
  const soloEnd = canvasSrc.indexOf('Compute crisp read-only highlight bounding box');
  assert.ok(soloStart > 0 && soloEnd > soloStart);
  const soloBlock = canvasSrc.slice(soloStart, soloEnd);
  assert.equal(soloBlock.includes("setAttribute('data-vm-reveal-hidden'"), true);
  assert.equal(soloBlock.includes("setAttribute('data-vm-solo-hidden'"), true);
  assert.equal(/\.style\.opacity\s*=/.test(soloBlock), false);
  assert.equal(/\.style\.display\s*=/.test(soloBlock), false);

  // Simulate toggling data attributes on an SVG element carrying author inline opacity & display
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const glow = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  glow.setAttribute('style', 'opacity: 0.4; mix-blend-mode: screen; display: none;');
  svg.appendChild(glow);

  glow.setAttribute('data-vm-reveal-hidden', 'true');
  glow.setAttribute('data-vm-solo-hidden', 'true');
  glow.removeAttribute('data-vm-reveal-hidden');
  glow.removeAttribute('data-vm-solo-hidden');

  assert.equal(glow.style.opacity, '0.4');
  assert.equal(glow.style.display, 'none');
});

// =========================================================================
// Bug #11: Global keyboard shortcut modal guards in App.tsx & CanvasStage.tsx
// =========================================================================

test('Bug #11: App.tsx and CanvasStage.tsx block canvas shortcuts while any modal is open and handle Escape first', () => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'App.tsx'), 'utf8');
  const canvasSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'features', 'canvas', 'CanvasStage.tsx'),
    'utf8'
  );

  // Escape handler must close modals (including playgroundOpen) BEFORE the isAnyModalOpen early return
  const escapeIdx = appSrc.indexOf("if (e.key === 'Escape')");
  const modalGuardIdx = appSrc.indexOf('if (isAnyModalOpen) return;');
  assert.ok(escapeIdx > 0 && modalGuardIdx > escapeIdx, 'Escape must run before isAnyModalOpen guard');
  assert.equal(appSrc.includes('else if (state.playgroundOpen) state.setPlaygroundOpen(false);'), true);
  assert.equal(appSrc.includes('state.playgroundOpen'), true);

  // CanvasStage Space-bar pan handler must bail out when any modal or dialog is open
  assert.equal(canvasSrc.includes('const modalOpen ='), true);
  assert.equal(canvasSrc.includes('[role="dialog"]'), true);
});

// =========================================================================
// Bug #14: Store seamAuditReport freshness, reveal reset, & AI tab cleanup
// =========================================================================

test('Bug #14: useStudioStore recomputes seamAuditReport on paste, resize, and backup import, and cleans up AI tab refs on gallery delete', async () => {
  const tabId = resetFreshTab();

  // Add a layer and mark seamAuditReport as null to prove paste/resize/import recompute it
  const upsertRes = await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      tabId,
      id: 'Desk_Shelf',
      name: 'Desk Shelf',
      innerSvg: '<rect x="100" y="200" width="400" height="40" fill="#94A3B8" />',
    },
    'ui'
  );
  assert.equal(upsertRes.ok, true);

  const staleSeamSentinel = {
    ...useStudioStore.getState().seamAuditReport,
    checkedAt: -1,
  };

  // 1. pasteClipboardLayers recomputes seamAuditReport
  useStudioStore.getState().setSelectedLayerId('Desk_Shelf');
  useStudioStore.getState().copySelectedLayers();
  useStudioStore.setState({ seamAuditReport: staleSeamSentinel });
  await useStudioStore.getState().pasteClipboardLayers();
  assert.notEqual(
    useStudioStore.getState().seamAuditReport,
    staleSeamSentinel,
    'pasteClipboardLayers must recompute seamAuditReport'
  );

  // 2. setMode resize recomputes seamAuditReport
  useStudioStore.setState({ seamAuditReport: staleSeamSentinel });
  useStudioStore.getState().setMode('motion');
  assert.notEqual(
    useStudioStore.getState().seamAuditReport,
    staleSeamSentinel,
    'setMode resize must recompute seamAuditReport'
  );

  // 3. importBackupJson recomputes seamAuditReport & clears hiddenRevealLayerIds
  const { defaultStorageAdapter } = await import('../../src/adapters/storageAdapter');
  await defaultStorageAdapter.saveProject(useStudioStore.getState().document);
  const backupJson = await useStudioStore.getState().exportBackupJson();
  useStudioStore.setState({
    seamAuditReport: staleSeamSentinel,
    hiddenRevealLayerIds: ['Desk_Shelf'],
  });
  const imported = await useStudioStore.getState().importBackupJson(backupJson);
  assert.ok(imported.projectsImported >= 1, 'Expected backup import to restore at least 1 project');
  assert.notEqual(
    useStudioStore.getState().seamAuditReport,
    staleSeamSentinel,
    'importBackupJson must recompute seamAuditReport'
  );
  assert.deepEqual(
    useStudioStore.getState().hiddenRevealLayerIds,
    [],
    'importBackupJson must clear hiddenRevealLayerIds'
  );

  // 4. deleteGalleryProject cleans up aiActiveTabId, aiLastActivity, and backgroundActivityTabIds
  const activeId = useStudioStore.getState().activeTabId;
  const secondTab = useStudioStore.getState().createDocumentTab({
    name: 'AI Target Project',
    width: 800,
    height: 800,
    activateInUi: false,
  });
  useStudioStore.setState({
    aiActiveTabId: secondTab.id,
    aiLastActivity: {
      tabId: secondTab.id,
      tabName: secondTab.name,
      action: 'upsert_layer',
      timestamp: Date.now(),
    },
    backgroundActivityTabIds: { [secondTab.id]: 3 },
  });

  await useStudioStore.getState().deleteGalleryProject(secondTab.id);
  const afterDelete = useStudioStore.getState();
  assert.notEqual(afterDelete.aiActiveTabId, secondTab.id);
  assert.equal(afterDelete.aiLastActivity, null);
  assert.equal(afterDelete.backgroundActivityTabIds[secondTab.id], undefined);
  assert.equal(afterDelete.activeTabId, activeId);
});

// =========================================================================
// Bug #16 (Browser): StudioBridgeAdapter try/catch, stale socket guard, endless localhost backoff
// =========================================================================

test('Bug #16 (browser): StudioBridgeAdapter returns structured error on handler throw, ignores stale sockets, and retries beyond 6 attempts with <=30s backoff', async () => {
  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    static instances: FakeWebSocket[] = [];
    readyState = 0;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(public url: string) {
      FakeWebSocket.instances.push(this);
    }
    send(payload: string) {
      this.sent.push(payload);
    }
    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  const origWebSocket = (globalThis as Record<string, unknown>).WebSocket;
  const origSetTimeout = globalThis.setTimeout;
  const scheduledCallbacks: Array<{ fn: () => void; delay: number }> = [];

  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
    fn: () => void,
    delay?: number
  ) => {
    scheduledCallbacks.push({ fn, delay: delay ?? 0 });
    return scheduledCallbacks.length as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  try {
    const statuses: string[] = [];
    const adapter = new StudioBridgeAdapter('ws://localhost:4101');
    adapter.subscribe((status) => statuses.push(status));
    adapter.setCommandHandler(async () => {
      throw new Error('Synthetic handler explosion');
    });

    // 1. Connect and simulate incoming execute_command that throws -> must still reply with { ok: false, error }
    adapter.startAutoConnect();
    const firstSock = FakeWebSocket.instances[0];
    firstSock.readyState = FakeWebSocket.OPEN;
    firstSock.onopen?.();
    assert.equal(statuses.at(-1), 'connected');

    firstSock.onmessage?.({
      data: JSON.stringify({
        kind: 'execute_command',
        requestId: 'req-throw-1',
        payload: { type: 'upsert_layer', id: 'Boom' },
      }),
    });
    await Promise.resolve();
    await Promise.resolve();

    const reply = firstSock.sent
      .map((s) => JSON.parse(s) as { kind: string; requestId?: string; result?: { ok: boolean; error?: string } })
      .find((m) => m.kind === 'command_result' && m.requestId === 'req-throw-1');
    assert.ok(reply, 'Expected command_result reply even when handler throws');
    assert.equal(reply.result?.ok, false);
    assert.match(reply.result?.error || '', /Synthetic handler explosion/);

    // 2. First socket transitions to CLOSED (without firing onclose yet) and a fresh reconnect creates secondSock.
    //    When stale firstSock fires onclose late, it MUST NOT clobber secondSock's connected state!
    firstSock.readyState = FakeWebSocket.CLOSED;
    adapter.connect('ws://localhost:4101');
    const secondSock = FakeWebSocket.instances[1];
    assert.ok(secondSock, 'Expected second socket to be created');
    secondSock.readyState = FakeWebSocket.OPEN;
    secondSock.onopen?.();
    assert.equal(statuses.at(-1), 'connected');

    firstSock.onclose?.(); // stale socket closes late
    assert.equal(statuses.at(-1), 'connected', 'Stale socket onclose must be ignored');

    // 3. Repeated closes on localhost must continue scheduling retries past 6 attempts, capped at 30_000ms
    scheduledCallbacks.length = 0;
    for (let i = 0; i < 9; i++) {
      const current = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      current.readyState = FakeWebSocket.CLOSED;
      current.onclose?.();
      const lastScheduled = scheduledCallbacks[scheduledCallbacks.length - 1];
      assert.ok(lastScheduled, `Expected retry #${i + 1} to be scheduled`);
      lastScheduled.fn();
    }
    assert.equal(scheduledCallbacks.length, 9);
    const delays = scheduledCallbacks.map((c) => c.delay);
    assert.ok(
      delays.every((d) => d > 0 && d <= 30_000),
      `Every reconnect delay must be capped at 30_000ms, got: ${JSON.stringify(delays)}`
    );
    assert.equal(delays.at(-1), 30_000, 'Later retries should plateau at 30_000ms cap');

    adapter.disconnect();
  } finally {
    (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
    globalThis.setTimeout = origSetTimeout;
  }
});

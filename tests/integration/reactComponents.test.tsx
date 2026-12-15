import '../helpers/domEnv';
import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { StudioTooltipProvider } from '../../src/components/ui/Primitives';
import { useStudioStore } from '../../src/store/useStudioStore';
import { useWorkspaceStore } from '../../src/video/useWorkspaceStore';
import { DocumentTabsBar } from '../../src/features/tabs/DocumentTabsBar';
import { StudioHeader } from '../../src/features/header/StudioHeader';
import { ShortcutsPopover } from '../../src/features/header/ShortcutsModal';
import { RightInspector } from '../../src/features/inspector/RightInspector';

// Tell React 19 we are inside an act() test environment
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function mount(element: React.ReactElement): { container: HTMLDivElement; root: Root; unmount: () => void } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(React.createElement(StudioTooltipProvider, null, element));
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

function resetUiStore(): { tabAId: string; tabBId: string } {
  const tabA = useStudioStore.getState().createDocumentTab({
    name: 'Alpha Scene',
    width: 2000,
    height: 1200,
    activateInUi: true,
  });
  for (const t of useStudioStore.getState().tabs) {
    if (t.id !== tabA.id) {
      useStudioStore.getState().closeDocumentTab(t.id);
    }
  }
  const tabB = useStudioStore.getState().createDocumentTab({
    name: 'Beta Pattern',
    width: 1000,
    height: 1000,
    activateInUi: false,
  });
  useWorkspaceStore.setState({ followAiGlobal: true });
  useStudioStore.setState({
    followAiLive: true,
    aiActiveTabId: tabA.id,
    shortcutsOpen: false,
    exportOpen: false,
    galleryOpen: false,
  });
  return { tabAId: tabA.id, tabBId: tabB.id };
}

// =========================================================================
// 1. DocumentTabsBar: Manual Tab Click Auto-Pauses Follow AI + Wheel Scroll + Inline Rename + Zero-Nag Close
// =========================================================================

test('DocumentTabsBar: manual tab click switches activeTabId AND auto-pauses Follow AI; wheel event scrolls horizontally; double-click renames; empty tab closes immediately', async () => {
  const { tabAId, tabBId } = resetUiStore();
  const { container, unmount } = mount(React.createElement(DocumentTabsBar));

  try {
    const tablist = container.querySelector('[role="tablist"]') as HTMLDivElement;
    assert.ok(tablist, 'Tablist must render');

    const tabEls = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLDivElement[];
    assert.equal(tabEls.length, 2);
    assert.equal(useStudioStore.getState().activeTabId, tabAId);
    assert.equal(useStudioStore.getState().followAiLive, true);

    // 1) Click second tab manually -> switches activeTabId to tabB AND pauses followAiLive
    act(() => {
      tabEls[1].click();
    });
    assert.equal(useStudioStore.getState().activeTabId, tabBId);
    assert.equal(useStudioStore.getState().followAiLive, false, 'Manual tab click must auto-pause Follow AI');
    assert.equal(useStudioStore.getState().aiActiveTabId, tabAId, 'aiActiveTabId must not be overwritten');

    // 2) Horizontal mouse-wheel scroll on overflowing tab bar
    Object.defineProperty(tablist, 'scrollWidth', { value: 900, configurable: true });
    Object.defineProperty(tablist, 'clientWidth', { value: 400, configurable: true });
    tablist.scrollLeft = 10;

    const wheelEv = new window.WheelEvent('wheel', {
      deltaY: 120,
      deltaX: 0,
      cancelable: true,
      bubbles: true,
    });
    act(() => {
      tablist.dispatchEvent(wheelEv);
    });
    assert.equal(tablist.scrollLeft, 130, 'Vertical wheel deltaY must scroll tab bar horizontally');
    assert.equal(wheelEv.defaultPrevented, true);

    // 3) Double-click inline rename on Beta Pattern -> Enter commits
    const updatedTabEls = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLDivElement[];
    act(() => {
      updatedTabEls[1].dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    });
    const renameInput = container.querySelector('input') as HTMLInputElement;
    assert.ok(renameInput, 'Double-clicking tab must open inline rename input');
    act(() => {
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      nativeSetter.call(renameInput, 'Renamed Tile');
      renameInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    act(() => {
      renameInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    assert.equal(useStudioStore.getState().document.name, 'Renamed Tile');

    // 4) Clicking "+" creates a new tab
    const addBtn = container.querySelector('button[aria-label="New blank document tab"]') as HTMLButtonElement;
    assert.ok(addBtn);
    act(() => {
      addBtn.click();
    });
    assert.equal(useStudioStore.getState().tabs.length, 3);

    // 5) Closing a blank/empty tab closes immediately with zero confirmation modal
    const closeBtn = container.querySelector('button[aria-label="Close Renamed Tile"]') as HTMLButtonElement;
    assert.ok(closeBtn);
    act(() => {
      closeBtn.click();
    });
    assert.equal(useStudioStore.getState().tabs.length, 2);
  } finally {
    unmount();
  }
});

// =========================================================================
// 2. StudioHeader: Compact Icon-Only Brand, No Undo/Redo Buttons, Follow AI Toggle, Artboard Clamping
// =========================================================================

test('StudioHeader: renders compact icon-only brand, omits Undo/Redo buttons, toggles Follow AI & Export modal, and clamps custom artboard size', async () => {
  resetUiStore();
  const { container, unmount } = mount(React.createElement(StudioHeader));

  try {
    // Icon-only brand: must NOT render the bulky "VectorMotion Studio" visible text heading
    const headerText = container.textContent || '';
    assert.ok(!headerText.includes('VectorMotion Studio'), 'Header must stay icon-only without bulky brand text');

    // Undo / Redo buttons must be removed from top header
    assert.equal(container.querySelector('button[aria-label="Undo"]'), null);
    assert.equal(container.querySelector('button[aria-label="Redo"]'), null);

    // Follow AI toggle button works
    const followBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('Follow AI')
    ) as HTMLButtonElement | undefined;
    assert.ok(followBtn, 'Follow AI toggle button must exist in header');
    const prevFollow = useStudioStore.getState().followAiLive;
    act(() => {
      followBtn.click();
    });
    assert.equal(useStudioStore.getState().followAiLive, !prevFollow);

    // Export button opens export modal
    const exportBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent || '').trim() === 'Export'
    ) as HTMLButtonElement | undefined;
    assert.ok(exportBtn, 'Export button must exist in header');
    act(() => {
      exportBtn.click();
    });
    assert.equal(useStudioStore.getState().exportOpen, true);

    // Unified header chrome: Projects + Import SVG present, Artboard W/H moved out of header
    assert.ok(headerText.includes('Projects'), 'SVG Studio header must label project browser as Projects');
    assert.ok(headerText.includes('Import SVG'), 'SVG Studio header must expose crisp Import SVG button');
    assert.equal(container.querySelector('input[aria-label="Artboard Width"]'), null);
  } finally {
    unmount();
  }

  // Relocated Artboard Width / Height inputs in RightInspector (Props tab) clamp extreme values safely (40 -> 100)
  useStudioStore.setState({ rightDockTab: 'properties' });
  const inspector = mount(React.createElement(RightInspector));
  try {
    const widthInput = inspector.container.querySelector('input[aria-label="Artboard Width"]') as HTMLInputElement;
    const heightInput = inspector.container.querySelector('input[aria-label="Artboard Height"]') as HTMLInputElement;
    assert.ok(widthInput && heightInput, 'Artboard width/height inputs must exist in RightInspector Props tab');
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      widthInput.focus();
      nativeSetter.call(widthInput, '40');
      widthInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      widthInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      widthInput.blur();
    });
    assert.equal(useStudioStore.getState().document.artboard.width, 100);
  } finally {
    inspector.unmount();
  }
});

// =========================================================================
// 3. ShortcutsPopover: Opens, Renders Shortcut Groups & Closes on Outside Click
// =========================================================================

test('ShortcutsPopover: renders dialog when open and closes on outside mousedown', () => {
  resetUiStore();
  const anchor = document.createElement('div');
  document.body.appendChild(anchor);
  const anchorRef = { current: anchor };

  useStudioStore.setState({ shortcutsOpen: false });
  const { container, unmount } = mount(React.createElement(ShortcutsPopover, { anchorRef }));

  try {
    assert.equal(container.querySelector('[role="dialog"]'), null, 'Must be hidden when shortcutsOpen=false');

    act(() => {
      useStudioStore.setState({ shortcutsOpen: true });
    });
    const dialog = container.querySelector('[role="dialog"]');
    assert.ok(dialog, 'Must render dialog when shortcutsOpen=true');
    assert.ok((dialog.textContent || '').includes('Canvas & Navigation'));

    // Outside click closes popover
    act(() => {
      window.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    });
    assert.equal(useStudioStore.getState().shortcutsOpen, false);
  } finally {
    unmount();
    anchor.remove();
  }
});

// =========================================================================
// 4. Task 1: exportedSinceLastEdit Lifecycle, Smart Tab Close, Export Modal Auto-Close & Audit Info Badge
// =========================================================================

test('Task 1: exportedSinceLastEdit tracks exports, resets on edit or tab rename, and skips Close Tab confirmation only when exported', async () => {
  const { tabAId } = resetUiStore();
  // Add a drawn layer to Tab A via real command bus so it is non-empty
  const initialRes = await useStudioStore.getState().dispatchCommand({
    type: 'set_document_svg',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 1200" width="2000" height="1200">
      <g id="BG_Backdrop"><rect x="0" y="0" width="2000" height="1200" fill="#102030" /></g>
      <g id="Hero_Card"><rect x="200" y="200" width="400" height="300" fill="#FF6600" opacity="0.6" /></g>
    </svg>`,
  });
  assert.equal(initialRes.ok, true);

  // Default state after edit: exportedSinceLastEdit === false
  let tabA = useStudioStore.getState().tabs.find((t) => t.id === tabAId)!;
  assert.equal(tabA.exportedSinceLastEdit, false);

  // Mark exported -> true
  useStudioStore.getState().markTabExported(tabAId);
  tabA = useStudioStore.getState().tabs.find((t) => t.id === tabAId)!;
  assert.equal(tabA.exportedSinceLastEdit, true);

  // Switching tabs without editing preserves exportedSinceLastEdit === true
  const tabBId = useStudioStore.getState().tabs.find((t) => t.id !== tabAId)!.id;
  useStudioStore.getState().switchDocumentTab(tabBId);
  useStudioStore.getState().switchDocumentTab(tabAId);
  tabA = useStudioStore.getState().tabs.find((t) => t.id === tabAId)!;
  assert.equal(tabA.exportedSinceLastEdit, true);

  // Renaming the tab resets exportedSinceLastEdit to false
  useStudioStore.getState().renameDocumentTab(tabAId, 'Alpha Scene v2');
  tabA = useStudioStore.getState().tabs.find((t) => t.id === tabAId)!;
  assert.equal(tabA.exportedSinceLastEdit, false, 'Renaming a tab must reset exportedSinceLastEdit to false');

  // Re-mark exported, then perform an edit -> must reset exportedSinceLastEdit back to false
  useStudioStore.getState().markTabExported(tabAId);
  assert.equal(useStudioStore.getState().tabs.find((t) => t.id === tabAId)!.exportedSinceLastEdit, true);
  const editRes = await useStudioStore.getState().dispatchCommand({
    type: 'set_document_svg',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 1200" width="2000" height="1200">
      <g id="BG_Backdrop"><rect x="0" y="0" width="2000" height="1200" fill="#102030" /></g>
      <g id="Hero_Card"><rect x="200" y="200" width="400" height="300" fill="#FF6600" /></g>
      <g id="Hero_Card_2"><rect x="700" y="200" width="200" height="200" fill="#00AAFF" /></g>
    </svg>`,
  });
  assert.equal(editRes.ok, true);
  assert.equal(
    useStudioStore.getState().tabs.find((t) => t.id === tabAId)!.exportedSinceLastEdit,
    false,
    'Any document edit must reset exportedSinceLastEdit to false'
  );

  const { container, unmount } = mount(React.createElement(DocumentTabsBar));
  try {
    // 1) Closing unexported non-empty tab opens "Close Tab?" confirmation warning
    const closeBtn = container.querySelector('button[aria-label="Close Alpha Scene v2"]') as HTMLButtonElement;
    assert.ok(closeBtn, 'Close button for Alpha Scene v2 must exist');
    act(() => {
      closeBtn.click();
    });
    assert.equal(useStudioStore.getState().tabs.length, 2, 'Unexported tab must NOT close immediately');
    const bodyText = document.body.textContent || '';
    assert.match(bodyText, /not been exported yet/i, 'Confirmation dialog must warn tab has not been exported yet');

    // Dismiss dialog via Keep Open
    const cancelBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      /^(Keep Open|Cancel)$/i.test((b.textContent || '').trim())
    ) as HTMLButtonElement | undefined;
    assert.ok(cancelBtn, 'Keep Open button must appear in Close Tab dialog');
    act(() => {
      cancelBtn.click();
    });

    // 2) After marking tab exported, clicking Close closes immediately with NO confirmation dialog
    act(() => {
      useStudioStore.getState().markTabExported(tabAId);
    });
    act(() => {
      closeBtn.click();
    });
    assert.equal(
      useStudioStore.getState().tabs.some((t) => t.id === tabAId),
      false,
      'Exported tab must close immediately without confirmation'
    );
  } finally {
    unmount();
  }
});

test('Task 1: ExportDialog surfaces FAIL on live opacity, PASS info notes on pure clipPath, and auto-closes modal with toast on Clean SVG save', async () => {
  const { ExportDialog } = await import('../../src/features/export/ExportDialog');
  const { tabAId } = resetUiStore();

  // 1) Opacity < 1 must now surface Stock Audit: FAIL under the 100% Opaque EPS-10 Standard
  const unsafeRes = await useStudioStore.getState().dispatchCommand({
    type: 'set_document_svg',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
      <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#102030" /></g>
      <g id="Glass_Overlay"><rect x="100" y="100" width="400" height="400" fill="#FFFFFF" opacity="0.5" /></g>
    </svg>`,
  });
  assert.equal(unsafeRes.ok, true);
  useStudioStore.setState({ exportOpen: true, toastNotice: null });

  const firstMount = mount(React.createElement(ExportDialog));
  try {
    assert.match(
      document.body.textContent || '',
      /Stock Audit:\s*FAIL/i,
      'Export modal badge must flag FAIL when semi-transparent opacity < 1 is present'
    );
  } finally {
    firstMount.unmount();
  }

  // 2) Strict EPS-10 Zero-<clipPath>: <clipPath> must also surface Stock Audit: FAIL
  const clippedRes = await useStudioStore.getState().dispatchCommand({
    type: 'set_document_svg',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
      <defs><clipPath id="card_clip"><rect x="100" y="100" width="400" height="400" /></clipPath></defs>
      <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#102030" /></g>
      <g id="Opaque_Card"><rect x="100" y="100" width="400" height="400" fill="#3B82F6" clip-path="url(#card_clip)" /></g>
    </svg>`,
  });
  assert.equal(clippedRes.ok, true);
  useStudioStore.setState({ exportOpen: true, toastNotice: null });
  const clipMount = mount(React.createElement(ExportDialog));
  try {
    assert.match(
      document.body.textContent || '',
      /Stock Audit:\s*FAIL/i,
      'Export modal badge must flag FAIL when <clipPath> is present'
    );
  } finally {
    clipMount.unmount();
  }

  // 3) Clean 100% opaque zero-clipPath artwork surfaces Stock Audit: PASS and saves cleanly
  const setupRes = await useStudioStore.getState().dispatchCommand({
    type: 'set_document_svg',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
      <g id="BG_Backdrop"><rect x="0" y="0" width="1000" height="1000" fill="#102030" /></g>
      <g id="Opaque_Card"><rect x="100" y="100" width="400" height="400" fill="#3B82F6" /></g>
    </svg>`,
  });
  assert.equal(setupRes.ok, true);
  useStudioStore.setState({ exportOpen: true, toastNotice: null });

  // Stub URL.createObjectURL / revokeObjectURL for jsdom anchor download fallback
  const origCreateObjUrl = URL.createObjectURL;
  const origRevokeObjUrl = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:mock-clean-svg';
  URL.revokeObjectURL = () => {};

  const { unmount } = mount(React.createElement(ExportDialog));
  try {
    const dialogText = document.body.textContent || '';
    assert.match(
      dialogText,
      /Stock Audit:\s*PASS/i,
      'Export modal badge must surface PASS on clean 100% opaque zero-clipPath artwork'
    );

    const downloadBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('Download Clean SVG')
    ) as HTMLButtonElement | undefined;
    assert.ok(downloadBtn, 'Download Clean SVG button must be rendered');

    await act(async () => {
      downloadBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.equal(useStudioStore.getState().exportOpen, false, 'Export modal must auto-close after successful save');
    const tabA = useStudioStore.getState().tabs.find((t) => t.id === tabAId)!;
    assert.equal(tabA.exportedSinceLastEdit, true, 'Successful export must set exportedSinceLastEdit = true');
    assert.match(useStudioStore.getState().toastNotice || '', /^Saved\s+/i, 'Non-blocking toast must confirm saved file');
  } finally {
    URL.createObjectURL = origCreateObjUrl;
    URL.revokeObjectURL = origRevokeObjUrl;
    unmount();
  }
});

test('DocumentTabsBar & CommandBus: drag/keyboard tab reordering and reorder_tabs moveToFront/moveToBack preserve activeTabId and exported flag', async () => {
  const { tabAId, tabBId } = resetUiStore();
  const tabC = useStudioStore.getState().createDocumentTab({
    name: 'Gamma Finished',
    width: 1200,
    height: 1200,
    activateInUi: false,
  });
  const tabD = useStudioStore.getState().createDocumentTab({
    name: 'Delta Finished',
    width: 1200,
    height: 1200,
    activateInUi: false,
  });
  useStudioStore.getState().markTabExported(tabC.id);

  // 1) CommandBus reorder_tabs with moveToFront brings finished tabs to the start without switching activeTabId
  const cmdRes = await useStudioStore.getState().dispatchCommand({
    type: 'reorder_tabs',
    moveToFront: [tabD.id, tabC.id],
  });
  assert.equal(cmdRes.ok, true);
  assert.deepEqual(
    useStudioStore.getState().tabs.map((t) => t.id),
    [tabD.id, tabC.id, tabAId, tabBId]
  );
  assert.equal(useStudioStore.getState().activeTabId, tabAId, 'reorder_tabs must not switch activeTabId');
  assert.equal(
    useStudioStore.getState().tabs.find((t) => t.id === tabC.id)?.exportedSinceLastEdit,
    true,
    'Reordering tabs must preserve exportedSinceLastEdit flag'
  );

  // 2) UI DocumentTabsBar: draggable attribute present & Alt+ArrowLeft moves active tab one slot left
  const { container, unmount } = mount(React.createElement(DocumentTabsBar));
  try {
    const tabEls = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLDivElement[];
    assert.equal(tabEls.length, 4);
    assert.equal(tabEls[0].draggable, true, 'Tabs must be draggable when multiple tabs are open');

    // tabA is currently at index 2 -> Alt+ArrowLeft moves it to index 1
    act(() => {
      tabEls[2].dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true })
      );
    });
    assert.deepEqual(
      useStudioStore.getState().tabs.map((t) => t.id),
      [tabD.id, tabAId, tabC.id, tabBId]
    );
  } finally {
    unmount();
  }
});

test('DocumentTabsBar & CommandBus: tab status accents (ready/in_progress/needs_attention), auto-clear on export, and right-click context menu', async () => {
  const { tabAId, tabBId } = resetUiStore();
  const tabC = useStudioStore.getState().createDocumentTab({
    name: 'Finished Artwork',
    width: 1200,
    height: 1200,
    activateInUi: false,
  });

  // 1) reorder_tabs with moveToFront + status="ready" moves tabC to front and marks it ready in one call
  const reorderRes = await useStudioStore.getState().dispatchCommand({
    type: 'reorder_tabs',
    moveToFront: [tabC.id],
    status: 'ready',
  });
  assert.equal(reorderRes.ok, true);
  assert.equal(useStudioStore.getState().tabs[0].id, tabC.id);
  assert.equal(useStudioStore.getState().tabs[0].status, 'ready');

  // 2) set_tab_status marks tabB as in_progress
  const statusRes = await useStudioStore.getState().dispatchCommand({
    type: 'set_tab_status',
    tabId: tabBId,
    status: 'in_progress',
  });
  assert.equal(statusRes.ok, true);
  assert.equal(useStudioStore.getState().tabs.find((t) => t.id === tabBId)?.status, 'in_progress');

  // 3) UI renders data-tab-status attributes and right-click context menu allows changing status
  const { container, unmount } = mount(React.createElement(DocumentTabsBar));
  try {
    const tabEls = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLDivElement[];
    assert.equal(tabEls[0].getAttribute('data-tab-status'), 'ready');
    assert.equal(tabEls[2].getAttribute('data-tab-status'), 'in_progress');

    // Right-click tabA (index 1) -> mark Needs Attention
    act(() => {
      tabEls[1].dispatchEvent(
        new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 20 })
      );
    });
    const menuItems = Array.from(container.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
    const needsAttentionBtn = menuItems.find((b) => b.textContent?.includes('Needs Attention'));
    assert.ok(needsAttentionBtn, 'Right-click tab menu must include Needs Attention option');
    act(() => {
      needsAttentionBtn.click();
    });
    assert.equal(
      useStudioStore.getState().tabs.find((t) => t.id === tabAId)?.status,
      'needs_attention'
    );
  } finally {
    unmount();
  }

  // 4) Exporting tabC automatically clears its ready status back to 'none'
  useStudioStore.getState().markTabExported(tabC.id);
  const exportedC = useStudioStore.getState().tabs.find((t) => t.id === tabC.id)!;
  assert.equal(exportedC.exportedSinceLastEdit, true);
  assert.equal(exportedC.status, 'none', 'Exporting a tab must auto-clear its ready highlight');
});

test('Live Reveal FIFO queue: multi-chunk batch_upsert_layers & rapid bridge upsert_layer stay strictly ordered without blocking MCP', async () => {
  resetUiStore();
  useStudioStore.getState().setLiveRevealEnabled(true);
  useStudioStore.getState().setLiveRevealDelayMs(350);
  useStudioStore.getState().flushLiveReveal();

  const startMs = Date.now();

  // Chunk 1 (3 layers): L1 reveals immediately, L2 & L3 queue in order
  await useStudioStore.getState().dispatchCommand(
    {
      type: 'batch_upsert_layers',
      layers: [
        { id: 'Reveal_L1', innerSvg: '<rect x="0" y="0" width="50" height="50" fill="#111111" />' },
        { id: 'Reveal_L2', innerSvg: '<rect x="60" y="0" width="50" height="50" fill="#222222" />' },
        { id: 'Reveal_L3', innerSvg: '<rect x="120" y="0" width="50" height="50" fill="#333333" />' },
      ],
    },
    'bridge'
  );
  assert.deepEqual(useStudioStore.getState().hiddenRevealLayerIds, ['Reveal_L2', 'Reveal_L3']);

  // Chunk 2 (3 layers) arrives immediately while queue is active: Reveal_L4 MUST be queued (never popped ahead of L2/L3!)
  await useStudioStore.getState().dispatchCommand(
    {
      type: 'batch_upsert_layers',
      layers: [
        { id: 'Reveal_L4', innerSvg: '<rect x="180" y="0" width="50" height="50" fill="#444444" />' },
        { id: 'Reveal_L5', innerSvg: '<rect x="240" y="0" width="50" height="50" fill="#555555" />' },
        { id: 'Reveal_L6', innerSvg: '<rect x="300" y="0" width="50" height="50" fill="#666666" />' },
      ],
    },
    'bridge'
  );

  // Tail single upsert_layer via bridge ALSO queues cleanly at the back of FIFO
  await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      id: 'Reveal_L7',
      innerSvg: '<rect x="360" y="0" width="50" height="50" fill="#777777" />',
    },
    'bridge'
  );

  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 300, `Live Reveal must NEVER delay MCP commands (took ${elapsedMs}ms)`);
  assert.deepEqual(
    useStudioStore.getState().hiddenRevealLayerIds,
    ['Reveal_L2', 'Reveal_L3', 'Reveal_L4', 'Reveal_L5', 'Reveal_L6', 'Reveal_L7'],
    'All subsequent chunks and single upserts must remain strictly in FIFO reveal order'
  );

  // Clean up timer
  useStudioStore.getState().flushLiveReveal();
  assert.deepEqual(useStudioStore.getState().hiddenRevealLayerIds, []);
});




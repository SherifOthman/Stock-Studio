import '../helpers/domEnv';
import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { StudioTooltipProvider } from '../../src/components/ui/Primitives';
import { useStudioStore } from '../../src/store/useStudioStore';
import { DocumentTabsBar } from '../../src/features/tabs/DocumentTabsBar';
import { StudioHeader } from '../../src/features/header/StudioHeader';
import { ShortcutsPopover } from '../../src/features/header/ShortcutsModal';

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

    // Width / Height inputs clamp extreme values safely (e.g., 40 -> 100)
    const widthInput = container.querySelector('input[aria-label="Artboard Width"]') as HTMLInputElement;
    const heightInput = container.querySelector('input[aria-label="Artboard Height"]') as HTMLInputElement;
    assert.ok(widthInput && heightInput, 'Artboard width/height inputs must exist');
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
    unmount();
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

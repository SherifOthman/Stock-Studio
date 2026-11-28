import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpToLine,
  ChevronRight,
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  Group,
  Layers,
  Lock,
  Trash2,
  Ungroup,
  Unlock,
} from 'lucide-react';
import { STUDIO_SHORTCUTS } from '../../core/utils/shortcuts';
import { getLayerVisualCenter, useStudioStore } from '../../store/useStudioStore';

export const LayerContextMenu: React.FC = () => {
  const contextMenu = useStudioStore((s) => s.contextMenu);
  const closeContextMenu = useStudioStore((s) => s.closeContextMenu);
  const layers = useStudioStore((s) => s.layers);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const runAtomicAction = useStudioStore((s) => s.runAtomicAction);
  const toggleLayerLock = useStudioStore((s) => s.toggleLayerLock);
  const copySelectedLayers = useStudioStore((s) => s.copySelectedLayers);
  const pasteClipboardLayers = useStudioStore((s) => s.pasteClipboardLayers);
  const hasClipboard = useStudioStore((s) => s.clipboardLayers.length > 0);

  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [arrangeOpen, setArrangeOpen] = useState(false);
  const [submenuLeft, setSubmenuLeft] = useState(false);

  useLayoutEffect(() => {
    if (!contextMenu) return;
    const menuW = 224;
    const menuH = 372;
    const left = Math.max(8, Math.min(contextMenu.x, window.innerWidth - menuW - 8));
    const top = Math.max(8, Math.min(contextMenu.y, window.innerHeight - menuH - 8));
    setPos({ left, top });
    setSubmenuLeft(left + menuW + 230 > window.innerWidth);
    setArrangeOpen(false);
  }, [contextMenu]);

  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      closeContextMenu();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeContextMenu();
      }
    };
    const onScroll = () => closeContextMenu();
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [contextMenu, closeContextMenu]);

  if (!contextMenu) return null;

  const targetIds = selectedLayerIds.includes(contextMenu.layerId)
    ? selectedLayerIds
    : [contextMenu.layerId];

  const targetLayers = targetIds
    .map((id) => layers.find((l) => l.id === id))
    .filter((l): l is NonNullable<typeof l> => Boolean(l));

  const primaryLayer =
    layers.find((l) => l.id === contextMenu.layerId) ?? targetLayers[targetLayers.length - 1];
  if (!primaryLayer) return null;

  const unlockedTargets = targetLayers.filter((l) => !l.locked);
  const hasUnlocked = unlockedTargets.length > 0;
  const canUngroup =
    targetLayers.length === 1 && primaryLayer.isGroup && primaryLayer.childIds.length > 0;
  const allLocked = targetLayers.every((l) => l.locked);
  const allHidden = targetLayers.every((l) => !l.visible);

  const handleFlip = async (axis: 'horizontal' | 'vertical') => {
    closeContextMenu();
    await runAtomicAction(async () => {
      for (const l of unlockedTargets) {
        const visualCenter = getLayerVisualCenter(l.id, l.transform);
        await dispatchCommand(
          {
            type: 'flip_layer',
            layerId: l.id,
            axis,
            visualCenter,
          },
          'ui'
        );
      }
    });
  };

  const handleArrange = async (action: 'front' | 'forward' | 'backward' | 'back') => {
    closeContextMenu();
    await runAtomicAction(async () => {
      for (const l of unlockedTargets) {
        await dispatchCommand({ type: 'arrange_layer', layerId: l.id, action }, 'ui');
      }
    });
  };

  const handleCopy = () => {
    closeContextMenu();
    copySelectedLayers();
  };

  const handlePaste = async () => {
    closeContextMenu();
    await pasteClipboardLayers();
  };

  const handleGroupOrUngroup = async () => {
    closeContextMenu();
    if (canUngroup) {
      await dispatchCommand({ type: 'ungroup_layer', groupId: primaryLayer.id }, 'ui');
    } else {
      await dispatchCommand({ type: 'group_layers', layerIds: targetIds }, 'ui');
    }
  };

  const handleDuplicate = async () => {
    closeContextMenu();
    await runAtomicAction(async () => {
      const newIds: string[] = [];
      for (const id of targetIds) {
        const res = await dispatchCommand({ type: 'duplicate_layer', layerId: id }, 'ui');
        if (
          res.ok &&
          res.data &&
          typeof res.data === 'object' &&
          'duplicatedLayerId' in res.data
        ) {
          newIds.push(String((res.data as { duplicatedLayerId: string }).duplicatedLayerId));
        }
      }
      if (newIds.length > 0) {
        useStudioStore.getState().setSelectedLayerIds(newIds);
      }
    });
  };

  const handleToggleLock = () => {
    closeContextMenu();
    void runAtomicAction(() => {
      for (const l of targetLayers) {
        if (allLocked ? l.locked : !l.locked) {
          toggleLayerLock(l.id);
        }
      }
    });
  };

  const handleToggleVisibility = async () => {
    closeContextMenu();
    await runAtomicAction(async () => {
      for (const l of targetLayers) {
        await dispatchCommand(
          { type: 'toggle_layer_visibility', layerId: l.id, visible: allHidden },
          'ui'
        );
      }
    });
  };

  const handleDelete = async () => {
    closeContextMenu();
    await runAtomicAction(async () => {
      for (const l of unlockedTargets) {
        await dispatchCommand({ type: 'delete_layer', layerId: l.id }, 'ui');
      }
    });
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-[115] w-56 rounded-lg bg-[#131722] border border-[#2B3550] shadow-[0_18px_48px_rgba(0,0,0,0.75)] py-1 text-xs text-[#D5DDF0] select-none"
    >
      {/* Target Header */}
      <div className="px-2.5 py-1.5 border-b border-[#202739] flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-[#8B97B4] truncate">
          {targetLayers.length > 1 ? `${targetLayers.length} layers` : primaryLayer.name}
        </span>
      </div>

      {/* Flip */}
      <div className="py-1">
        <MenuRow
          icon={<FlipHorizontal2 className="w-3.5 h-3.5" />}
          label="Flip Horizontal"
          disabled={!hasUnlocked}
          onClick={() => void handleFlip('horizontal')}
        />
        <MenuRow
          icon={<FlipVertical2 className="w-3.5 h-3.5" />}
          label="Flip Vertical"
          disabled={!hasUnlocked}
          onClick={() => void handleFlip('vertical')}
        />
      </div>

      <div className="h-px bg-[#202739] my-0.5" />

      {/* Arrange Submenu with OS-Aware Shortcut Hints */}
      <div
        className="relative py-1"
        onMouseEnter={() => hasUnlocked && setArrangeOpen(true)}
        onMouseLeave={() => setArrangeOpen(false)}
      >
        <button
          type="button"
          disabled={!hasUnlocked}
          onClick={() => setArrangeOpen((v) => !v)}
          className="w-full px-2.5 h-7 flex items-center justify-between gap-2 hover:bg-[#1D2842] hover:text-white disabled:opacity-40 disabled:pointer-events-none cursor-pointer transition-colors"
        >
          <span className="flex items-center gap-2">
            <Layers className="w-3.5 h-3.5 text-[#8B97B4]" />
            <span>Arrange</span>
          </span>
          <ChevronRight className="w-3.5 h-3.5 text-[#7D89A6]" />
        </button>

        {arrangeOpen && hasUnlocked && (
          <div
            className={`absolute top-0 ${
              submenuLeft ? 'right-full mr-1' : 'left-full ml-1'
            } w-56 rounded-lg bg-[#131722] border border-[#2B3550] shadow-[0_14px_36px_rgba(0,0,0,0.75)] py-1`}
          >
            <MenuRow
              icon={<ArrowUpToLine className="w-3.5 h-3.5" />}
              label="Bring to Front"
              shortcut={STUDIO_SHORTCUTS.bringToFront()}
              onClick={() => void handleArrange('front')}
            />
            <MenuRow
              icon={<ArrowUp className="w-3.5 h-3.5" />}
              label="Bring Forward"
              shortcut={STUDIO_SHORTCUTS.bringForward()}
              onClick={() => void handleArrange('forward')}
            />
            <MenuRow
              icon={<ArrowDown className="w-3.5 h-3.5" />}
              label="Send Backward"
              shortcut={STUDIO_SHORTCUTS.sendBackward()}
              onClick={() => void handleArrange('backward')}
            />
            <MenuRow
              icon={<ArrowDownToLine className="w-3.5 h-3.5" />}
              label="Send to Back"
              shortcut={STUDIO_SHORTCUTS.sendToBack()}
              onClick={() => void handleArrange('back')}
            />
          </div>
        )}
      </div>

      <div className="h-px bg-[#202739] my-0.5" />

      {/* Copy / Paste / Group / Duplicate */}
      <div className="py-1">
        <MenuRow
          icon={<ClipboardCopy className="w-3.5 h-3.5" />}
          label="Copy"
          shortcut={STUDIO_SHORTCUTS.copy()}
          onClick={handleCopy}
        />
        <MenuRow
          icon={<ClipboardPaste className="w-3.5 h-3.5" />}
          label="Paste"
          shortcut={STUDIO_SHORTCUTS.paste()}
          disabled={!hasClipboard}
          onClick={() => void handlePaste()}
        />
        <MenuRow
          icon={canUngroup ? <Ungroup className="w-3.5 h-3.5" /> : <Group className="w-3.5 h-3.5" />}
          label={canUngroup ? 'Ungroup' : 'Group'}
          shortcut={canUngroup ? STUDIO_SHORTCUTS.ungroup() : STUDIO_SHORTCUTS.group()}
          onClick={() => void handleGroupOrUngroup()}
        />
        <MenuRow
          icon={<Copy className="w-3.5 h-3.5" />}
          label="Duplicate"
          shortcut={STUDIO_SHORTCUTS.duplicate()}
          onClick={() => void handleDuplicate()}
        />
      </div>

      <div className="h-px bg-[#202739] my-0.5" />

      {/* Lock / Hide */}
      <div className="py-1">
        <MenuRow
          icon={allLocked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
          label={allLocked ? 'Unlock' : 'Lock'}
          onClick={handleToggleLock}
        />
        <MenuRow
          icon={allHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          label={allHidden ? 'Show' : 'Hide'}
          onClick={() => void handleToggleVisibility()}
        />
      </div>

      <div className="h-px bg-[#202739] my-0.5" />

      {/* Delete */}
      <div className="py-1">
        <MenuRow
          icon={<Trash2 className="w-3.5 h-3.5" />}
          label="Delete"
          shortcut={STUDIO_SHORTCUTS.delete()}
          danger
          disabled={!hasUnlocked}
          onClick={() => void handleDelete()}
        />
      </div>
    </div>,
    window.document.body
  );
};

const MenuRow: React.FC<{
  icon: React.ReactNode;
  label: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}> = ({ icon, label, shortcut, danger, disabled, onClick }) => (
  <button
    type="button"
    role="menuitem"
    disabled={disabled}
    onClick={onClick}
    className={`w-full px-2.5 h-7 flex items-center justify-between gap-2 disabled:opacity-40 disabled:pointer-events-none cursor-pointer transition-colors ${
      danger
        ? 'text-[#FCA5A5] hover:bg-[#2E1620] hover:text-white'
        : 'text-[#D5DDF0] hover:bg-[#1D2842] hover:text-white'
    }`}
  >
    <span className="flex items-center gap-2 truncate">
      <span className={danger ? 'text-[#F87171]' : 'text-[#8B97B4]'}>{icon}</span>
      <span className="truncate">{label}</span>
    </span>
    {shortcut && (
      <span className="font-mono text-[10px] text-[#7D89A6] shrink-0">{shortcut}</span>
    )}
  </button>
);

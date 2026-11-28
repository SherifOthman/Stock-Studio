/**
 * OS-aware keyboard shortcut formatting utility.
 * Renders Mac symbols (⌘, ⇧, ⌥, ⌫) on macOS and standard labels (Ctrl, Shift, Alt, Del) on Windows/Linux.
 */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export interface ShortcutSpec {
  mod?: boolean;
  shift?: boolean;
  alt?: boolean;
  key: string;
}

export function formatShortcut(spec: ShortcutSpec): string {
  const mac = isMacPlatform();
  if (mac) {
    const parts: string[] = [];
    if (spec.alt) parts.push('⌥');
    if (spec.shift) parts.push('⇧');
    if (spec.mod) parts.push('⌘');
    const keyLabel = spec.key === 'Del' ? '⌫' : spec.key;
    parts.push(keyLabel);
    return parts.join('');
  }

  const parts: string[] = [];
  if (spec.mod) parts.push('Ctrl');
  if (spec.alt) parts.push('Alt');
  if (spec.shift) parts.push('Shift');
  parts.push(spec.key);
  return parts.join('+');
}

export const STUDIO_SHORTCUTS = {
  undo: () => formatShortcut({ mod: true, key: 'Z' }),
  redo: () => formatShortcut({ mod: true, shift: true, key: 'Z' }),
  copy: () => formatShortcut({ mod: true, key: 'C' }),
  paste: () => formatShortcut({ mod: true, key: 'V' }),
  duplicate: () => formatShortcut({ mod: true, key: 'D' }),
  group: () => formatShortcut({ mod: true, key: 'G' }),
  ungroup: () => formatShortcut({ mod: true, shift: true, key: 'G' }),
  bringToFront: () => formatShortcut({ mod: true, shift: true, key: ']' }),
  bringForward: () => formatShortcut({ mod: true, key: ']' }),
  sendBackward: () => formatShortcut({ mod: true, key: '[' }),
  sendToBack: () => formatShortcut({ mod: true, shift: true, key: '[' }),
  delete: () => formatShortcut({ key: 'Del' }),
  zoomIn: () => formatShortcut({ mod: true, key: '+' }),
  zoomOut: () => formatShortcut({ mod: true, key: '-' }),
  fitToView: () => formatShortcut({ mod: true, key: '0' }),
  toggleGrid: () => formatShortcut({ mod: true, key: "'" }),
  toggleRightDock: () => formatShortcut({ shift: true, key: 'Tab' }),
  swapFillStroke: () => formatShortcut({ shift: true, key: 'X' }),
} as const;

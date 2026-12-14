import { create } from 'zustand';
import type { StudioWorkspaceMode } from './types';

function detectInitialWorkspace(): StudioWorkspaceMode {
  if (typeof window === 'undefined') return 'svg';
  try {
    const params = new URLSearchParams(window.location.search);
    const studio = params.get('studio')?.toLowerCase();
    if (studio === 'video') return 'video';
    if (studio === 'image') return 'image';
  } catch {
    // Ignore URL parsing errors in non-browser test environments
  }
  return 'svg';
}

function syncStudioQueryParam(mode: StudioWorkspaceMode): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('studio', mode);
    window.history.replaceState(window.history.state, '', url.toString());
  } catch {
    // Ignore history API errors in sandboxed/test environments
  }
}

const FOLLOW_GLOBAL_KEY = 'vm_follow_ai_global';

function loadInitialFollowAiGlobal(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(FOLLOW_GLOBAL_KEY) !== 'false';
  } catch {
    return true;
  }
}

interface WorkspaceStoreState {
  activeWorkspace: StudioWorkspaceMode;
  backupDialogOpen: boolean;
  followAiGlobal: boolean;
  followAiRevision: number;
  setActiveWorkspace: (mode: StudioWorkspaceMode) => void;
  setBackupDialogOpen: (open: boolean) => void;
  setFollowAiGlobal: (enabled: boolean) => void;
}

export const useWorkspaceStore = create<WorkspaceStoreState>((set) => ({
  activeWorkspace: detectInitialWorkspace(),
  backupDialogOpen: false,
  followAiGlobal: loadInitialFollowAiGlobal(),
  followAiRevision: 0,
  setActiveWorkspace: (mode) => {
    syncStudioQueryParam(mode);
    set({ activeWorkspace: mode });
  },
  setBackupDialogOpen: (open) => set({ backupDialogOpen: open }),
  setFollowAiGlobal: (enabled) => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(FOLLOW_GLOBAL_KEY, enabled ? 'true' : 'false');
      } catch { /* ignore */ }
    }
    set((s) => ({ followAiGlobal: enabled, followAiRevision: s.followAiRevision + 1 }));
  },
}));

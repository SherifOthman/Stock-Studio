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

interface WorkspaceStoreState {
  activeWorkspace: StudioWorkspaceMode;
  backupDialogOpen: boolean;
  setActiveWorkspace: (mode: StudioWorkspaceMode) => void;
  setBackupDialogOpen: (open: boolean) => void;
}

export const useWorkspaceStore = create<WorkspaceStoreState>((set) => ({
  activeWorkspace: detectInitialWorkspace(),
  backupDialogOpen: false,
  setActiveWorkspace: (mode) => set({ activeWorkspace: mode }),
  setBackupDialogOpen: (open) => set({ backupDialogOpen: open }),
}));

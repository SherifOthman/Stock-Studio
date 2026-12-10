import { create } from 'zustand';
import type { StudioWorkspaceMode } from './types';

function detectInitialWorkspace(): StudioWorkspaceMode {
  if (typeof window === 'undefined') return 'svg';
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('studio')?.toLowerCase() === 'video') {
      return 'video';
    }
  } catch {
    // Ignore URL parsing errors in non-browser test environments
  }
  return 'svg';
}

interface WorkspaceStoreState {
  activeWorkspace: StudioWorkspaceMode;
  setActiveWorkspace: (mode: StudioWorkspaceMode) => void;
}

export const useWorkspaceStore = create<WorkspaceStoreState>((set) => ({
  activeWorkspace: detectInitialWorkspace(),
  setActiveWorkspace: (mode) => set({ activeWorkspace: mode }),
}));

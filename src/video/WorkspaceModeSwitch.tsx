import React from 'react';
import { Clapperboard, PenTool } from 'lucide-react';
import { useVideoStudioStore } from './useVideoStudioStore';
import { useWorkspaceStore } from './useWorkspaceStore';

/**
 * Prominent centered top-level studio mode switcher (`SVG Studio` | `Video Studio`).
 * Switching from Video back to SVG pauses playback and releases active WebGL/runtime
 * GPU resources while keeping scene code intact in the isolated Video store.
 */
export const WorkspaceModeSwitch: React.FC = () => {
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  const setActiveWorkspace = useWorkspaceStore((s) => s.setActiveWorkspace);
  const releaseRuntimeResources = useVideoStudioStore((s) => s.releaseRuntimeResources);

  const handleSelect = (next: 'svg' | 'video') => {
    if (next === activeWorkspace) return;
    if (activeWorkspace === 'video' && next === 'svg') {
      releaseRuntimeResources();
    }
    setActiveWorkspace(next);
  };

  return (
    <div
      role="tablist"
      aria-label="Workspace Switcher"
      className="inline-flex items-center p-0.5 rounded-lg bg-[#090C12] border border-[#2A354D] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] shrink-0"
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeWorkspace === 'svg'}
        onClick={() => handleSelect('svg')}
        className={`h-7 px-3 rounded-md text-[11.5px] font-semibold tracking-tight inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-all ${
          activeWorkspace === 'svg'
            ? 'bg-[#2563EB] text-white shadow-[0_1px_6px_rgba(37,99,235,0.45)]'
            : 'text-[#8B97B4] hover:text-[#E6ECF8] hover:bg-[#141A27]'
        }`}
      >
        <PenTool className="w-3.5 h-3.5 shrink-0" />
        <span>SVG Studio</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeWorkspace === 'video'}
        onClick={() => handleSelect('video')}
        className={`h-7 px-3 rounded-md text-[11.5px] font-semibold tracking-tight inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-all ${
          activeWorkspace === 'video'
            ? 'bg-gradient-to-r from-[#0284C7] to-[#2563EB] text-white shadow-[0_1px_8px_rgba(14,165,233,0.45)]'
            : 'text-[#8B97B4] hover:text-[#E6ECF8] hover:bg-[#141A27]'
        }`}
      >
        <Clapperboard className="w-3.5 h-3.5 shrink-0" />
        <span>Video Studio</span>
      </button>
    </div>
  );
};

import React from 'react';
import { Clapperboard, Image as ImageIcon, PenTool } from 'lucide-react';
import { useImageStudioStore } from '../image/useImageStudioStore';
import type { StudioWorkspaceMode } from './types';
import { useVideoStudioStore } from './useVideoStudioStore';
import { useWorkspaceStore } from './useWorkspaceStore';

/**
 * Centered top-level studio mode switcher (`SVG Studio` | `Video Studio` | `Image Studio`).
 */
export const WorkspaceModeSwitch: React.FC = () => {
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  const setActiveWorkspace = useWorkspaceStore((s) => s.setActiveWorkspace);
  const releaseVideoRuntime = useVideoStudioStore((s) => s.releaseRuntimeResources);
  const releaseImageRuntime = useImageStudioStore((s) => s.releaseRuntimeResources);

  const handleSelect = (next: StudioWorkspaceMode) => {
    if (next === activeWorkspace) return;
    if (activeWorkspace === 'video') releaseVideoRuntime();
    if (activeWorkspace === 'image') releaseImageRuntime();
    setActiveWorkspace(next);
  };

  return (
    <div
      role="tablist"
      aria-label="Workspace Switcher"
      className="inline-flex items-center p-0.5 rounded-lg bg-[#090C12] border border-[#242D42] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] shrink-0"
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
            ? 'bg-gradient-to-r from-[#0284C7] to-[#2563EB] text-white shadow-[0_1px_8px_rgba(14,165,233,0.4)]'
            : 'text-[#8B97B4] hover:text-[#E6ECF8] hover:bg-[#141A27]'
        }`}
      >
        <Clapperboard className="w-3.5 h-3.5 shrink-0" />
        <span>Video Studio</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeWorkspace === 'image'}
        onClick={() => handleSelect('image')}
        className={`h-7 px-3 rounded-md text-[11.5px] font-semibold tracking-tight inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-all ${
          activeWorkspace === 'image'
            ? 'bg-gradient-to-r from-[#0891B2] to-[#0E7490] text-white shadow-[0_1px_8px_rgba(6,182,212,0.4)]'
            : 'text-[#8B97B4] hover:text-[#E6ECF8] hover:bg-[#141A27]'
        }`}
      >
        <ImageIcon className="w-3.5 h-3.5 shrink-0" />
        <span>Image Studio</span>
      </button>
    </div>
  );
};

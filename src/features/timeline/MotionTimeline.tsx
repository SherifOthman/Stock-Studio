import React from 'react';
import { Pause, Play, Repeat, SkipBack } from 'lucide-react';
import { Button, CustomSelect, StudioTooltip, Switch } from '../../components/ui/Primitives';
import { MOTION_PRESET_LABELS } from '../../core/motion/motionEngine';
import { MotionPreset } from '../../core/types';
import { useStudioStore } from '../../store/useStudioStore';

function formatTimecode(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const hundredths = Math.floor((seconds % 1) * 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

const DURATION_OPTIONS = [3, 5, 8, 10, 15].map((s) => ({
  value: String(s),
  label: `${s}s`,
}));

const FPS_OPTIONS = [
  { value: '30', label: '30 fps' },
  { value: '60', label: '60 fps' },
];

const PRESET_OPTIONS = (Object.keys(MOTION_PRESET_LABELS) as MotionPreset[]).map((p) => ({
  value: p,
  label: MOTION_PRESET_LABELS[p],
}));

export const MotionTimeline: React.FC = () => {
  const layers = useStudioStore((s) => s.layers);
  const selectedLayerIds = useStudioStore((s) => s.selectedLayerIds);
  const setSelectedLayerId = useStudioStore((s) => s.setSelectedLayerId);
  const playback = useStudioStore((s) => s.playback);
  const setPlayback = useStudioStore((s) => s.setPlayback);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);

  const displayLayers = [...layers].reverse();
  const progressPct =
    playback.duration > 0 ? Math.min(100, (playback.currentTime / playback.duration) * 100) : 0;

  return (
    <section className="h-52 shrink-0 bg-[#12151E] border-t border-[#242B3D] flex flex-col select-none">
      {/* Transport Bar */}
      <div className="h-10 shrink-0 px-3 border-b border-[#242B3D] bg-[#0F121A] flex items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <StudioTooltip content="Jump to start" side="top">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setPlayback({ currentTime: 0 })}
              aria-label="Jump to start"
              className="w-7 px-0"
            >
              <SkipBack className="w-3.5 h-3.5" />
            </Button>
          </StudioTooltip>
          <StudioTooltip content={playback.isPlaying ? 'Pause' : 'Play'} shortcut="Space" side="top">
            <Button
              variant="primary"
              size="xs"
              onClick={() => setPlayback({ isPlaying: !playback.isPlaying })}
              className="w-20"
            >
              {playback.isPlaying ? (
                <>
                  <Pause className="w-3.5 h-3.5" />
                  Pause
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" />
                  Play
                </>
              )}
            </Button>
          </StudioTooltip>

          <div className="font-mono tabular-nums text-xs text-[#E6ECF8] bg-[#0B0D12] border border-[#242B3D] rounded px-2.5 h-7 flex items-center gap-1.5">
            <span>{formatTimecode(playback.currentTime)}</span>
            <span className="text-[#5F6B85]">/</span>
            <span className="text-[#8B97B4]">{formatTimecode(playback.duration)}</span>
          </div>
        </div>

        {/* Scrubber */}
        <div className="flex-1 max-w-md flex items-center gap-2">
          <input
            type="range"
            min={0}
            max={playback.duration}
            step={0.01}
            value={playback.currentTime}
            onChange={(e) =>
              setPlayback({ currentTime: Number(e.target.value), isPlaying: false })
            }
            aria-label="Timeline Scrubber"
            className="studio-range w-full"
          />
        </div>

        {/* Duration, FPS, Loop */}
        <div className="flex items-center gap-2.5 shrink-0">
          <CustomSelect
            ariaLabel="Duration"
            size="xs"
            value={String(playback.duration)}
            options={DURATION_OPTIONS}
            onChange={(v) => {
              const dur = Number(v);
              setPlayback({
                duration: dur,
                currentTime: Math.min(playback.currentTime, dur),
              });
            }}
            className="w-16"
          />

          <CustomSelect
            ariaLabel="FPS"
            size="xs"
            value={String(playback.fps)}
            options={FPS_OPTIONS}
            onChange={(v) => setPlayback({ fps: Number(v) as 30 | 60 })}
            className="w-20"
          />

          <div className="flex items-center gap-1.5 pl-2 border-l border-[#242B3D]">
            <Repeat
              className={`w-3.5 h-3.5 ${
                playback.seamlessLoop ? 'text-[#4F7CFF]' : 'text-[#5F6B85]'
              }`}
            />
            <Switch
              checked={playback.seamlessLoop}
              onChange={(checked) => setPlayback({ seamlessLoop: checked })}
              label="Loop"
            />
          </div>
        </div>
      </div>

      {/* Per-Layer Tracks */}
      <div className="flex-1 overflow-y-auto studio-scroll relative">
        {displayLayers.map((layer) => {
          const isSelected = selectedLayerIds.includes(layer.id);
          const isAnimated = layer.motion.enabled && layer.motion.preset !== 'none';

          return (
            <div
              key={layer.id}
              onClick={() => setSelectedLayerId(layer.id)}
              className={`h-9 border-b border-[#1D2333] flex items-center cursor-pointer transition-colors ${
                isSelected ? 'bg-[#192136]' : 'hover:bg-[#161B28]'
              }`}
            >
              <div className="w-72 shrink-0 px-3 flex items-center justify-between gap-2 border-r border-[#242B3D] h-full">
                <span className="text-xs text-[#E6ECF8] truncate font-medium">
                  {layer.name}
                </span>
                <CustomSelect
                  ariaLabel={`Motion preset for ${layer.name}`}
                  size="xs"
                  align="right"
                  value={layer.motion.enabled ? layer.motion.preset : 'none'}
                  options={PRESET_OPTIONS}
                  onChange={(preset) => {
                    void dispatchCommand(
                      {
                        type: 'set_layer_motion',
                        layerId: layer.id,
                        motion: { preset, enabled: preset !== 'none' },
                      },
                      'ui'
                    );
                  }}
                  className="w-28"
                />
              </div>

              <div className="flex-1 h-full relative px-3 flex items-center">
                {isAnimated ? (
                  <div className="w-full h-5 rounded bg-[#1B2A4A] border border-[#4F7CFF]/55 px-2 flex items-center justify-between text-[10px] text-[#BFDBFE] font-mono tabular-nums">
                    <span>
                      {MOTION_PRESET_LABELS[layer.motion.preset]} · {layer.motion.intensity.toFixed(1)}× · {Math.round(layer.motion.speed)}×
                    </span>
                    <span className="text-[#60A5FA]">
                      {playback.seamlessLoop ? 'Seamless' : 'Once'}
                    </span>
                  </div>
                ) : (
                  <div className="w-full h-px bg-[#1E2538]" />
                )}

                <div
                  style={{ left: `calc(${progressPct}% - 1px)` }}
                  className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-[#4F7CFF]"
                />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
};

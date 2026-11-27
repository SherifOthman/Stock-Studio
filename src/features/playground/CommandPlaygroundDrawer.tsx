import React, { useState } from 'react';
import { CheckCircle2, Code2, Eye, Play, Terminal, X, XCircle } from 'lucide-react';
import { Button } from '../../components/ui/Primitives';
import { COMMAND_PLAYGROUND_EXAMPLES } from '../../core/commands/commandBus';
import { CommandExecutionResult, SceneInspectionReport } from '../../core/types';
import { useStudioStore } from '../../store/useStudioStore';

export const CommandPlaygroundDrawer: React.FC = () => {
  const open = useStudioStore((s) => s.playgroundOpen);
  const setOpen = useStudioStore((s) => s.setPlaygroundOpen);
  const dispatchCommand = useStudioStore((s) => s.dispatchCommand);
  const commandLog = useStudioStore((s) => s.commandLog);
  const currentSvg = useStudioStore((s) => s.document.svgString);

  const [tab, setTab] = useState<'json' | 'svg' | 'log'>('json');
  const [jsonText, setJsonText] = useState<string>(() =>
    JSON.stringify(COMMAND_PLAYGROUND_EXAMPLES.upsert_layer, null, 2)
  );
  const [rawSvgText, setRawSvgText] = useState<string>('');
  const [running, setRunning] = useState(false);
  const [lastResult, setLastResult] = useState<CommandExecutionResult | null>(null);
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);

  if (!open) return null;

  const executePayload = async (payload: unknown) => {
    setRunning(true);
    try {
      const res = await dispatchCommand(payload, 'playground');
      setLastResult(res);

      if (res.ok && res.commandType === 'inspect_scene' && res.data) {
        const report = res.data as SceneInspectionReport;
        setSnapshotUrl(report.snapshotBase64 || null);
      } else {
        setSnapshotUrl(null);
      }
    } finally {
      setRunning(false);
    }
  };

  const handleRunJson = async () => {
    try {
      const parsed = JSON.parse(jsonText);
      await executePayload(parsed);
    } catch (err) {
      setLastResult({
        ok: false,
        commandType: 'json_parse',
        error: err instanceof Error ? err.message : 'Invalid JSON',
        durationMs: 0,
      });
    }
  };

  const handleInspectScene = async () => {
    setJsonText(JSON.stringify(COMMAND_PLAYGROUND_EXAMPLES.inspect_scene, null, 2));
    await executePayload({ type: 'inspect_scene' });
  };

  const handleApplyRawSvg = async () => {
    if (!rawSvgText.trim()) return;
    await executePayload({
      type: 'set_document_svg',
      svg: rawSvgText.trim(),
    });
  };

  const formattedResultJson = (() => {
    if (!lastResult) return '';
    const clone = structuredClone(lastResult);
    if (
      clone.data &&
      typeof clone.data === 'object' &&
      'snapshotBase64' in clone.data &&
      typeof (clone.data as { snapshotBase64?: string }).snapshotBase64 === 'string'
    ) {
      const raw = (clone.data as { snapshotBase64: string }).snapshotBase64;
      (clone.data as { snapshotBase64: string }).snapshotBase64 =
        raw.length > 96 ? `${raw.slice(0, 64)}... (${Math.round(raw.length / 1024)} KB PNG)` : raw;
    }
    return JSON.stringify(clone, null, 2);
  })();

  return (
    <div className="fixed inset-y-0 right-0 z-40 w-[500px] max-w-[95vw] bg-[#12151E] border-l border-[#242B3D] shadow-2xl flex flex-col">
      <div className="h-12 shrink-0 px-4 border-b border-[#242B3D] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Terminal className="w-4 h-4 text-[#4F7CFF]" />
          <span className="text-sm font-semibold text-[#F1F5FF]">AI / MCP Command Bus</span>
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
          aria-label="Close playground"
          className="h-7 w-7 rounded flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="px-4 py-2 border-b border-[#242B3D] bg-[#0F121A] flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          {(['json', 'svg', 'log'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => {
                setTab(t);
                if (t === 'svg' && !rawSvgText) {
                  setRawSvgText(currentSvg);
                }
              }}
              className={`h-7 px-2.5 rounded text-xs font-medium transition-colors cursor-pointer ${
                tab === t
                  ? 'bg-[#1A2236] text-white'
                  : 'text-[#8B97B4] hover:text-[#E6ECF8]'
              }`}
            >
              {t === 'json' ? 'JSON' : t === 'svg' ? 'Raw SVG' : `Log (${commandLog.length})`}
            </button>
          ))}
        </div>

        <Button
          variant="primary"
          size="xs"
          disabled={running}
          onClick={() => void handleInspectScene()}
        >
          <Eye className="w-3.5 h-3.5" />
          Inspect Scene
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto studio-scroll p-4 flex flex-col gap-3">
        {tab === 'json' && (
          <>
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(COMMAND_PLAYGROUND_EXAMPLES).map(([key, sample]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setJsonText(JSON.stringify(sample, null, 2))}
                  className="px-2 py-1 rounded bg-[#151924] border border-[#242B3D] hover:border-[#4F7CFF]/60 text-[11px] font-mono text-[#C5CFE4] hover:text-white transition-colors cursor-pointer"
                >
                  {key}
                </button>
              ))}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[#C5CFE4]">Command Payload</span>
                <Button
                  variant="primary"
                  size="xs"
                  disabled={running}
                  onClick={() => void handleRunJson()}
                >
                  <Play className="w-3 h-3" />
                  {running ? 'Running...' : 'Execute'}
                </Button>
              </div>
              <textarea
                value={jsonText}
                onChange={(e) => setJsonText(e.target.value)}
                rows={10}
                spellCheck={false}
                className="w-full rounded-md bg-[#0B0D12] border border-[#242B3D] p-3 font-mono text-xs text-[#E6ECF8] focus:outline-none focus:border-[#4F7CFF] studio-scroll resize-y"
              />
            </div>
          </>
        )}

        {tab === 'svg' && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[#C5CFE4] inline-flex items-center gap-1.5">
                <Code2 className="w-3.5 h-3.5 text-[#4F7CFF]" />
                SVG Document
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => setRawSvgText(currentSvg)}
                >
                  Pull Live
                </Button>
                <Button
                  variant="primary"
                  size="xs"
                  disabled={running}
                  onClick={() => void handleApplyRawSvg()}
                >
                  Apply
                </Button>
              </div>
            </div>
            <textarea
              value={rawSvgText}
              onChange={(e) => setRawSvgText(e.target.value)}
              rows={16}
              spellCheck={false}
              className="w-full rounded-md bg-[#0B0D12] border border-[#242B3D] p-3 font-mono text-[11px] text-[#E6ECF8] focus:outline-none focus:border-[#4F7CFF] studio-scroll resize-y"
            />
          </div>
        )}

        {tab === 'log' && (
          <div className="flex flex-col gap-1.5">
            {commandLog.length === 0 ? (
              <div className="py-10 text-center text-xs text-[#6F7C9B]">No commands yet</div>
            ) : (
              commandLog.map((entry) => (
                <div
                  key={entry.id}
                  className="rounded-md bg-[#151924] border border-[#242B3D] px-3 py-2 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {entry.ok ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-[#10B981] shrink-0" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 text-[#EF4444] shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] text-[#E6ECF8] truncate">
                        {entry.commandType}
                      </div>
                      <div className="text-[10px] text-[#7D89A6] truncate">
                        {entry.source} · {entry.summary}
                      </div>
                    </div>
                  </div>
                  <span className="font-mono tabular-nums text-[10px] text-[#6F7C9B] shrink-0">
                    {entry.durationMs}ms
                  </span>
                </div>
              ))
            )}
          </div>
        )}

        {lastResult && tab !== 'log' && (
          <div className="flex flex-col gap-2 pt-2 border-t border-[#242B3D]">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[#C5CFE4]">
                Response ·{' '}
                <span className={lastResult.ok ? 'text-[#34D399]' : 'text-[#F87171]'}>
                  {lastResult.ok ? 'OK' : 'ERROR'}
                </span>
              </span>
              <span className="font-mono tabular-nums text-[11px] text-[#6F7C9B]">
                {lastResult.durationMs}ms
              </span>
            </div>

            {snapshotUrl && (
              <div className="rounded-md bg-[#0B0D12] border border-[#242B3D] p-2">
                <img
                  src={snapshotUrl}
                  alt="Scene Snapshot"
                  className="w-full rounded border border-[#1F2536] object-contain max-h-48 bg-black"
                />
              </div>
            )}

            <pre className="rounded-md bg-[#0B0D12] border border-[#242B3D] p-3 font-mono text-[11px] text-[#A8B6D4] overflow-x-auto max-h-64 studio-scroll">
              {formattedResultJson}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
};

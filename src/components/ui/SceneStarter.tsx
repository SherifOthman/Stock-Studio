import { useState } from 'react';
import { Copy, FolderOpen } from 'lucide-react';

interface SceneStarterProps {
  studio: 'image' | 'video';
  spec: string;
  connected: boolean;
  count: number;
  openCatalog: () => void;
}

export function SceneStarter({ studio, spec, connected, count, openCatalog }: SceneStarterProps) {
  const video = studio === 'video';
  const [idea, setIdea] = useState('');
  const [copied, setCopied] = useState('');
  const [manual, setManual] = useState(false);
  const sample = video
    ? 'Slow waves of indigo silk with soft side lighting and room for a title on the left'
    : spec.includes('transparent') ? 'Isolated amber glass arches with clean translucent edges and open space on the right'
    : 'Translucent amber glass arches on warm ivory, soft shadows and clear copy space on the right';
  const brief = [
    'Create an original stock ' + studio + ' in VectorMotion. ' + (idea.trim() || sample),
    'Use ' + spec + '. No logos, text or watermarks.',
    'If using the unified hub, call select_studio with studio="' + studio + '" first. Check the current tabs and use a blank tab. Preserve existing work.',
    'Check the native tool schemas and supported SDK helpers before building. Run the audit and inspect ' +
      (video ? 'the draft for flicker, motion and timing.' : 'the composition and full-resolution detail crops for artifacts.'),
    'Fix visible defects and report any unchecked items. Wait for my review before final export.',
  ].join('\n');

  async function copy() {
    try {
      await navigator.clipboard.writeText(brief);
      setManual(false);
      setCopied(brief);
    } catch {
      setManual(true);
    }
  }

  return (
    <div className="absolute inset-0 overflow-auto p-2 sm:p-4 flex studio-canvas-bg">
      <section className="m-auto min-w-0 break-words w-full max-w-lg rounded-2xl border border-slate-700/70 bg-[#101722] p-6 text-left shadow-xl">
        <div className="text-xs font-medium text-sky-300">{spec}</div>
        <h2 className="mt-2 text-xl font-semibold text-white">Start a stock {studio}</h2>
        <p className="mt-1 mb-4 text-sm text-slate-300">Adjust the stage settings, then copy your brief into your MCP chat.</p>
        <textarea aria-label="Scene idea" placeholder={sample} value={idea} onChange={e => setIdea(e.target.value)}
          className="w-full rounded-lg bg-[#090e17] border border-slate-700 p-3 text-sm text-white placeholder:text-slate-400 focus:border-sky-400 outline-none resize-none" rows={3} />
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <button type="button" onClick={copy} className="flex items-center gap-2 rounded-lg bg-sky-300 px-4 py-2 font-semibold text-slate-950 hover:bg-sky-200">
            <Copy size={15} /><span aria-live="polite">{copied === brief ? 'Copied · paste in chat' : idea.trim() ? 'Copy AI brief' : 'Copy example brief'}</span>
          </button>
          {count > 0 && <button type="button" onClick={openCatalog} className="flex items-center gap-2 p-2 text-slate-200 hover:text-white"><FolderOpen size={16}/>Open catalog ({count})</button>}
        </div>
        {manual && <textarea readOnly aria-label="Copy brief manually" value={brief} onFocus={e => e.target.select()} className="mt-2 w-full text-sm select-text" />}
        <p className="mt-4 border-t border-slate-700/60 pt-3 text-xs leading-5 text-slate-300">
          {connected ? 'Studio connected. Review the preview and run Audit before exporting.' :
            <>Start the local server from the project folder, then click the connection status above.<br/><code className="select-all text-sky-200">npm --prefix {studio}-mcp-server run start:http</code></>}
        </p>
      </section>
    </div>
  );
}

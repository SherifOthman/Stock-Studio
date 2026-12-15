import { retryExport } from './useRenderService';
import { useState } from 'react';
import { CheckCircle2, CircleAlert, CircleSlash, Copy } from 'lucide-react';

interface Result {
  jobId: string;
  status: string;
  error?: string;
  outputPath?: string | null;
}

export function ExportResult({ job, title, studio }: { job: Result; title: string; studio: 'image' | 'video' }) {
  const [retry, setRetry] = useState('Retry');
  const [copyLabel, setCopyLabel] = useState('');
  const complete = job.status === 'complete';
  const failed = job.status === 'error';
  const Icon = complete ? CheckCircle2 : failed ? CircleAlert : CircleSlash;
  const tone = complete ? 'text-emerald-300' : failed ? 'text-rose-300' : 'text-slate-400';
  const detail = complete ? job.outputPath : failed ? job.error || 'No error details available.' : null;

  return (
    <div className="rounded-md border border-slate-800 bg-[#0B0E14] px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <Icon size={14} className={tone + ' shrink-0'} />
        <span title={title} className="min-w-0 flex-1 truncate text-slate-200">{title}</span>
        {failed && <button type="button" className="text-sky-300" disabled={retry === 'Starting...'}
          title="Restart from the saved scene and settings"
          onClick={async () => {
            setRetry('Starting...');
            try { await retryExport(studio, job.jobId); setRetry('Retry'); }
            catch { setRetry('Retry failed. Try again'); }
          }}>{retry}</button>}
        <span className={tone + ' capitalize'}>{job.status}</span>
      </div>
      {detail && (
        <div className="mt-1.5 flex items-start gap-2">
          <span className="min-w-0 flex-1 select-text break-all text-[11px] text-slate-400">{detail}</span>
          <button type="button" className="flex shrink-0 items-center gap-1 text-sky-300 hover:underline"
            onClick={async () => {
              try { await navigator.clipboard.writeText(detail); setCopyLabel('Copied'); }
              catch { setCopyLabel('Select text'); }
            }}>
            <Copy size={12} />
            {copyLabel || (complete ? 'Copy path' : 'Copy error')}
          </button>
        </div>
      )}
    </div>
  );
}

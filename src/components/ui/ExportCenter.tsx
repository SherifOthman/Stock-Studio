import * as Dialog from '@radix-ui/react-dialog';
import { Download, ListOrdered, X } from 'lucide-react';
import type { ReactNode } from 'react';

type Mode = 'setup' | 'monitor';
interface Props {
  kind: 'Image' | 'Video';
  mode: Mode;
  setMode: (mode: Mode) => void;
  close: () => void;
  pending: number;
  history: number;
  children: ReactNode;
}

export function ExportCenter({kind, mode, setMode, close, pending, history, children}: Props) {
  return <Dialog.Root open onOpenChange={value => { if (!value) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 bg-black/60 z-[160]" />
      <Dialog.Content className="vm-export" aria-describedby={undefined}>
        <div className="flex items-center justify-between px-4 pt-3 pb-2">
          <Dialog.Title className="text-sm font-semibold">Export {kind.toLowerCase()}</Dialog.Title>
          <Dialog.Close className="vm-control" aria-label="Close export"><X size={16} /></Dialog.Close>
        </div>
        <div className="vm-export-nav">
          <button aria-pressed={mode==='setup'} onClick={() => setMode('setup')}><Download size={14}/> Settings</button>
          <button aria-pressed={mode==='monitor'} onClick={() => setMode('monitor')}>
            <ListOrdered size={15}/> Queue {pending ? '('+pending+')' : '& history'}
          </button>
        </div>
        {mode==='monitor' && pending > 0 && <p className="px-5 py-2 text-xs text-slate-400">
          You can close this window or the project tab. Keep the local render service running.
        </p>}
        {mode==='monitor' && !pending && !history
          ? <p className="text-center text-sm text-slate-400 py-12">No exports yet. Choose settings to start.</p>
          : children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function BatchSelection({selected, disabled, change}: {
  selected: boolean; disabled: boolean; change: (selected: boolean) => void;
}) {
  return <label className="flex items-center gap-2 text-xs text-slate-300">
    <input type="checkbox" className="accent-sky-400" checked={selected} disabled={disabled}
      onChange={e => change(e.target.checked)} />
    {disabled && !selected ? 'Pass the audit to include this project in a batch' : 'Reviewed visually. Include in batch export'}
  </label>;
}

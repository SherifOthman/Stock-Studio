import * as Dialog from '@radix-ui/react-dialog';
import { Check, ListFilter, Search, X } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  tabs: { id: string; name: string }[];
  active: string;
  select: (id: string) => void;
}

const readable = (name: string) => name.replace(/_+/g, ' ').trim() || 'Untitled';

export function TabStrip({ children, tabs, active, select }: Props) {
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const terms = query.toLowerCase().split(/[\s_]+/);
  const results = tabs.filter(tab => terms.every(term => readable(tab.name).toLowerCase().includes(term)));
  function choose(id: string) {
    if (id !== active) select(id);
    setOpen(false);
    setQuery('');
  }
  return (
    <div className="vm-tabstrip">
      {children}
      <Dialog.Root open={open} onOpenChange={next => { setOpen(next); setQuery(''); }}>
        <Dialog.Trigger className="vm-tab-search" title="Search open tabs" aria-label="Search open tabs">
          <ListFilter size={16} /> {tabs.length}
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[145] bg-black/55" />
          <Dialog.Content onOpenAutoFocus={e => { e.preventDefault(); search.current?.focus(); }} aria-describedby={undefined} className="vm-tab-picker">
            <div className="flex items-center justify-between">
              <Dialog.Title className="font-semibold text-sm">Open tabs ({tabs.length})</Dialog.Title>
              <Dialog.Close className="vm-control" aria-label="Close search"><X size={16} /></Dialog.Close>
            </div>
            <label className="vm-search">
              <Search size={16} />
              <input ref={search} placeholder="Find a project by name" aria-label="Search by project name"
                value={query} onChange={e => setQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && results.length) {
                    e.preventDefault();
                    choose(results[0].id);
                  }
                }} />
            </label>
            <div className="overflow-y-auto min-h-0">
              {results.map(tab => (
                <button type="button" key={tab.id} aria-current={tab.id === active}
                  className="vm-row w-full text-left cursor-pointer" onClick={() => choose(tab.id)}>
                  <span className="flex-1 break-words min-w-0">{readable(tab.name)}</span>
                  {tab.id === active && <Check size={16} className="text-sky-300" />}
                </button>
              ))}
              {!results.length && <p className="text-sm text-slate-400 p-3">No matching tabs</p>}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

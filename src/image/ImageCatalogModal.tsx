import React, { useMemo, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  Download,
  FolderOpen,
  Image as ImageIcon,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '../components/ui/shadcn/button';
import { UnifiedBackupFooter } from '../components/ui/UnifiedBackupFooter';
import { useWorkspaceStore } from '../video/useWorkspaceStore';
import { useImageStudioStore } from './useImageStudioStore';

function formatReadableTitle(raw: string): string {
  return raw.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function isEntryExported(entry: { status?: string; exportFilename?: string }): boolean {
  return entry.status === 'exported' || Boolean(entry.exportFilename);
}

export const ImageCatalogModal: React.FC = () => {
  const catalogOpen = useImageStudioStore((s) => s.catalogOpen);
  const catalogEntries = useImageStudioStore((s) => s.catalogEntries);
  const thumbnailsById = useImageStudioStore((s) => s.thumbnailsById);
  const catalogLoading = useImageStudioStore((s) => s.catalogLoading);
  const catalogError = useImageStudioStore((s) => s.catalogError);
  const tabs = useImageStudioStore((s) => s.tabs);
  const activeTabId = useImageStudioStore((s) => s.activeTabId);
  const activeTabBusy = tabs.some(
    (t) => t.tabId === activeTabId && (t.status === 'rendering' || t.status === 'queued')
  );
  const setCatalogOpen = useImageStudioStore((s) => s.setCatalogOpen);
  const fetchCatalog = useImageStudioStore((s) => s.fetchCatalog);
  const loadCatalogScene = useImageStudioStore((s) => s.loadCatalogScene);
  const deleteCatalogEntry = useImageStudioStore((s) => s.deleteCatalogEntry);
  const openOutputFolder = useImageStudioStore((s) => s.openOutputFolder);
  const showToast = useImageStudioStore((s) => s.showToast);

  const [query, setQuery] = useState('');
  const [engineFilter, setEngineFilter] = useState<'all' | '3d-webgl' | '2d-canvas'>('all');
  const [exportFilter, setExportFilter] = useState<'all' | 'exported' | 'not-exported'>('all');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalogEntries.filter((entry) => {
      if (engineFilter !== 'all' && entry.engine !== engineFilter) return false;
      const exported = isEntryExported(entry);
      if (exportFilter === 'exported' && !exported) return false;
      if (exportFilter === 'not-exported' && exported) return false;
      if (!q) return true;
      const haystack = [
        formatReadableTitle(entry.title),
        entry.niche,
        entry.backgroundMode,
        `${entry.width}x${entry.height}`,
        ...(entry.tags ?? []),
      ].join(' ').toLowerCase();
      return haystack.includes(q);
    });
  }, [catalogEntries, query, engineFilter, exportFilter]);

  if (!catalogOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Saved Image Projects"
      className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-[2px] flex items-center justify-center p-4 select-none"
      onClick={() => setCatalogOpen(false)}
    >
      <div
        className="w-full max-w-4xl max-h-[84vh] bg-[#10141C] border border-[#242D42] rounded-xl shadow-[0_24px_80px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-[#1E2638] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <BookOpen className="w-4 h-4 text-[#22D3EE] shrink-0" />
            <h2 className="text-[13px] font-semibold text-[#F1F5F9] truncate">Saved Images</h2>
            <span className="text-[11px] font-mono tabular-nums text-[#67E8F9]">({catalogEntries.length})</span>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setCatalogOpen(false);
                useWorkspaceStore.getState().setBackupDialogOpen(true);
              }}
              className="h-7 gap-1 text-[11px]"
              title="Open Unified 1-File / Folder Backup Manager (All 3 Studios)"
            >
              <Download className="w-3 h-3 text-[#22D3EE]" /> Backup (All 3)
            </Button>
            <Button size="sm" variant="outline" onClick={() => void openOutputFolder('exports')} className="h-7 gap-1 text-[11px]">
              <FolderOpen className="w-3 h-3 text-[#34D399]" /> Exports
            </Button>
            <Button size="icon" variant="ghost" onClick={() => void fetchCatalog()} className="w-7 h-7">
              <RefreshCw className={`w-3.5 h-3.5 ${catalogLoading ? 'animate-spin' : ''}`} />
            </Button>
            <Button size="icon" variant="ghost" onClick={() => setCatalogOpen(false)} className="w-7 h-7">
              <X className="w-4 h-4" />
            </Button>
          </div>
        </div>

        <div className="px-4 py-2.5 border-b border-[#1A2133] bg-[#0D1119] flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[180px]">
            <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search images by title, niche, size..."
              className="w-full h-7 pl-8 pr-2.5 rounded-md bg-[#090C12] border border-[#1E273B] text-[12px] text-[#E6ECF8] placeholder-[#64748B] focus:outline-none focus:border-[#06B6D4]"
            />
          </div>

          <div className="inline-flex items-center p-0.5 rounded-md bg-[#090C12] border border-[#1E273B]">
            {(['all', '3d-webgl', '2d-canvas'] as const).map((eng) => (
              <button
                key={eng}
                type="button"
                onClick={() => setEngineFilter(eng)}
                className={`px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                  engineFilter === eng ? 'bg-[#0891B2] text-white' : 'text-[#8B97B4] hover:text-white'
                }`}
              >
                {eng === 'all' ? 'All' : eng === '3d-webgl' ? '3D' : '2D'}
              </button>
            ))}
          </div>

          <div className="inline-flex items-center p-0.5 rounded-md bg-[#090C12] border border-[#1E273B]">
            {(['all', 'exported', 'not-exported'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setExportFilter(st)}
                className={`px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                  exportFilter === st
                    ? st === 'exported'
                      ? 'bg-[#059669] text-white'
                      : st === 'not-exported'
                        ? 'bg-[#D97706] text-white'
                        : 'bg-[#0891B2] text-white'
                    : 'text-[#8B97B4] hover:text-white'
                }`}
              >
                {st === 'all' ? 'All' : st === 'exported' ? 'Exported' : 'Not Exported'}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {catalogError && (
            <div className="mb-3 rounded-lg border border-[#7F1D1D] bg-[#450A0A]/40 px-3 py-2 text-[12px] text-[#FECACA]">
              {catalogError}
            </div>
          )}

          {filtered.length === 0 ? (
            <div className="py-12 text-center text-[12px] text-[#64748B]">
              {catalogEntries.length === 0 ? 'No saved images yet.' : 'No images match your filter.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {filtered.map((entry) => {
                const thumbSrc = entry.thumbnailUrl || thumbnailsById[entry.id];
                const exported = isEntryExported(entry);
                return (
                  <div
                    key={entry.id}
                    className="group rounded-xl border border-[#1D2538] bg-[#141925] overflow-hidden flex flex-col hover:border-[#2B3752] transition-colors"
                  >
                    <div
                      onClick={() => {
                        if (entry.hasSavedCode) void loadCatalogScene(entry.id, { newTab: true });
                      }}
                      className={`relative aspect-video bg-[#080B10] overflow-hidden flex items-center justify-center ${
                        entry.hasSavedCode ? 'cursor-pointer' : 'opacity-70'
                      }`}
                    >
                      {thumbSrc ? (
                        <img src={thumbSrc} alt={formatReadableTitle(entry.title)} className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200" />
                      ) : (
                        <ImageIcon className="w-8 h-8 text-[#334155]" />
                      )}

                      <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-mono text-[#67E8F9]">
                        {entry.engine === '3d-webgl' ? '3D' : '2D'}
                      </span>

                      <span
                        className={`absolute top-2 right-2 px-1.5 py-0.5 rounded text-[10px] font-medium inline-flex items-center gap-1 ${
                          exported
                            ? 'bg-[#0A291E]/90 border border-[#34D399]/75 text-[#34D399]'
                            : 'bg-black/75 border border-[#475569]/60 text-[#CBD5E1]'
                        }`}
                      >
                        {exported && <CheckCircle2 className="w-3 h-3" />}
                        {exported ? 'Exported' : 'Not Exported'}
                      </span>

                      <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/75 text-[9.5px] font-mono text-[#CBD5E1]">
                        {entry.width}×{entry.height} {entry.format.toUpperCase()}
                      </span>
                    </div>

                    <div className="p-2.5 flex items-center justify-between gap-2">
                      <span className="text-[12px] font-medium text-[#E6ECF8] truncate" title={formatReadableTitle(entry.title)}>
                        {formatReadableTitle(entry.title)}
                      </span>

                      <div className="flex items-center gap-1 shrink-0">
                        <Button
                          size="sm"
                          disabled={!entry.hasSavedCode || activeTabBusy}
                          onClick={() => void loadCatalogScene(entry.id, { newTab: false })}
                          className="h-6 px-2 text-[10.5px] bg-[#0891B2] hover:bg-[#06B6D4] text-white"
                        >
                          Open
                        </Button>
                        <Button
                          size="icon"
                          variant="outline"
                          disabled={!entry.hasSavedCode}
                          onClick={() => void loadCatalogScene(entry.id, { newTab: true })}
                          className="w-6 h-6"
                          title="Open in New Tab"
                        >
                          <Plus className="w-3 h-3" />
                        </Button>
                        <Button
                          size="icon"
                          variant="ghost"
                          onClick={() => void deleteCatalogEntry(entry.id)}
                          className="w-6 h-6 text-[#64748B] hover:text-[#FCA5A5]"
                          title="Delete permanently"
                        >
                          <Trash2 className="w-3 h-3" />
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <UnifiedBackupFooter onSynced={(msg) => showToast(msg)} />
      </div>
    </div>
  );
};

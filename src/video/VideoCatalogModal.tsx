import React, { useMemo, useState } from 'react';
import { BookOpen, Film, FolderOpen, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { Button } from '../components/ui/shadcn/button';
import { useVideoStudioStore } from './useVideoStudioStore';

/**
 * Lightweight metadata-only Video Catalog viewer backed by `<VIDEO_OUTPUT_DIR>/video-catalog.json`.
 * Zero video blobs in browser RAM or IndexedDB — completely isolated from SVG Studio's JSON Gallery.
 */
export const VideoCatalogModal: React.FC = () => {
  const catalogOpen = useVideoStudioStore((s) => s.catalogOpen);
  const catalogEntries = useVideoStudioStore((s) => s.catalogEntries);
  const catalogPath = useVideoStudioStore((s) => s.catalogPath);
  const catalogLoading = useVideoStudioStore((s) => s.catalogLoading);
  const catalogError = useVideoStudioStore((s) => s.catalogError);
  const setCatalogOpen = useVideoStudioStore((s) => s.setCatalogOpen);
  const fetchCatalog = useVideoStudioStore((s) => s.fetchCatalog);
  const deleteCatalogEntry = useVideoStudioStore((s) => s.deleteCatalogEntry);
  const openOutputFolder = useVideoStudioStore((s) => s.openOutputFolder);

  const [query, setQuery] = useState('');
  const [engineFilter, setEngineFilter] = useState<'all' | '3d-webgl' | '2d-canvas'>('all');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalogEntries.filter((entry) => {
      if (engineFilter !== 'all' && entry.engine !== engineFilter) return false;
      if (!q) return true;
      const haystack = [
        entry.title,
        entry.niche,
        entry.summary,
        entry.exportFilename,
        entry.backgroundMode,
        ...entry.tags,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [catalogEntries, query, engineFilter]);

  if (!catalogOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Video Production Catalog"
      className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={() => setCatalogOpen(false)}
    >
      <div
        className="w-full max-w-3xl max-h-[82vh] bg-[#10141C] border border-[#242D42] rounded-xl shadow-[0_24px_80px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-[#1E2638] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <BookOpen className="w-4 h-4 text-[#38BDF8] shrink-0" />
            <h2 className="text-[13px] font-semibold text-[#F1F5F9] truncate">
              Video Production Catalog
            </h2>
            <span className="text-[11px] font-mono tabular-nums text-[#7DD3FC]">
              {catalogEntries.length}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void fetchCatalog()}
              disabled={catalogLoading}
              aria-label="Refresh Catalog"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${catalogLoading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </Button>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void openOutputFolder('exports')}
            >
              <FolderOpen className="w-3.5 h-3.5 text-[#34D399]" />
              <span>Exports</span>
            </Button>
            <button
              type="button"
              onClick={() => setCatalogOpen(false)}
              aria-label="Close Video Catalog"
              className="w-7 h-7 rounded-md text-[#8B97B4] hover:text-white hover:bg-[#1B2233] inline-flex items-center justify-center cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Search & Engine Filter */}
        <div className="px-4 py-2.5 border-b border-[#1A2130] bg-[#0D1119] flex items-center gap-2">
          <div className="flex-1 relative">
            <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search title, niche, tags, or filename..."
              aria-label="Search Video Catalog"
              className="w-full h-7 pl-8 pr-3 rounded-md bg-[#090C12] border border-[#222B3F] text-xs text-[#E6ECF8] placeholder:text-[#5B6782] focus:outline-none focus:border-[#38BDF8]"
            />
          </div>
          <div className="inline-flex items-center p-0.5 rounded-md bg-[#090C12] border border-[#1E2638] shrink-0">
            {(
              [
                { id: 'all', label: 'All' },
                { id: '3d-webgl', label: '3D' },
                { id: '2d-canvas', label: '2D' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setEngineFilter(opt.id)}
                className={`h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                  engineFilter === opt.id
                    ? 'bg-[#1D283E] text-white'
                    : 'text-[#8B97B4] hover:text-[#E6ECF8]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Entries List */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-2">
          {catalogError && (
            <div className="p-3 rounded-md bg-[#251518] border border-[#532B30] text-xs text-[#FCA5A5]">
              {catalogError}
            </div>
          )}

          {!catalogError && !catalogLoading && filtered.length === 0 && (
            <div className="py-12 text-center space-y-1.5">
              <Film className="w-6 h-6 text-[#475569] mx-auto" />
              <div className="text-xs font-medium text-[#CBD5E1]">
                {catalogEntries.length === 0
                  ? 'No exported videos cataloged yet'
                  : 'No catalog entries match your search'}
              </div>
              <p className="text-[11px] text-[#64748B] max-w-md mx-auto">
                Every completed Final Export is automatically logged in{' '}
                <span className="font-mono text-[#94A3B8]">video-catalog.json</span> so AI never
                repeats past concepts. Zero video files are stored in browser memory.
              </p>
            </div>
          )}

          {filtered.map((entry) => (
            <div
              key={entry.id}
              className="p-3 rounded-lg bg-[#0B0E14] border border-[#1E2638] hover:border-[#2C3954] transition-colors flex items-start justify-between gap-3"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center flex-wrap gap-2">
                  <span className="text-xs font-semibold text-[#F1F5F9] truncate">
                    {entry.title}
                  </span>
                  <span className="text-[10px] font-mono uppercase text-[#7DD3FC]">
                    {entry.engine === '3d-webgl' ? '3D' : '2D'}
                  </span>
                  {entry.niche && (
                    <span className="text-[10px] text-[#94A3B8]">{entry.niche}</span>
                  )}
                </div>

                {entry.summary && (
                  <p className="text-[11px] text-[#8B97B4] leading-snug">{entry.summary}</p>
                )}

                <div className="flex items-center flex-wrap gap-x-2.5 gap-y-0.5 text-[10px] font-mono text-[#64748B]">
                  <span>
                    {entry.resolution.toUpperCase()} · {entry.fps}fps · {entry.durationSec}s
                  </span>
                  <span>·</span>
                  <span>{entry.loopMode === 'seamless' ? 'Seamless' : '3-Act'}</span>
                  <span>·</span>
                  <span>{entry.backgroundMode}</span>
                  {entry.exportFilename && (
                    <>
                      <span>·</span>
                      <span className="text-[#94A3B8] truncate max-w-[260px]">
                        {entry.exportFilename}
                      </span>
                    </>
                  )}
                </div>

                {entry.tags.length > 0 && (
                  <div className="text-[10px] text-[#64748B]">
                    {entry.tags.slice(0, 8).join(' · ')}
                  </div>
                )}
              </div>

              <div className="flex flex-col items-end gap-1.5 shrink-0">
                <span className="text-[10px] font-mono text-[#5B6782]">
                  {entry.createdAt ? entry.createdAt.slice(0, 10) : ''}
                </span>
                <button
                  type="button"
                  onClick={() => void deleteCatalogEntry(entry.id)}
                  aria-label={`Delete ${entry.title}`}
                  className="p-1.5 rounded text-[#64748B] hover:text-[#F87171] hover:bg-[#251518] transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>

        {/* Footer path hint */}
        <div className="px-4 py-2 border-t border-[#1A2130] bg-[#0B0E14] flex items-center justify-between text-[10px] text-[#64748B]">
          <span className="font-mono truncate">
            {catalogPath || 'Metadata-only JSON stored in <VIDEO_OUTPUT_DIR>/video-catalog.json'}
          </span>
          <span className="shrink-0">Zero browser storage used</span>
        </div>
      </div>
    </div>
  );
};

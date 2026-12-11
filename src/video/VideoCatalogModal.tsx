import React, { useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Download,
  Film,
  FolderOpen,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { Button } from '../components/ui/shadcn/button';
import { useVideoStudioStore } from './useVideoStudioStore';

function formatReadableTitle(raw: string): string {
  return raw.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Clean visual Thumbnail Grid of Saved Video Projects + JSON Backup Import/Export.
 */
export const VideoCatalogModal: React.FC = () => {
  const catalogOpen = useVideoStudioStore((s) => s.catalogOpen);
  const catalogEntries = useVideoStudioStore((s) => s.catalogEntries);
  const thumbnailsById = useVideoStudioStore((s) => s.thumbnailsById);
  const catalogLoading = useVideoStudioStore((s) => s.catalogLoading);
  const catalogError = useVideoStudioStore((s) => s.catalogError);
  const tabs = useVideoStudioStore((s) => s.tabs);
  const activeTabId = useVideoStudioStore((s) => s.activeTabId);
  const activeTabBusy = tabs.some(
    (t) => t.tabId === activeTabId && (t.status === 'rendering' || t.status === 'queued')
  );
  const setCatalogOpen = useVideoStudioStore((s) => s.setCatalogOpen);
  const fetchCatalog = useVideoStudioStore((s) => s.fetchCatalog);
  const loadCatalogScene = useVideoStudioStore((s) => s.loadCatalogScene);
  const deleteCatalogEntry = useVideoStudioStore((s) => s.deleteCatalogEntry);
  const exportCatalogBackup = useVideoStudioStore((s) => s.exportCatalogBackup);
  const importCatalogBackup = useVideoStudioStore((s) => s.importCatalogBackup);
  const openOutputFolder = useVideoStudioStore((s) => s.openOutputFolder);

  const [query, setQuery] = useState('');
  const [engineFilter, setEngineFilter] = useState<'all' | '3d-webgl' | '2d-canvas'>('all');
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalogEntries.filter((entry) => {
      if (engineFilter !== 'all' && entry.engine !== engineFilter) return false;
      if (!q) return true;
      const haystack = [
        formatReadableTitle(entry.title),
        entry.niche,
        entry.backgroundMode,
        ...(entry.tags ?? []),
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
      aria-label="Saved Video Projects"
      className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-[2px] flex items-center justify-center p-4 select-none"
      onClick={() => setCatalogOpen(false)}
    >
      <div
        className="w-full max-w-4xl max-h-[84vh] bg-[#10141C] border border-[#242D42] rounded-xl shadow-[0_24px_80px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Clean Header */}
        <div className="px-4 py-3 border-b border-[#1E2638] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <BookOpen className="w-4 h-4 text-[#38BDF8] shrink-0" />
            <h2 className="text-[13px] font-semibold text-[#F1F5F9] truncate">
              Saved Videos
            </h2>
            <span className="text-[11px] font-mono tabular-nums text-[#7DD3FC]">
              ({catalogEntries.length})
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <input
              ref={importInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void importCatalogBackup(file);
              }}
            />
            <Button
              variant="secondary"
              size="xs"
              onClick={() => importInputRef.current?.click()}
              title="Import Saved Videos JSON Backup"
            >
              <Upload className="w-3.5 h-3.5 text-[#38BDF8]" />
              <span>Import</span>
            </Button>
            <Button
              variant="secondary"
              size="xs"
              disabled={catalogEntries.length === 0}
              onClick={() => void exportCatalogBackup()}
              title="Export Saved Videos JSON Backup"
            >
              <Download className="w-3.5 h-3.5 text-[#34D399]" />
              <span>Export JSON</span>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void fetchCatalog()}
              disabled={catalogLoading}
              aria-label="Refresh Catalog"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${catalogLoading ? 'animate-spin' : ''}`} />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void openOutputFolder('exports')}
              title="Open Exports Folder"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[#8B97B4]" />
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

        {/* Minimal Search & 3D/2D Filter */}
        <div className="px-4 py-2 border-b border-[#1A2130] bg-[#0D1119] flex items-center gap-2">
          <div className="flex-1 relative">
            <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search videos..."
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

        {/* Clean Visual Card Grid */}
        <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-4">
          {catalogError && (
            <div className="mb-3 p-2.5 rounded-md bg-[#251518] border border-[#532B30] text-[11px] text-[#FCA5A5]">
              {catalogError}
            </div>
          )}

          {!catalogLoading && filtered.length === 0 ? (
            <div className="py-14 text-center space-y-1.5">
              <Film className="w-7 h-7 text-[#475569] mx-auto" />
              <div className="text-xs font-medium text-[#CBD5E1]">
                {catalogEntries.length === 0 ? 'No saved videos yet' : 'No matching videos'}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {filtered.map((entry) => {
                const thumbSrc =
                  thumbnailsById[entry.id] ||
                  entry.thumbnailDataUrl ||
                  entry.thumbnailUrl ||
                  null;
                const cleanTitle = formatReadableTitle(entry.title);
                const canLoad = Boolean(entry.hasSavedCode);

                return (
                  <div
                    key={entry.id}
                    className="group rounded-lg bg-[#0B0E14] border border-[#1E2638] hover:border-[#38BDF8]/55 overflow-hidden flex flex-col transition-colors"
                  >
                    {/* Visual Thumbnail Preview */}
                    <button
                      type="button"
                      disabled={!canLoad}
                      onClick={() => canLoad && void loadCatalogScene(entry.id, activeTabBusy)}
                      title={canLoad ? `Open ${cleanTitle}` : cleanTitle}
                      className={`relative aspect-video w-full bg-[#06080D] overflow-hidden flex items-center justify-center ${
                        canLoad ? 'cursor-pointer' : 'cursor-default'
                      }`}
                    >
                      {thumbSrc ? (
                        <img
                          src={thumbSrc}
                          alt={cleanTitle}
                          className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200"
                        />
                      ) : (
                        <div className="flex flex-col items-center gap-1 text-[#475569]">
                          <Film className="w-7 h-7" />
                          <span className="text-[10px] font-mono uppercase">
                            {entry.engine === '3d-webgl' ? '3D WebGL' : '2D Canvas'}
                          </span>
                        </div>
                      )}

                      {/* Compact Corner Badges only */}
                      <div className="absolute top-2 left-2 flex items-center gap-1">
                        <span className="px-1.5 py-0.5 rounded bg-black/70 backdrop-blur-xs text-[10px] font-mono text-[#E2E8F0]">
                          {entry.engine === '3d-webgl' ? '3D' : '2D'} · {entry.durationSec}s
                        </span>
                      </div>

                      <div className="absolute top-2 right-2">
                        <span
                          className={`w-2 h-2 rounded-full inline-block ${
                            entry.status === 'draft' ? 'bg-[#60A5FA]' : 'bg-[#34D399]'
                          }`}
                          title={entry.status === 'draft' ? 'Saved' : 'Exported'}
                        />
                      </div>
                    </button>

                    {/* Clean Minimal Footer (1 Title Line + Tiny Actions) */}
                    <div className="px-2.5 py-2 flex items-center justify-between gap-2">
                      <span
                        className="text-[11.5px] font-medium text-[#E6ECF8] truncate"
                        title={cleanTitle}
                      >
                        {cleanTitle}
                      </span>

                      <div className="flex items-center gap-1 shrink-0">
                        {canLoad && (
                          <button
                            type="button"
                            onClick={() => void loadCatalogScene(entry.id, true)}
                            title="Open in New Tab"
                            aria-label={`Open ${cleanTitle} in New Tab`}
                            className="p-1 rounded text-[#8B97B4] hover:text-[#7DD3FC] hover:bg-[#172033] transition-colors cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void deleteCatalogEntry(entry.id)}
                          aria-label={`Delete ${cleanTitle}`}
                          title="Delete"
                          className="p-1 rounded text-[#64748B] hover:text-[#F87171] hover:bg-[#251518] transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

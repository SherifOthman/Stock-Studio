import React, { useMemo, useState } from 'react';
import { Check, Copy, Download, FileCode2 } from 'lucide-react';
import { triggerBlobDownload } from '../../adapters/renderAdapter';
import { Button } from '../../components/ui/shadcn/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/shadcn/dialog';
import { useStudioStore } from '../../store/useStudioStore';

function formatCompactSvg(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/>\s*</g, '>\n<');
}

export const RawSvgDialog: React.FC = () => {
  const open = useStudioStore((s) => s.rawSvgOpen);
  const setOpen = useStudioStore((s) => s.setRawSvgOpen);
  const doc = useStudioStore((s) => s.document);
  const layerCount = useStudioStore((s) => s.layers.length);
  const showToast = useStudioStore((s) => s.showToast);

  const [copied, setCopied] = useState(false);

  const formattedSvg = useMemo(() => (open ? formatCompactSvg(doc.svgString) : ''), [
    open,
    doc.svgString,
  ]);
  const byteLength = useMemo(() => new TextEncoder().encode(doc.svgString || '').length, [
    doc.svgString,
  ]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(doc.svgString);
      setCopied(true);
      showToast('Raw SVG copied to clipboard');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      showToast('Clipboard copy failed');
    }
  };

  const handleDownload = async () => {
    const safeName =
      doc.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'vectormotion-artwork';
    const blob = new Blob([doc.svgString], { type: 'image/svg+xml;charset=utf-8' });
    const res = await triggerBlobDownload(blob, `${safeName}.svg`);
    if (res.saved) {
      showToast(`Saved ${res.filename}`);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-3xl p-0 flex flex-col max-h-[82vh]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileCode2 className="w-4 h-4 text-[#60A5FA]" />
            <span>Raw SVG Source</span>
          </DialogTitle>
          <DialogDescription className="font-mono tabular-nums text-[11px]">
            {doc.name} · {doc.artboard.width}×{doc.artboard.height} · {layerCount} layer
            {layerCount === 1 ? '' : 's'} · {(byteLength / 1024).toFixed(1)} KB
          </DialogDescription>
        </DialogHeader>

        <div className="p-4 flex-1 min-h-0 flex flex-col">
          <textarea
            readOnly
            spellCheck={false}
            value={formattedSvg}
            aria-label="Raw SVG source code"
            className="w-full h-[46vh] rounded-lg border border-[#1F2636] bg-[#090C12] p-3 font-mono text-[11px] leading-relaxed text-[#CBD5E1] focus:outline-none focus:border-[#4F7CFF] resize-none studio-scroll select-text"
          />
        </div>

        <DialogFooter>
          <Button variant="secondary" size="sm" onClick={handleDownload}>
            <Download className="w-3.5 h-3.5" />
            Download .svg
          </Button>
          <Button variant="default" size="sm" onClick={() => void handleCopy()}>
            {copied ? (
              <Check className="w-3.5 h-3.5 text-[#BBF7D0]" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            {copied ? 'Copied' : 'Copy SVG'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

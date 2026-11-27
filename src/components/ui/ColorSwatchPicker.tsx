import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface HsvColor {
  h: number; // 0..360
  s: number; // 0..1
  v: number; // 0..1
}

const STUDIO_PRESET_SWATCHES = [
  '#F8FAFC',
  '#CBD5E1',
  '#64748B',
  '#0F172A',
  '#4F7CFF',
  '#38BDF8',
  '#10B981',
  '#F59E0B',
  '#FF6B4A',
  '#EF4444',
  '#EC4899',
  '#8B5CF6',
];

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    return {
      r: parseInt(clean[0] + clean[0], 16) || 0,
      g: parseInt(clean[1] + clean[1], 16) || 0,
      b: parseInt(clean[2] + clean[2], 16) || 0,
    };
  }
  if (clean.length === 6) {
    return {
      r: parseInt(clean.slice(0, 2), 16) || 0,
      g: parseInt(clean.slice(2, 4), 16) || 0,
      b: parseInt(clean.slice(4, 6), 16) || 0,
    };
  }
  return { r: 79, g: 124, b: 255 };
}

function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`.toUpperCase();
}

function rgbToHsv(r: number, g: number, b: number): HsvColor {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;

  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }

  const s = max === 0 ? 0 : d / max;
  const v = max;
  return { h, s, v };
}

function hsvToHex(h: number, s: number, v: number): string {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;

  if (h < 60) {
    r1 = c;
    g1 = x;
  } else if (h < 120) {
    r1 = x;
    g1 = c;
  } else if (h < 180) {
    g1 = c;
    b1 = x;
  } else if (h < 240) {
    g1 = x;
    b1 = c;
  } else if (h < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }

  return rgbToHex((r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255);
}

function hexToHsv(hex: string): HsvColor {
  const { r, g, b } = hexToRgb(hex);
  return rgbToHsv(r, g, b);
}

export interface ColorSwatchPickerProps {
  color: string;
  onChange: (fromHex: string, toHex: string) => void;
  compact?: boolean;
  label?: string;
}

/**
 * Custom dark-mode HSV color popover that stays mounted and open smoothly
 * during live SVG recoloring (fixes native <input type="color"> closing on re-render).
 */
export const ColorSwatchPicker: React.FC<ColorSwatchPickerProps> = ({
  color,
  onChange,
  compact = false,
  label,
}) => {
  const normalized = color.toUpperCase();
  const [open, setOpen] = useState(false);
  const [hsv, setHsv] = useState<HsvColor>(() => hexToHsv(normalized));
  const [hexDraft, setHexDraft] = useState(normalized);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const svBoxRef = useRef<HTMLDivElement>(null);
  const hueBarRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<'sv' | 'hue' | null>(null);

  // Track the most recently emitted color so rapid pointer moves always pass the exact live SVG color as `fromHex`
  const liveHexRef = useRef(normalized);
  useEffect(() => {
    liveHexRef.current = normalized;
    if (!draggingRef.current) {
      setHexDraft(normalized);
      const nextHsv = hexToHsv(normalized);
      // Preserve current hue when moving to pure gray/black/white so the hue handle doesn't jump to 0
      setHsv((prev) => ({
        h: nextHsv.s === 0 ? prev.h : nextHsv.h,
        s: nextHsv.s,
        v: nextHsv.v,
      }));
    }
  }, [normalized]);

  // Position popover clamped within viewport
  const updatePosition = () => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const popW = 228;
    const popH = 264;

    let left = rect.left - popW - 10;
    if (left < 12) {
      left = Math.min(window.innerWidth - popW - 12, rect.right + 10);
    }
    if (left < 12) {
      left = clamp(rect.left, 12, window.innerWidth - popW - 12);
    }

    let top = rect.top;
    if (top + popH > window.innerHeight - 12) {
      top = Math.max(12, window.innerHeight - popH - 12);
    }

    setPopoverPos({ top, left });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onScrollOrResize = () => updatePosition();
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open]);

  // Close on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        popoverRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const emitColor = (nextHex: string) => {
    const upper = nextHex.toUpperCase();
    setHexDraft(upper);
    if (upper === liveHexRef.current) return;
    const prevHex = liveHexRef.current;
    liveHexRef.current = upper;
    onChange(prevHex, upper);
  };

  const applySvFromClient = (clientX: number, clientY: number) => {
    const box = svBoxRef.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    const s = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const v = clamp(1 - (clientY - rect.top) / Math.max(1, rect.height), 0, 1);
    setHsv((prev) => {
      const next = { ...prev, s, v };
      emitColor(hsvToHex(next.h, next.s, next.v));
      return next;
    });
  };

  const applyHueFromClient = (clientX: number) => {
    const bar = hueBarRef.current;
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    const h = clamp(((clientX - rect.left) / Math.max(1, rect.width)) * 360, 0, 359.9);
    setHsv((prev) => {
      const next = { ...prev, h };
      emitColor(hsvToHex(next.h, next.s, next.v));
      return next;
    });
  };

  const handleSvPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    draggingRef.current = 'sv';
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    applySvFromClient(e.clientX, e.clientY);
  };

  const handleSvPointerMove = (e: React.PointerEvent) => {
    if (draggingRef.current !== 'sv') return;
    applySvFromClient(e.clientX, e.clientY);
  };

  const handleHuePointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    draggingRef.current = 'hue';
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    applyHueFromClient(e.clientX);
  };

  const handleHuePointerMove = (e: React.PointerEvent) => {
    if (draggingRef.current !== 'hue') return;
    applyHueFromClient(e.clientX);
  };

  const handlePointerEnd = () => {
    draggingRef.current = null;
  };

  const handleHexInputChange = (val: string) => {
    setHexDraft(val.toUpperCase());
    const cleaned = val.trim().startsWith('#') ? val.trim() : `#${val.trim()}`;
    if (/^#[0-9a-fA-F]{6}$/.test(cleaned)) {
      const upper = cleaned.toUpperCase();
      setHsv(hexToHsv(upper));
      emitColor(upper);
    }
  };

  const pureHueHex = hsvToHex(hsv.h, 1, 1);

  return (
    <>
      {compact ? (
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          className={`flex flex-col items-center gap-1 bg-[#151924] border rounded p-1 cursor-pointer transition-colors ${
            open ? 'border-[#4F7CFF]' : 'border-[#242B3D] hover:border-[#3A4769]'
          }`}
        >
          <span
            className="w-full h-5 rounded-xs border border-white/15"
            style={{ backgroundColor: normalized }}
          />
          {label && <span className="text-[10px] text-[#8B97B4] capitalize">{label}</span>}
        </button>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          className={`flex items-center gap-2 px-2 py-1.5 rounded-md border bg-[#151924] hover:border-[#3A4769] cursor-pointer transition-colors text-left ${
            open ? 'border-[#4F7CFF] bg-[#192136]' : 'border-[#242B3D]'
          }`}
        >
          <span
            className="w-4 h-4 rounded-xs border border-white/20 shrink-0 shadow-xs"
            style={{ backgroundColor: normalized }}
          />
          <span className="text-[11px] font-mono tabular-nums text-[#D5DDF0] truncate">
            {normalized}
          </span>
        </button>
      )}

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            style={{ top: popoverPos.top, left: popoverPos.left }}
            className="fixed z-[110] w-[228px] rounded-xl bg-[#131722] border border-[#2B3550] shadow-[0_18px_48px_rgba(0,0,0,0.75)] p-3 flex flex-col gap-2.5 select-none"
          >
            {/* 2D Saturation / Value Canvas */}
            <div
              ref={svBoxRef}
              onPointerDown={handleSvPointerDown}
              onPointerMove={handleSvPointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              style={{ backgroundColor: pureHueHex }}
              className="relative w-full h-32 rounded-md overflow-hidden cursor-crosshair border border-white/10"
            >
              <div
                className="absolute inset-0"
                style={{
                  background: 'linear-gradient(to right, #ffffff, rgba(255,255,255,0))',
                }}
              />
              <div
                className="absolute inset-0"
                style={{
                  background: 'linear-gradient(to top, #000000, rgba(0,0,0,0))',
                }}
              />
              <div
                style={{
                  left: `${hsv.s * 100}%`,
                  top: `${(1 - hsv.v) * 100}%`,
                }}
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.75)]"
              />
            </div>

            {/* Hue Spectrum Bar */}
            <div
              ref={hueBarRef}
              onPointerDown={handleHuePointerDown}
              onPointerMove={handleHuePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              style={{
                background:
                  'linear-gradient(to right, #FF0000 0%, #FFFF00 17%, #00FF00 33%, #00FFFF 50%, #0000FF 67%, #FF00FF 83%, #FF0000 100%)',
              }}
              className="relative w-full h-3 rounded-full cursor-ew-resize border border-white/15"
            >
              <div
                style={{ left: `${(hsv.h / 360) * 100}%` }}
                className="pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-white border border-[#0B0D12] shadow-sm"
              />
            </div>

            {/* Hex Input Row */}
            <div className="flex items-center gap-2">
              <span
                className="w-6 h-6 rounded border border-white/20 shrink-0"
                style={{ backgroundColor: normalized }}
              />
              <input
                type="text"
                value={hexDraft}
                maxLength={7}
                spellCheck={false}
                onChange={(e) => handleHexInputChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') setOpen(false);
                }}
                aria-label="Hex color code"
                className="flex-1 h-7 rounded-md bg-[#0B0E16] border border-[#242B3D] focus:border-[#4F7CFF] focus:outline-none px-2 font-mono text-xs text-[#E6ECF8] uppercase"
              />
            </div>

            {/* Studio Swatch Presets */}
            <div className="grid grid-cols-6 gap-1.5 pt-1 border-t border-[#202739]">
              {STUDIO_PRESET_SWATCHES.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  onClick={() => {
                    setHsv(hexToHsv(swatch));
                    emitColor(swatch);
                  }}
                  aria-label={`Select color ${swatch}`}
                  className={`h-5 rounded-xs border cursor-pointer transition-transform hover:scale-110 ${
                    normalized === swatch ? 'border-white ring-1 ring-[#4F7CFF]' : 'border-white/15'
                  }`}
                  style={{ backgroundColor: swatch }}
                />
              ))}
            </div>
          </div>,
          window.document.body
        )}
    </>
  );
};

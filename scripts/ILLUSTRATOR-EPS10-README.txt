VectorMotion Studio — 100% Opaque Native Illustrator EPS-10 Export Script
=============================================================================

File: scripts/illustrator-svg-to-eps10.jsx

What it does:
- Mirrors Illustrator's native manual File -> Save As -> Illustrator 10 EPS
  workflow cleanly with ZERO transparency-flattening hacks, ZERO clip-split
  background duplication, and ZERO XMP padding tricks.
- Unpacks top-level SVG groups into true editable top-level Illustrator Layers
  preserving exact semantic names and back-to-front Z-order.
- Enforces RGB color mode, snaps artboard coordinates to exact integers,
  expands stroked paths per-layer (`Live Outline Stroke` -> `expandStyle`),
  and outlines any stray live text frames.
- Clips ONLY individual overflowing items inside their owning layer strictly
  to exact artboard bounds (never wraps the whole document into one Clip Group)
  so `%%BoundingBox` lands strictly on the exact artboard dimensions.
- Runs a pre-export live DOM guard warning if an uncleaned legacy SVG contains
  live opacity < 100%, non-normal blend modes, transparent gradient stops, or
  rasters.
- Exports identical 100% opaque vectors:
  1. <name>.ai  (Illustrator CC, RGB, PDF-Compatible, Compressed — Adobe Stock)
  2. <name>.eps (Illustrator 10, PostScript Level 2, DeviceRGB, 8-bit Color
                 TIFF preview, Document Thumbnails ON, Use Artboards OFF)
  3. <name>.jpg (Optional Art-Optimized Q100 preview)
- Runs a binary-safe 4-gate post-export EPS verifier (parses the 30-byte DOS
  EPS binary header and seeks directly to the PostScript stream offset):
  1. Zero live or embedded rasters
  2. HasVisibleTransparency: False
  3. Exact %%BoundingBox within artboard bounds
  4. Fresh disk file size >= 500 KB (512,000 bytes)
- Writes a persistent `export_log.txt` in the output folder.

How to run in Adobe Illustrator:
1. Ensure your SVG passes VectorMotion Studio's 100% Opaque Stock Audit
   (0 FAIL blockers — no opacity < 1, blend modes, filters, or masks).
2. Open Adobe Illustrator.
3. Go to: File -> Scripts -> Other Script... (Ctrl+F12 on Windows).
4. Select `scripts/illustrator-svg-to-eps10.jsx`.
5. Choose Single SVG File or Batch Folder, select output folder & formats,
   and click Start Export.

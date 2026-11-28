VectorMotion Studio — Pro Multi-Layer Illustrator EPS-10 Export Script
==========================================================================

File: scripts/illustrator-svg-to-eps10.jsx

What it does:
- Unpacks SVG's default "Layer 1" into true top-level Illustrator Layers
  preserving exact clean names and back-to-front Z-order.
- Optionally Expands Appearance & Outlines Strokes on the export copy so
  Vecteezy & Shutterstock never reject live strokes.
- Verifies BOTH Artboard resolution (>= 15 MP for Adobe Stock) and drawn
  Artwork Bounding Box (>= 4 MP for Shutterstock).
- Exports BOTH:
  1. <name>.eps (Illustrator 10, RGB, Level 2 PostScript, Color TIFF preview)
  2. <name>.jpg (matching base filename, sRGB high-res JPEG preview)

How to run in Adobe Illustrator:
1. Open Adobe Illustrator.
2. (Optional) Open an exported .svg file if converting a single active file.
3. Go to: File -> Scripts -> Other Script... (Ctrl+F12 on Windows).
4. Select `scripts/illustrator-svg-to-eps10.jsx`.
5. Choose YES to export the active document, or NO to batch-convert a folder.

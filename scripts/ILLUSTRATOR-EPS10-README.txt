VectorMotion Studio — Adobe Illustrator EPS-10 Export Script
================================================================

File: scripts/illustrator-svg-to-eps10.jsx

What it does:
- Converts clean VectorMotion Studio .svg files into Commercial Stock EPS-10
  (Compatibility.ILLUSTRATOR10, RGB color space, Level 2 PostScript,
  Color TIFF preview, no embedded fonts or linked rasters).
- Checks artboard resolution (>= 15 MP recommended for Adobe Stock / Shutterstock).
- Optionally exports a matching high-res .jpg preview.

How to run in Adobe Illustrator:
1. Open Adobe Illustrator.
2. (Optional) Open an exported .svg file if you only want to convert that single file.
3. Go to: File -> Scripts -> Other Script... (Ctrl+F12 on Windows).
4. Select `scripts/illustrator-svg-to-eps10.jsx`.
5. Choose either:
   - YES to export the currently open document, OR
   - NO to select a folder of .svg files for batch conversion (saved to `<folder>/eps10_output/`).

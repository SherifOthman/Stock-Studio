#!/usr/bin/env node
/**
 * audit-eps10.mjs
 *
 * Deterministic multi-agency QA auditor for Illustrator 10 EPS exports
 * (Shutterstock, Freepik, Adobe Stock, Vecteezy, Magnific).
 *
 * Usage:
 *   node scripts/audit-eps10.mjs "<eps_folder>" [--svg-dir "<svg_folder>"] [--files a.eps,b.eps]
 */

import fs from 'node:fs';
import path from 'node:path';

const KB = 1024;
const MB = 1024 * 1024;
const MIN_WARN_BYTES = 512 * KB;
const MAX_FAIL_BYTES = 15 * MB;

function parseSvgViewBox(svgPath) {
  if (!svgPath || !fs.existsSync(svgPath)) return null;
  const xml = fs.readFileSync(svgPath, 'utf8');
  const m = xml.match(/<svg\b[^>]*\bviewBox\s*=\s*"([^"]+)"/i);
  if (!m) return null;
  const parts = m[1].trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return null;
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}

function parseBbox(text, prefix) {
  const re = new RegExp(`(?:^|\\r\\n|\\r|\\n)${prefix}\\s+(-?\\d+(?:\\.\\d+)?)\\s+(-?\\d+(?:\\.\\d+)?)\\s+(-?\\d+(?:\\.\\d+)?)\\s+(-?\\d+(?:\\.\\d+)?)`);
  const m = text.match(re);
  if (!m) return null;
  const llx = parseFloat(m[1]);
  const lly = parseFloat(m[2]);
  const urx = parseFloat(m[3]);
  const ury = parseFloat(m[4]);
  return { llx, lly, urx, ury, w: urx - llx, h: ury - lly };
}

function auditEpsFile(epsPath, svgDir) {
  const name = path.basename(epsPath);
  const buf = fs.readFileSync(epsPath);
  const sizeBytes = buf.length;
  const sizeKb = sizeBytes / KB;
  const sizeMb = sizeBytes / MB;

  const fails = [];
  const warns = [];

  // 1. Pure ASCII Header check
  const isDosEps = buf.length >= 4 && buf[0] === 0xc5 && buf[1] === 0xd0 && buf[2] === 0xd3 && buf[3] === 0xc6;
  const text = buf.toString('latin1');
  const hasPs3Header = text.startsWith('%!PS-Adobe-3.');
  if (isDosEps || !hasPs3Header) {
    fails.push(isDosEps ? 'BINARY_DOS_EPS_HEADER' : 'INVALID_PS_HEADER');
  }

  // 2. ZERO Embedded Rasters (strictly AFTER %%EndPageSetup and BEFORE %AI9_PrintingDataEnd or %%Trailer)
  let body = '';
  const endPageSetupIdx = text.indexOf('%%EndPageSetup');
  if (endPageSetupIdx !== -1) {
    const afterSetup = text.slice(endPageSetupIdx + '%%EndPageSetup'.length);
    const aiEndIdx = afterSetup.indexOf('%AI9_PrintingDataEnd');
    const trailerIdx = afterSetup.indexOf('%%Trailer');
    let endIdx = afterSetup.length;
    if (aiEndIdx !== -1 && trailerIdx !== -1) endIdx = Math.min(aiEndIdx, trailerIdx);
    else if (aiEndIdx !== -1) endIdx = aiEndIdx;
    else if (trailerIdx !== -1) endIdx = trailerIdx;
    body = afterSetup.slice(0, endIdx);
  } else {
    warns.push('NO_END_PAGE_SETUP');
    body = text;
  }

  const rasterHits = [];
  const beginBin = body.match(/%%BeginBinary:/g);
  if (beginBin) rasterHits.push(`%%BeginBinary:${beginBin.length}`);
  const agmFl = body.match(/Adobe_AGM_Image\/AGMIMG_fl/g);
  if (agmFl) rasterHits.push(`AGMIMG_fl:${agmFl.length}`);
  const imgOp = body.match(/(?:\r\n|\r|\n)img(?:\r\n|\r|\n)/g);
  if (imgOp) rasterHits.push(`img:${imgOp.length}`);
  const colorImg = body.match(/(?:^|[\s\r\n])colorimage(?:$|[\s\r\n])/g);
  if (colorImg) rasterHits.push(`colorimage:${colorImg.length}`);
  const imgMask = body.match(/(?:^|[\s\r\n])imagemask(?:$|[\s\r\n])/g);
  if (imgMask) rasterHits.push(`imagemask:${imgMask.length}`);

  if (rasterHits.length > 0) {
    fails.push(`RASTER_FOUND(${rasterHits.join(',')})`);
  }

  // 3. ZERO Visible Transparency
  if (/<xmpTPg:HasVisibleTransparency>\s*True\s*<\/xmpTPg:HasVisibleTransparency>/i.test(text)) {
    fails.push('HAS_TRANSPARENCY');
  }

  // 4. ZERO Live Fonts
  const fontLines = [...text.matchAll(/(?:^|\r\n|\r|\n)%%DocumentFonts:[ \t]*([^\r\n]*)/g)].map((m) => m[1].trim());
  const nonEmptyFonts = fontLines.filter((f) => f && f !== '(atend)');
  if (nonEmptyFonts.length > 0) {
    fails.push(`LIVE_FONT(${nonEmptyFonts.join(';')})`);
  }

  // 5. Color Mode (/DeviceRGB or rgb)
  const hasRgb = /\/DeviceRGB\b|\brgb\b/i.test(text);
  if (!hasRgb) {
    fails.push('NO_RGB_COLORSPACE');
  }

  // 6. File Size
  if (sizeBytes > MAX_FAIL_BYTES) {
    fails.push(`SIZE_OVER_15MB(${sizeMb.toFixed(2)}MB)`);
  } else if (sizeBytes < MIN_WARN_BYTES) {
    warns.push(`SIZE_UNDER_512KB(${sizeKb.toFixed(1)}KB)`);
  }

  // 7. BoundingBox Check
  const bbox = parseBbox(text, '%%BoundingBox:');
  const hiResBbox = parseBbox(text, '%%HiResBoundingBox:');
  const effBbox = hiResBbox || bbox;
  let bboxStr = effBbox ? `${effBbox.w.toFixed(1)}x${effBbox.h.toFixed(1)}` : 'N/A';

  if (svgDir) {
    const svgPath = path.join(svgDir, name.replace(/\.eps$/i, '.svg'));
    const vb = parseSvgViewBox(svgPath);
    if (vb && effBbox) {
      const dw = Math.abs(effBbox.w - vb.w);
      const dh = Math.abs(effBbox.h - vb.h);
      if (dw > 2 || dh > 2) {
        warns.push(`BBOX_DRIFT(${bboxStr} vs ${vb.w}x${vb.h})`);
      }
    }
  }

  return {
    name,
    status: fails.length === 0 ? 'PASS' : 'FAIL',
    sizeKb,
    sizeMb,
    rasters: rasterHits.length,
    transparency: /<xmpTPg:HasVisibleTransparency>\s*True\s*<\/xmpTPg:HasVisibleTransparency>/i.test(text),
    liveFonts: nonEmptyFonts.length > 0,
    hasRgb,
    bboxStr,
    fails,
    warns,
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: node scripts/audit-eps10.mjs <eps_folder> [--svg-dir <svg_folder>] [--files a.eps,b.eps]');
    process.exit(1);
  }

  const epsDir = path.resolve(args[0]);
  if (!fs.existsSync(epsDir) || !fs.statSync(epsDir).isDirectory()) {
    console.error(`EPS folder not found: ${epsDir}`);
    process.exit(1);
  }

  let svgDir = null;
  const svgDirIdx = args.indexOf('--svg-dir');
  if (svgDirIdx !== -1 && args[svgDirIdx + 1]) {
    svgDir = path.resolve(args[svgDirIdx + 1]);
  }

  let filterFiles = null;
  const filesIdx = args.indexOf('--files');
  if (filesIdx !== -1 && args[filesIdx + 1]) {
    filterFiles = new Set(args[filesIdx + 1].split(',').map((s) => s.trim()).filter(Boolean));
  }

  const epsFiles = fs
    .readdirSync(epsDir)
    .filter((f) => f.toLowerCase().endsWith('.eps') && (!filterFiles || filterFiles.has(f)))
    .sort();

  if (epsFiles.length === 0) {
    console.log('No matching .eps files found.');
    return;
  }

  const results = epsFiles.map((f) => auditEpsFile(path.join(epsDir, f), svgDir));

  // Console table
  const mdLines = [
    '# EPS-10 Multi-Agency QA Audit Report',
    '',
    `Folder: \`${epsDir}\``,
    `Scanned: ${results.length} file(s) | Passed: ${results.filter((r) => r.status === 'PASS').length} | Failed: ${results.filter((r) => r.status === 'FAIL').length}`,
    '',
    '| File | Status | Size | Rasters | Transparency | Live Fonts | RGB | BoundingBox | Issues |',
    '| --- | :---: | ---: | ---: | :---: | :---: | :---: | --- | --- |',
  ];

  console.log('\n=== EPS-10 Multi-Agency QA Audit ===');
  for (const r of results) {
    const sizeText = r.sizeMb >= 1 ? `${r.sizeMb.toFixed(2)} MB` : `${r.sizeKb.toFixed(0)} KB`;
    const issues = [...r.fails, ...r.warns].join('; ') || 'None';
    console.log(
      `[${r.status}] ${r.name} | ${sizeText} | Rasters=${r.rasters} | Trans=${r.transparency} | Fonts=${r.liveFonts} | RGB=${r.hasRgb} | BBox=${r.bboxStr} | ${issues}`
    );
    mdLines.push(
      `| \`${r.name}\` | **${r.status}** | ${sizeText} | ${r.rasters} | ${r.transparency ? 'YES' : 'NO'} | ${r.liveFonts ? 'YES' : 'NO'} | ${r.hasRgb ? 'YES' : 'NO'} | ${r.bboxStr} | ${issues} |`
    );
  }

  const reportPath = path.join(epsDir, 'audit_report.md');
  fs.writeFileSync(reportPath, mdLines.join('\n') + '\n', 'utf8');
  console.log(`\nSaved report: ${reportPath}`);

  const failCount = results.filter((r) => r.status === 'FAIL').length;
  if (failCount > 0) process.exitCode = 1;
}

main();

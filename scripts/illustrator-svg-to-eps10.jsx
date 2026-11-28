/*
 * VectorMotion Studio — Commercial Stock SVG to EPS-10 Converter (Adobe Illustrator ExtendScript)
 * Supports:
 *   1. Active open SVG document conversion (when an SVG is open and user chooses Active Document)
 *   2. Batch folder conversion (.svg -> .eps EPS-10 + optional 4K .jpg preview)
 */
#target illustrator

(function () {
  var MIN_MEGAPIXELS = 15.0;

  function getEps10Options() {
    var opts = new EPSSaveOptions();
    opts.compatibility = Compatibility.ILLUSTRATOR10;
    opts.cmykPostScript = false; // RGB for microstock EPS-10
    opts.postScript = EPSPostScriptLevelEnum.LEVEL2;
    opts.preview = EPSPreview.COLORTIFF;
    opts.embedAllFonts = false;
    opts.embedLinkedFiles = false;
    opts.includeDocumentThumbnails = true;
    return opts;
  }

  function getJpg4kOptions() {
    var jpg = new ExportOptionsJPEG();
    jpg.antiAliasing = true;
    jpg.artBoardClipping = true;
    jpg.qualitySetting = 95;
    jpg.horizontalScale = 100;
    jpg.verticalScale = 100;
    return jpg;
  }

  function checkArtboardMegapixels(doc) {
    var ab = doc.artboards[doc.artboards.getActiveArtboardIndex()];
    var rect = ab.artboardRect; // [left, top, right, bottom] in points
    var w = Math.abs(rect[2] - rect[0]);
    var h = Math.abs(rect[1] - rect[3]);
    var mp = (w * h) / 1000000.0;
    return { width: Math.round(w), height: Math.round(h), megapixels: mp };
  }

  function convertDocument(doc, outEpsFile, exportJpg, outJpgFile) {
    if (doc.documentColorSpace !== DocumentColorSpace.RGB) {
      app.executeMenuCommand('doc-color-rgb');
    }
    var stats = checkArtboardMegapixels(doc);
    doc.saveAs(outEpsFile, getEps10Options());
    if (exportJpg && outJpgFile) {
      doc.exportFile(outJpgFile, ExportType.JPEG, getJpg4kOptions());
    }
    return stats;
  }

  var hasOpenDoc = app.documents.length > 0;
  var useActive = false;
  if (hasOpenDoc) {
    useActive = confirm(
      'An open document ("' + app.activeDocument.name + '") was detected.\n\n' +
      'Click YES to export the active document as EPS-10.\n' +
      'Click NO to batch-convert a folder of .svg files.'
    );
  }

  if (useActive) {
    var doc = app.activeDocument;
    var defaultEps = new File(
      (doc.path ? doc.path.fsName : Folder.desktop.fsName) +
      '/' + doc.name.replace(/\.[^.]+$/, '') + '.eps'
    );
    var outEps = defaultEps.saveDlg('Save Commercial Stock EPS-10', 'EPS:*.eps');
    if (!outEps) return;

    var wantJpg = confirm('Also export a high-res JPEG preview alongside the EPS-10 file?');
    var outJpg = wantJpg ? new File(outEps.fsName.replace(/\.eps$/i, '.jpg')) : null;
    var stats = convertDocument(doc, outEps, wantJpg, outJpg);
    var warn = stats.megapixels < MIN_MEGAPIXELS
      ? '\nWARNING: Artboard is ' + stats.megapixels.toFixed(2) + ' MP (< ' + MIN_MEGAPIXELS + ' MP stock target).'
      : '\nArtboard OK: ' + stats.width + 'x' + stats.height + ' (' + stats.megapixels.toFixed(2) + ' MP).';
    alert('Exported EPS-10 successfully:\n' + outEps.fsName + warn);
    return;
  }

  var srcFolder = Folder.selectDialog('Select folder containing .svg files to convert to EPS-10');
  if (!srcFolder) return;

  var svgFiles = srcFolder.getFiles('*.svg');
  if (!svgFiles || svgFiles.length === 0) {
    alert('No .svg files found in:\n' + srcFolder.fsName);
    return;
  }

  var outFolder = new Folder(srcFolder.fsName + '/eps10_output');
  if (!outFolder.exists) outFolder.create();

  var batchJpg = confirm('Also export high-res JPEG previews for each SVG?');
  var converted = 0;
  var warnings = [];

  for (var i = 0; i < svgFiles.length; i++) {
    var f = svgFiles[i];
    if (!(f instanceof File)) continue;
    var opened = app.open(f);
    var baseName = f.name.replace(/\.svg$/i, '');
    var epsTarget = new File(outFolder.fsName + '/' + baseName + '.eps');
    var jpgTarget = batchJpg ? new File(outFolder.fsName + '/' + baseName + '.jpg') : null;
    var st = convertDocument(opened, epsTarget, batchJpg, jpgTarget);
    if (st.megapixels < MIN_MEGAPIXELS) {
      warnings.push(f.name + ': ' + st.megapixels.toFixed(2) + ' MP (< ' + MIN_MEGAPIXELS + ' MP)');
    }
    opened.close(SaveOptions.DONOTSAVECHANGES);
    converted++;
  }

  var msg = 'Batch EPS-10 complete! Converted ' + converted + ' file(s) to:\n' + outFolder.fsName;
  if (warnings.length > 0) {
    msg += '\n\nArtboard MP Warnings:\n- ' + warnings.join('\n- ');
  }
  alert(msg);
})();

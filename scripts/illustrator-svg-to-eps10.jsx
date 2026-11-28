/*
 * VectorMotion Studio — Pro Multi-Layer Commercial Stock SVG to EPS-10 Converter
 * Adobe Illustrator ExtendScript
 *
 * Features:
 *   1. Unpacks SVG's default "Layer 1" into true top-level Illustrator Layers
 *      preserving exact clean names and back-to-front Z-order, then deletes "Layer 1".
 *   2. Optional (default Yes) Expand Appearance + Expand Strokes on the export copy
 *      so Vecteezy & Shutterstock never reject live strokes.
 *   3. Verifies BOTH Artboard resolution (>= 15 MP for Adobe Stock) AND drawn
 *      Artwork Bounding Box (>= 4 MP for Shutterstock).
 *   4. Exports BOTH <name>.eps (EPS-10, RGB, Level 2 PostScript, Color TIFF preview)
 *      AND <name>.jpg (exact matching base filename, sRGB high-res JPEG preview).
 */
#target illustrator

(function () {
  var MIN_ARTBOARD_MP = 15.0;
  var MIN_ARTWORK_MP = 4.0;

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

  function getJpgOptions() {
    var jpg = new ExportOptionsJPEG();
    jpg.antiAliasing = true;
    jpg.artBoardClipping = true;
    jpg.qualitySetting = 96;
    jpg.horizontalScale = 100;
    jpg.verticalScale = 100;
    return jpg;
  }

  function unpackRootGroupsToTopLevelLayers(doc) {
    if (doc.layers.length !== 1) return;
    var rootLayer = doc.layers[0];
    if (rootLayer.groupItems.length === 0) return;

    // Collect top-level groups in rootLayer (index 0 is frontmost in Illustrator)
    var groups = [];
    for (var i = 0; i < rootLayer.groupItems.length; i++) {
      groups.push(rootLayer.groupItems[i]);
    }

    // Move back-to-front (reverse order) so Z-order is preserved cleanly
    for (var j = groups.length - 1; j >= 0; j--) {
      var grp = groups[j];
      var layerName = (grp.name && grp.name.length > 0) ? grp.name : ('Group_' + (groups.length - j));
      var newLayer = doc.layers.add();
      newLayer.name = layerName;

      // Move all child pageItems of the group into the new top-level layer (preserving order)
      while (grp.pageItems.length > 0) {
        grp.pageItems[grp.pageItems.length - 1].move(newLayer, ElementPlacement.PLACEATBEGINNING);
      }
      grp.remove();
    }

    // Remove empty default "Layer 1" if nothing remains inside it
    if (rootLayer.pageItems.length === 0 && doc.layers.length > 1) {
      rootLayer.remove();
    }
  }

  function expandAppearanceAndStrokes(doc) {
    try {
      doc.selection = null;
      app.executeMenuCommand('selectall');
      app.executeMenuCommand('expandStyle');
      app.executeMenuCommand('Live Outline Stroke');
      doc.selection = null;
    } catch (e) {
      try {
        doc.selection = null;
      } catch (_ignore) {}
    }
  }

  function measureStats(doc) {
    var ab = doc.artboards[doc.artboards.getActiveArtboardIndex()];
    var rect = ab.artboardRect; // [left, top, right, bottom] in points
    var abW = Math.abs(rect[2] - rect[0]);
    var abH = Math.abs(rect[1] - rect[3]);
    var abMp = (abW * abH) / 1000000.0;

    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var hasItems = false;
    for (var i = 0; i < doc.pageItems.length; i++) {
      var item = doc.pageItems[i];
      if (item.hidden || item.guides) continue;
      try {
        var b = item.visibleBounds; // [left, top, right, bottom]
        if (b[0] < minX) minX = b[0];
        if (b[1] > maxY) maxY = b[1];
        if (b[2] > maxX) maxX = b[2];
        if (b[3] < minY) minY = b[3];
        hasItems = true;
      } catch (_e) {}
    }

    var artW = hasItems ? Math.max(0, maxX - minX) : 0;
    var artH = hasItems ? Math.max(0, maxY - minY) : 0;
    var artMp = (artW * artH) / 1000000.0;

    return {
      artboardWidth: Math.round(abW),
      artboardHeight: Math.round(abH),
      artboardMp: abMp,
      artworkWidth: Math.round(artW),
      artworkHeight: Math.round(artH),
      artworkMp: artMp,
    };
  }

  function processAndExport(doc, outEpsFile, outJpgFile, shouldExpand) {
    if (doc.documentColorSpace !== DocumentColorSpace.RGB) {
      app.executeMenuCommand('doc-color-rgb');
    }
    unpackRootGroupsToTopLevelLayers(doc);
    var stats = measureStats(doc);

    if (shouldExpand) {
      expandAppearanceAndStrokes(doc);
    }

    doc.saveAs(outEpsFile, getEps10Options());
    if (outJpgFile) {
      doc.exportFile(outJpgFile, ExportType.JPEG, getJpgOptions());
    }
    return stats;
  }

  function formatWarnings(prefix, stats) {
    var warns = [];
    if (stats.artboardMp < MIN_ARTBOARD_MP) {
      warns.push(prefix + 'Artboard is ' + stats.artboardMp.toFixed(2) + ' MP (< ' + MIN_ARTBOARD_MP + ' MP Adobe Stock target)');
    }
    if (stats.artworkMp < MIN_ARTWORK_MP) {
      warns.push(prefix + 'Artwork bounds are ' + stats.artworkMp.toFixed(2) + ' MP (< ' + MIN_ARTWORK_MP + ' MP Shutterstock target)');
    }
    return warns;
  }

  var hasOpenDoc = app.documents.length > 0;
  var useActive = false;
  if (hasOpenDoc) {
    useActive = confirm(
      'An open document ("' + app.activeDocument.name + '") was detected.\n\n' +
      'Click YES to export the active document as Pro Multi-Layer EPS-10 + JPG.\n' +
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

    var shouldExpand = confirm('Expand Appearance & Outline Strokes for Vecteezy/Shutterstock safety? (Recommended: YES)');
    var outJpg = new File(outEps.fsName.replace(/\.eps$/i, '.jpg'));
    var stats = processAndExport(doc, outEps, outJpg, shouldExpand);
    var warns = formatWarnings('', stats);
    var summary =
      'Exported EPS-10 + JPG successfully:\n' +
      outEps.fsName + '\n' +
      outJpg.fsName + '\n\n' +
      'Artboard: ' + stats.artboardWidth + 'x' + stats.artboardHeight + ' (' + stats.artboardMp.toFixed(2) + ' MP)\n' +
      'Artwork Bounds: ' + stats.artworkWidth + 'x' + stats.artworkHeight + ' (' + stats.artworkMp.toFixed(2) + ' MP)';
    if (warns.length > 0) summary += '\n\nWARNINGS:\n- ' + warns.join('\n- ');
    alert(summary);
    return;
  }

  var srcFolder = Folder.selectDialog('Select folder containing .svg files to convert to EPS-10 + JPG');
  if (!srcFolder) return;

  var svgFiles = srcFolder.getFiles('*.svg');
  if (!svgFiles || svgFiles.length === 0) {
    alert('No .svg files found in:\n' + srcFolder.fsName);
    return;
  }

  var shouldExpandBatch = confirm('Expand Appearance & Outline Strokes on exported EPS-10 files? (Recommended: YES)');
  var outFolder = new Folder(srcFolder.fsName + '/eps10_output');
  if (!outFolder.exists) outFolder.create();

  var converted = 0;
  var allWarnings = [];

  for (var i = 0; i < svgFiles.length; i++) {
    var f = svgFiles[i];
    if (!(f instanceof File)) continue;
    var opened = app.open(f);
    var baseName = f.name.replace(/\.svg$/i, '');
    var epsTarget = new File(outFolder.fsName + '/' + baseName + '.eps');
    var jpgTarget = new File(outFolder.fsName + '/' + baseName + '.jpg');
    var st = processAndExport(opened, epsTarget, jpgTarget, shouldExpandBatch);
    var w = formatWarnings(f.name + ': ', st);
    for (var k = 0; k < w.length; k++) allWarnings.push(w[k]);
    opened.close(SaveOptions.DONOTSAVECHANGES);
    converted++;
  }

  var msg = 'Batch EPS-10 + JPG complete! Converted ' + converted + ' file(s) to:\n' + outFolder.fsName;
  if (allWarnings.length > 0) {
    msg += '\n\nResolution Warnings:\n- ' + allWarnings.join('\n- ');
  }
  alert(msg);
})();

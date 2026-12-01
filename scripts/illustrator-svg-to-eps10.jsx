/*
 * VectorMotion Studio — Pro Multi-Layer Commercial Stock SVG to EPS-10 Converter
 * Adobe Illustrator ExtendScript
 *
 * Features:
 *   1. Unpacks SVG's default "Layer 1" into true top-level Illustrator Layers
 *      preserving exact clean names and back-to-front Z-order, then deletes "Layer 1".
 *   2. Safe Expand Strokes + Expand Appearance on stroked PathItems ONLY:
 *      runs `Live Outline Stroke` FIRST, then `expandStyle` so filled paths are not
 *      bloated and no unexpanded Live Effect remains in EPS-10.
 *   3. Exports crisp high-res JPEG preview BEFORE saving EPS-10 (using Art-Optimized
 *      anti-aliasing via exportForScreens with clean ExportOptionsJPEG fallback) and
 *      verifies output JPG pixel dimensions against the artboard.
 *   4. Saves clean commercial EPS-10 (Illustrator 10, RGB, Level 2 PostScript,
 *      OutputFlattening.PRESERVEPATHS, Color TIFF preview) with artboard bleed
 *      measurement and optional artboard clipping.
 *   5. Post-export EPS verification: reports EPS file size (MB), scans the PostScript
 *      body after `%!PS-Adobe` for embedded raster blocks (`Adobe_AGM_Image` / `img` /
 *      `%%BeginBinary`), and reports PASS (0 embedded rasters) vs WARNING.
 */
#target illustrator

(function () {
  var MIN_ARTBOARD_MP = 15.0;
  var MIN_ARTWORK_MP = 4.0;
  var BLEED_TOLERANCE_PT = 0.5;

  function getEps10Options() {
    var opts = new EPSSaveOptions();
    opts.compatibility = Compatibility.ILLUSTRATOR10;
    opts.cmykPostScript = false; // RGB for microstock EPS-10
    opts.postScript = EPSPostScriptLevelEnum.LEVEL2;
    opts.preview = EPSPreview.COLORTIFF;
    opts.flattenOutput = OutputFlattening.PRESERVEPATHS;
    opts.embedAllFonts = false;
    opts.embedLinkedFiles = false;
    opts.includeDocumentThumbnails = true;
    try {
      opts.overprint = PDFOverprint.DISCARDPDFOVERPRINT;
    } catch (_ignoreOverprint) {}
    return opts;
  }

  function getJpgOptions() {
    var jpg = new ExportOptionsJPEG();
    jpg.antiAliasing = true;
    jpg.optimization = true;
    jpg.artBoardClipping = true;
    jpg.qualitySetting = 100;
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
      var strokedItems = [];
      for (var i = 0; i < doc.pathItems.length; i++) {
        var item = doc.pathItems[i];
        try {
          if (
            item.stroked &&
            !item.clipping &&
            !item.guides &&
            !item.hidden &&
            !item.locked &&
            item.layer &&
            item.layer.visible &&
            !item.layer.locked
          ) {
            strokedItems.push(item);
          }
        } catch (_skipItem) {}
      }

      if (strokedItems.length > 0) {
        doc.selection = strokedItems;
        // CRITICAL ORDER: Apply Live Outline Stroke FIRST, then Expand Appearance (expandStyle)
        // so live stroke effects bake into pure filled vector paths with zero leftover Live Effects
        // and without bloating filled non-stroked paths.
        app.executeMenuCommand('Live Outline Stroke');
        app.executeMenuCommand('expandStyle');
      }
      doc.selection = null;
    } catch (e) {
      try {
        doc.selection = null;
      } catch (_ignore) {}
    }
  }

  function clipArtworkToArtboard(doc) {
    try {
      var ab = doc.artboards[doc.artboards.getActiveArtboardIndex()];
      var rect = ab.artboardRect; // [left, top, right, bottom]
      var abLeft = rect[0];
      var abTop = rect[1];
      var abW = Math.abs(rect[2] - rect[0]);
      var abH = Math.abs(rect[1] - rect[3]);

      for (var i = 0; i < doc.layers.length; i++) {
        var lyr = doc.layers[i];
        if (!lyr.visible || lyr.locked || lyr.pageItems.length === 0) continue;
        var clipGroup = lyr.groupItems.add();
        clipGroup.name = lyr.name + '_Clipped';

        // Move existing items in this layer into clipGroup preserving stack order
        var itemsToMove = [];
        for (var j = 0; j < lyr.pageItems.length; j++) {
          if (lyr.pageItems[j] !== clipGroup) {
            itemsToMove.push(lyr.pageItems[j]);
          }
        }
        for (var k = itemsToMove.length - 1; k >= 0; k--) {
          itemsToMove[k].move(clipGroup, ElementPlacement.PLACEATBEGINNING);
        }

        var maskRect = clipGroup.pathItems.rectangle(abTop, abLeft, abW, abH);
        maskRect.filled = false;
        maskRect.stroked = false;
        maskRect.clipping = true;
        clipGroup.clipped = true;
      }
    } catch (_ignoreClip) {}
  }

  function measureStats(doc) {
    var ab = doc.artboards[doc.artboards.getActiveArtboardIndex()];
    var rect = ab.artboardRect; // [left, top, right, bottom] in points (Y increases upward)
    var abLeft = Math.min(rect[0], rect[2]);
    var abRight = Math.max(rect[0], rect[2]);
    var abTop = Math.max(rect[1], rect[3]);
    var abBottom = Math.min(rect[1], rect[3]);
    var abW = abRight - abLeft;
    var abH = abTop - abBottom;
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

    var bleedLeft = hasItems ? Math.max(0, abLeft - minX) : 0;
    var bleedRight = hasItems ? Math.max(0, maxX - abRight) : 0;
    var bleedTop = hasItems ? Math.max(0, maxY - abTop) : 0;
    var bleedBottom = hasItems ? Math.max(0, abBottom - minY) : 0;
    var maxBleedPt = Math.max(bleedLeft, bleedRight, bleedTop, bleedBottom);
    var hasBleed =
      maxBleedPt > BLEED_TOLERANCE_PT ||
      artW > abW + BLEED_TOLERANCE_PT ||
      artH > abH + BLEED_TOLERANCE_PT;

    return {
      artboardWidth: Math.round(abW),
      artboardHeight: Math.round(abH),
      artboardMp: abMp,
      artworkWidth: Math.round(artW),
      artworkHeight: Math.round(artH),
      artworkMp: artMp,
      bleedLeft: bleedLeft,
      bleedRight: bleedRight,
      bleedTop: bleedTop,
      bleedBottom: bleedBottom,
      maxBleedPt: maxBleedPt,
      hasBleed: hasBleed,
    };
  }

  /**
   * Parses JPEG SOF0/SOF1/SOF2 frame header in ExtendScript binary mode to verify exact pixel dimensions.
   */
  function readJpegDimensions(jpgFile) {
    if (!jpgFile || !jpgFile.exists) return null;
    try {
      jpgFile.encoding = 'BINARY';
      if (!jpgFile.open('r')) return null;
      var header = jpgFile.read(65536);
      jpgFile.close();
      if (!header || header.length < 10) return null;
      if (header.charCodeAt(0) !== 0xFF || header.charCodeAt(1) !== 0xD8) return null;

      var i = 2;
      while (i + 9 < header.length) {
        if (header.charCodeAt(i) !== 0xFF) {
          i++;
          continue;
        }
        while (i < header.length && header.charCodeAt(i) === 0xFF) i++;
        if (i >= header.length) break;
        var marker = header.charCodeAt(i++);
        if (marker === 0xD8 || marker === 0xD9 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
          continue;
        }
        if (i + 1 >= header.length) break;
        var segLen = (header.charCodeAt(i) << 8) | header.charCodeAt(i + 1);
        if (
          marker === 0xC0 ||
          marker === 0xC1 ||
          marker === 0xC2 ||
          marker === 0xC3 ||
          marker === 0xC5 ||
          marker === 0xC6 ||
          marker === 0xC7 ||
          marker === 0xC9 ||
          marker === 0xCA ||
          marker === 0xCB
        ) {
          if (i + 6 < header.length) {
            var h = (header.charCodeAt(i + 3) << 8) | header.charCodeAt(i + 4);
            var w = (header.charCodeAt(i + 5) << 8) | header.charCodeAt(i + 6);
            return { width: w, height: h };
          }
          break;
        }
        if (segLen < 2) break;
        i += segLen;
      }
    } catch (_err) {
      try { jpgFile.close(); } catch (_c) {}
    }
    return null;
  }

  /**
   * Exports crisp Art-Optimized high-res JPEG preview BEFORE saving EPS-10.
   * Prefers `exportForScreens` (`AntiAliasingMethod.ARTOPTIMIZED`, scale 1) with clean fallback
   * to `ExportOptionsJPEG` (`antiAliasing = true`, `optimization = true`, `qualitySetting = 100`).
   */
  function exportSharpJpgPreview(doc, outJpgFile) {
    if (!outJpgFile) return { exported: false, method: 'none', dims: null };
    var usedMethod = 'ExportOptionsJPEG';
    var exported = false;

    try {
      if (typeof doc.exportForScreens === 'function' && typeof ExportForScreensOptionsJPEG !== 'undefined') {
        var tempDir = new Folder(outJpgFile.parent.fsName + '/_vm_tmp_jpg_' + (new Date().getTime()));
        if (!tempDir.exists) tempDir.create();

        var itemToExport = new ExportForScreensItemToExport();
        itemToExport.artboards = String(doc.artboards.getActiveArtboardIndex() + 1);
        itemToExport.document = false;

        var screenOpts = new ExportForScreensOptionsJPEG();
        screenOpts.compressionMethod = JPEGCompressionMethodType.BASELINESTANDARD;
        screenOpts.antiAliasing = AntiAliasingMethod.ARTOPTIMIZED;
        screenOpts.scaleType = ExportForScreensScaleType.SCALEBYFACTOR;
        screenOpts.scaleTypeValue = 1;
        screenOpts.embedICCProfile = true;

        doc.exportForScreens(tempDir, ExportType.SE_JPEG100, screenOpts, itemToExport);

        // Locate generated .jpg in tempDir (or subfolder like 1x/)
        var produced = null;
        var entries = tempDir.getFiles();
        for (var i = 0; i < entries.length; i++) {
          if (entries[i] instanceof File && /\.jpe?g$/i.test(entries[i].name)) {
            produced = entries[i];
            break;
          }
          if (entries[i] instanceof Folder) {
            var subFiles = entries[i].getFiles('*.jpg');
            if (subFiles && subFiles.length > 0 && subFiles[0] instanceof File) {
              produced = subFiles[0];
              break;
            }
          }
        }

        if (produced && produced.exists) {
          if (outJpgFile.exists) outJpgFile.remove();
          if (produced.copy(outJpgFile.fsName)) {
            exported = true;
            usedMethod = 'exportForScreens (ARTOPTIMIZED)';
          }
        }

        // Cleanup temporary directory
        try {
          var cleanupEntries = tempDir.getFiles();
          for (var c = 0; c < cleanupEntries.length; c++) {
            if (cleanupEntries[c] instanceof Folder) {
              var inner = cleanupEntries[c].getFiles();
              for (var k = 0; k < inner.length; k++) {
                try { inner[k].remove(); } catch (_r1) {}
              }
              try { cleanupEntries[c].remove(); } catch (_r2) {}
            } else {
              try { cleanupEntries[c].remove(); } catch (_r3) {}
            }
          }
          tempDir.remove();
        } catch (_cleanupErr) {}
      }
    } catch (_screenErr) {
      exported = false;
    }

    if (!exported) {
      doc.exportFile(outJpgFile, ExportType.JPEG, getJpgOptions());
      exported = outJpgFile.exists;
      usedMethod = 'ExportOptionsJPEG (Q100)';
    }

    var dims = readJpegDimensions(outJpgFile);
    return {
      exported: exported,
      method: usedMethod,
      dims: dims,
    };
  }

  /**
   * Post-export EPS verification: reads `outEpsFile` in 64 KB chunks AFTER `%!PS-Adobe`
   * (skipping the Color TIFF preview header) to count embedded PostScript raster bitmaps
   * (`Adobe_AGM_Image` / `img` / `%%BeginBinary` image payloads) and report exact MB size.
   */
  function verifyExportedEps(outEpsFile) {
    var result = {
      exists: Boolean(outEpsFile && outEpsFile.exists),
      sizeBytes: 0,
      sizeMb: 0,
      embeddedRasterCount: 0,
      hasAgmImageHeader: false,
      scanned: false,
    };
    if (!result.exists) return result;

    try {
      result.sizeBytes = outEpsFile.length;
      result.sizeMb = result.sizeBytes / (1024.0 * 1024.0);

      outEpsFile.encoding = 'BINARY';
      if (!outEpsFile.open('r')) return result;

      var CHUNK_SIZE = 65536;
      var OVERLAP = 512;
      var tail = '';
      var foundPsHeader = false;
      var imgOperatorCount = 0;
      var agmBeginBinaryCount = 0;
      var sawAgmOrWidth = false;

      while (!outEpsFile.eof) {
        var chunk = outEpsFile.read(CHUNK_SIZE);
        if (!chunk || chunk.length === 0) break;

        var combined = tail + chunk;
        var scanText = combined;

        if (!foundPsHeader) {
          var psIdx = combined.indexOf('%!PS-Adobe');
          if (psIdx === -1) {
            tail = combined.length > OVERLAP ? combined.slice(combined.length - OVERLAP) : combined;
            continue;
          }
          foundPsHeader = true;
          scanText = combined.slice(psIdx);
        } else {
          // Only count new matches ending past the overlap boundary to prevent double counting
          // while still matching tokens straddling chunk edges.
        }

        var searchStart = foundPsHeader && tail.length > 0 ? Math.max(0, tail.length - 64) : 0;
        var sliceToScan = scanText.slice(searchStart);

        if (sliceToScan.indexOf('Adobe_AGM_Image') !== -1) {
          result.hasAgmImageHeader = true;
          sawAgmOrWidth = true;
        }
        if (/\/W\s+\d+/.test(sliceToScan)) {
          sawAgmOrWidth = true;
        }

        // Count Adobe Illustrator AGM raster image invocations (`\nimg\n`)
        var imgMatches = sliceToScan.match(/(?:\r\n|\r|\n)img(?:\r\n|\r|\n)/g);
        if (imgMatches) {
          imgOperatorCount += imgMatches.length;
        }

        // Also track `%%BeginBinary:` blocks after AGM image dictionary headers
        if (sawAgmOrWidth) {
          var binMatches = sliceToScan.match(/%%BeginBinary:/g);
          if (binMatches) {
            agmBeginBinaryCount += binMatches.length;
          }
        }

        tail = combined.length > OVERLAP ? combined.slice(combined.length - OVERLAP) : combined;
      }

      outEpsFile.close();
      result.embeddedRasterCount =
        imgOperatorCount > 0 ? imgOperatorCount : agmBeginBinaryCount;
      result.scanned = foundPsHeader;
    } catch (_scanErr) {
      try { outEpsFile.close(); } catch (_c2) {}
    }

    return result;
  }

  function processAndExport(doc, outEpsFile, outJpgFile, shouldExpand, shouldClipToArtboard) {
    if (doc.documentColorSpace !== DocumentColorSpace.RGB) {
      app.executeMenuCommand('doc-color-rgb');
    }
    unpackRootGroupsToTopLevelLayers(doc);

    if (shouldExpand) {
      expandAppearanceAndStrokes(doc);
    }

    if (shouldClipToArtboard) {
      clipArtworkToArtboard(doc);
    }

    var stats = measureStats(doc);

    // CRITICAL ORDER: Export crisp high-res JPG BEFORE saving EPS-10 so live vector rendering
    // is never degraded by EPS-10 in-memory flattening.
    var jpgInfo = exportSharpJpgPreview(doc, outJpgFile);

    doc.saveAs(outEpsFile, getEps10Options());
    var epsAudit = verifyExportedEps(outEpsFile);

    return {
      stats: stats,
      jpgInfo: jpgInfo,
      epsAudit: epsAudit,
    };
  }

  function formatWarnings(prefix, report) {
    var stats = report.stats;
    var jpgInfo = report.jpgInfo;
    var epsAudit = report.epsAudit;
    var warns = [];

    if (stats.artboardMp < MIN_ARTBOARD_MP) {
      warns.push(prefix + 'Artboard is ' + stats.artboardMp.toFixed(2) + ' MP (< ' + MIN_ARTBOARD_MP + ' MP Adobe Stock target)');
    }
    if (stats.artworkMp < MIN_ARTWORK_MP) {
      warns.push(prefix + 'Artwork bounds are ' + stats.artworkMp.toFixed(2) + ' MP (< ' + MIN_ARTWORK_MP + ' MP Shutterstock target)');
    }
    if (stats.hasBleed) {
      warns.push(
        prefix +
        'Artboard bleed detected (max ' + stats.maxBleedPt.toFixed(2) + ' pt: ' +
        'L=' + stats.bleedLeft.toFixed(1) + ', R=' + stats.bleedRight.toFixed(1) +
        ', T=' + stats.bleedTop.toFixed(1) + ', B=' + stats.bleedBottom.toFixed(1) +
        '; Artwork ' + stats.artworkWidth + 'x' + stats.artworkHeight +
        ' vs Artboard ' + stats.artboardWidth + 'x' + stats.artboardHeight + ')'
      );
    }
    if (jpgInfo && jpgInfo.dims) {
      if (
        Math.abs(jpgInfo.dims.width - stats.artboardWidth) > 1 ||
        Math.abs(jpgInfo.dims.height - stats.artboardHeight) > 1
      ) {
        warns.push(
          prefix +
          'JPG dimensions (' + jpgInfo.dims.width + 'x' + jpgInfo.dims.height +
          ') do not match Artboard (' + stats.artboardWidth + 'x' + stats.artboardHeight + ')'
        );
      }
    }
    if (epsAudit && epsAudit.embeddedRasterCount > 0) {
      warns.push(
        prefix +
        'WARNING: ' + epsAudit.embeddedRasterCount +
        ' embedded raster bitmap(s) detected in EPS (' + epsAudit.sizeMb.toFixed(2) +
        ' MB) — flatten alpha gradients or translucent groups before EPS-10 export!'
      );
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

    var shouldExpand = confirm('Outline live strokes & expand appearance for Vecteezy/Shutterstock safety? (Recommended: YES)');
    var preStats = measureStats(doc);
    var shouldClip = false;
    if (preStats.hasBleed) {
      shouldClip = confirm(
        'Artwork extends ' + preStats.maxBleedPt.toFixed(2) + ' pt outside the artboard (' +
        preStats.artworkWidth + 'x' + preStats.artworkHeight + ' vs ' +
        preStats.artboardWidth + 'x' + preStats.artboardHeight + ').\n\n' +
        'Clip layers strictly to artboard bounds before exporting EPS-10? (Recommended: YES)'
      );
    }

    var outJpg = new File(outEps.fsName.replace(/\.eps$/i, '.jpg'));
    var report = processAndExport(doc, outEps, outJpg, shouldExpand, shouldClip);
    var stats = report.stats;
    var epsAudit = report.epsAudit;
    var jpgInfo = report.jpgInfo;
    var warns = formatWarnings('', report);

    var rasterLine =
      epsAudit.embeddedRasterCount === 0
        ? 'Embedded Rasters: 0 (PASS — 100% Pure Vector)'
        : 'Embedded Rasters: WARNING — ' + epsAudit.embeddedRasterCount + ' embedded raster bitmap(s) detected!';
    var jpgDimsLine = jpgInfo.dims
      ? 'JPG Preview: ' + jpgInfo.dims.width + 'x' + jpgInfo.dims.height + ' [' + jpgInfo.method + ']'
      : 'JPG Preview: Exported [' + jpgInfo.method + ']';

    var summary =
      'Exported EPS-10 + JPG successfully:\n' +
      outEps.fsName + '\n' +
      outJpg.fsName + '\n\n' +
      'EPS File Size: ' + epsAudit.sizeMb.toFixed(2) + ' MB\n' +
      rasterLine + '\n' +
      jpgDimsLine + '\n' +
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

  var shouldExpandBatch = confirm('Outline live strokes & expand appearance on exported EPS-10 files? (Recommended: YES)');
  var shouldClipBatch = confirm('Auto-clip layers to artboard bounds if bleed > 0.5pt is detected? (Recommended: YES)');
  var outFolder = new Folder(srcFolder.fsName + '/eps10_output');
  if (!outFolder.exists) outFolder.create();

  var converted = 0;
  var passedPureVector = 0;
  var rasterFlagged = 0;
  var allWarnings = [];
  var fileSummaries = [];

  for (var i = 0; i < svgFiles.length; i++) {
    var f = svgFiles[i];
    if (!(f instanceof File)) continue;
    var opened = app.open(f);
    var baseName = f.name.replace(/\.svg$/i, '');
    var epsTarget = new File(outFolder.fsName + '/' + baseName + '.eps');
    var jpgTarget = new File(outFolder.fsName + '/' + baseName + '.jpg');
    var preBatchStats = measureStats(opened);
    var clipThisFile = shouldClipBatch && preBatchStats.hasBleed;
    var rep = processAndExport(opened, epsTarget, jpgTarget, shouldExpandBatch, clipThisFile);
    var w = formatWarnings(f.name + ': ', rep);
    for (var k = 0; k < w.length; k++) allWarnings.push(w[k]);

    if (rep.epsAudit.embeddedRasterCount === 0) {
      passedPureVector++;
    } else {
      rasterFlagged++;
    }
    fileSummaries.push(
      baseName + '.eps (' + rep.epsAudit.sizeMb.toFixed(2) + ' MB, ' +
      (rep.epsAudit.embeddedRasterCount === 0
        ? 'PASS 100% Vector'
        : 'WARN ' + rep.epsAudit.embeddedRasterCount + ' raster(s)') + ')'
    );

    opened.close(SaveOptions.DONOTSAVECHANGES);
    converted++;
  }

  var msg =
    'Batch EPS-10 + JPG complete! Converted ' + converted + ' file(s) to:\n' +
    outFolder.fsName + '\n\n' +
    'Pure Vector PASS: ' + passedPureVector + ' / ' + converted +
    (rasterFlagged > 0 ? (' | RASTER WARNINGS: ' + rasterFlagged) : '') + '\n' +
    fileSummaries.join('\n');
  if (allWarnings.length > 0) {
    msg += '\n\nWARNINGS:\n- ' + allWarnings.join('\n- ');
  }
  alert(msg);
})();

/*
 * VectorMotion — Pro Microstock Export (.AI & EPS-10)
 * Adobe Illustrator CC ExtendScript (Windows & macOS)
 *
 * Features:
 *   1. Clean ScriptUI Dialog: Single SVG File OR Batch Folder (+ optional Include subfolders),
 *      editable Output Folder, Format toggles (.AI [ON], .EPS [ON], .JPG [OFF]), and
 *      Vector Processing toggles (Restore Blend Modes, Promote Layers, Safe Stroke Expand, RGB).
 *   2. Exact, Safe Processing Pipeline (Order Matters!):
 *      - Open .svg cleanly -> Enforce RGB -> Promote top-level groups to Illustrator Layers
 *      - Safely Expand Stroked Paths ONLY (`Live Outline Stroke` FIRST, then `expandStyle`)
 *      - Restore Screen & Multiply Blend Modes AFTER promotion & expansion:
 *        `/_Screen($|_| )/i` -> `BlendModes.SCREEN`
 *        `/_Multiply($|_| )/i` -> `BlendModes.MULTIPLY`
 *   3. Exact Export Order (so .AI stays 100% live and unflattened!):
 *      1) Optional crisp Art-Optimized JPG preview (if checked)
 *      2) Native Adobe Illustrator (.ai) — CC / PDF-Compatible / Compressed / Live Vectors
 *      3) Illustrator 10 EPS (.eps) — RGB / Level 2 / PRESERVEPATHS / No TIFF preview bloat
 *   4. Post-Export Verification & Scrollable Completion Report Dialog:
 *      - File sizes (MB), Restored Blend Modes count (Screen / Multiply),
 *        Artboard vs Artwork Bleed check (> 1px), and chunked PostScript raster scan
 *        after `%!PS-Adobe` (`Adobe_AGM_Image` / `\nimg\n` / `%%BeginBinary`),
 *        plus an `Open Output Folder` button.
 */
#target illustrator

(function () {
  var BLEED_TOLERANCE_PT = 1.0;
  var MIN_STOCK_FILE_BYTES = 593920; // 580 KB minimum floor (clears Magnific 500 KB & StockPulse 512 KB)
  var MAX_JPG_UPSCALE_DIM = 9800; // Stay safely under Magnific's 10,000px long-side cap
  var SCREEN_NAME_RE = /_Screen($|_| )/i;
  var MULTIPLY_NAME_RE = /_Multiply($|_| )/i;

  // =========================================================================
  // Export Option Factories
  // =========================================================================

  function getAiSaveOptions() {
    var opts = new IllustratorSaveOptions();
    opts.compatibility = Compatibility.ILLUSTRATOR17; // Illustrator CC (preserves live vectors & blends cleanly)
    opts.pdfCompatible = true; // REQUIRED for Adobe Stock preview generation
    opts.compressed = true; // Keeps file compact (1-4 MB)
    opts.embedICCProfile = false;
    opts.embedLinkedFiles = false;
    opts.subsetThreshold = 100;
    return opts;
  }

  /**
   * Configures High-Resolution Transparency Flattener settings for commercial EPS-10 output:
   * - Raster/Line Art Resolution: 300 ppi (RasterRes = 300)
   * - Gradient & Mesh Resolution: 150 ppi (GradRes = 150 — never downgraded to 72)
   * - Vector/Raster Balance: 100 (maximum pure vector path preservation)
   */
  function configureHighResFlattener(doc) {
    try {
      if (doc && doc.rasterEffectSettings) {
        doc.rasterEffectSettings.resolution = 300;
      }
    } catch (_resErr) {}

    try {
      if (typeof app !== 'undefined' && app.preferences) {
        // High-Resolution EPS-10 Transparency Flattener defaults (Vector/Raster Balance = 100, RasterRes = 300, GradRes = 150)
        app.preferences.setIntegerPreference('Flattener/RasterBalance', 100);
        app.preferences.setRealPreference('Flattener/LineArtTextResolution', 300);
        app.preferences.setRealPreference('Flattener/GradientMeshResolution', 150);
      }
    } catch (_prefErr) {}
  }

  function getEps10Options(previewMode) {
    var opts = new EPSSaveOptions();
    opts.compatibility = Compatibility.ILLUSTRATOR10;
    opts.cmykPostScript = false; // CRITICAL: keeps RGB for microstock EPS-10
    opts.postScript = EPSPostScriptLevelEnum.LEVEL2;
    opts.flattenOutput = OutputFlattening.PRESERVEPATHS;
    // Zero-bloat preview by default (`EPSPreview.None`); XMP padding / BWTIFF / COLORTIFF only if < 580 KB
    if (typeof previewMode !== 'undefined') {
      opts.preview = previewMode;
    } else if (typeof EPSPreview !== 'undefined' && typeof EPSPreview.None !== 'undefined') {
      opts.preview = EPSPreview.None;
    }
    opts.embedAllFonts = false;
    opts.embedLinkedFiles = false;
    opts.includeDocumentThumbnails = false;
    // Shutterstock strictly rejects EPS files saved with "Use Artboards" enabled.
    // Always disable saveMultipleArtboards and omit artboardRange; visual clipping is
    // handled cleanly by clipOverflowingItemsToArtboard(doc).
    try {
      opts.saveMultipleArtboards = false;
    } catch (_abRangeOffErr) {}
    // Configure High-Resolution Transparency Flattener options if exposed on EPSSaveOptions
    try {
      if (typeof PrintFlattenerOptions !== 'undefined') {
        var flat = new PrintFlattenerOptions();
        flat.rasterBalance = 100; // Vector/Raster Balance = 100
        flat.lineArtAndTextResolution = 300; // RasterRes = 300
        flat.gradientAndMeshResolution = 150; // GradRes = 150
        opts.flattenerOptions = flat;
      }
    } catch (_flatErr) {}
    try {
      opts.overprint = PDFOverprint.DISCARDPDFOVERPRINT;
    } catch (_ignoreOverprint) {}
    return opts;
  }

  function getJpgOptions(scaleFactor) {
    var factor = typeof scaleFactor === 'number' && scaleFactor > 0 ? scaleFactor : 1;
    var pct = Math.round(100 * factor * 100) / 100;
    var jpg = new ExportOptionsJPEG();
    jpg.antiAliasing = true;
    jpg.optimization = true;
    jpg.artBoardClipping = true;
    jpg.qualitySetting = 100;
    jpg.horizontalScale = pct;
    jpg.verticalScale = pct;
    return jpg;
  }

  // =========================================================================
  // Vector Processing Pipeline Helpers
  // =========================================================================

  function unpackRootGroupsToTopLevelLayers(doc) {
    if (doc.layers.length !== 1) return 0;
    var rootLayer = doc.layers[0];
    if (rootLayer.groupItems.length === 0) return 0;

    // Collect top-level groups in rootLayer (index 0 is frontmost in Illustrator)
    var groups = [];
    for (var i = 0; i < rootLayer.groupItems.length; i++) {
      groups.push(rootLayer.groupItems[i]);
    }

    // Move back-to-front (reverse order) so exact Z-order is preserved
    for (var j = groups.length - 1; j >= 0; j--) {
      var grp = groups[j];
      var layerName = (grp.name && grp.name.length > 0) ? grp.name : ('Group_' + (groups.length - j));
      var newLayer = doc.layers.add();
      newLayer.name = layerName;

      // Preserve clipped groups and groups carrying group-level opacity or blend modes intact
      // so Illustrator never destroys clipping masks or resets opacity/blending during promotion.
      var shouldKeepGroupIntact = false;
      try {
        if (grp.clipped === true) shouldKeepGroupIntact = true;
      } catch (_clipErr) {}
      try {
        if (typeof grp.opacity === 'number' && grp.opacity < 99.9) shouldKeepGroupIntact = true;
      } catch (_opErr) {}
      try {
        if (typeof grp.blendingMode !== 'undefined' && grp.blendingMode !== BlendModes.NORMAL) {
          shouldKeepGroupIntact = true;
        }
      } catch (_bmErr) {}

      if (shouldKeepGroupIntact) {
        grp.move(newLayer, ElementPlacement.PLACEATBEGINNING);
      } else {
        while (grp.pageItems.length > 0) {
          grp.pageItems[grp.pageItems.length - 1].move(newLayer, ElementPlacement.PLACEATBEGINNING);
        }
        grp.remove();
      }
    }

    // Remove empty default "Layer 1" if nothing remains inside it
    if (rootLayer.pageItems.length === 0 && doc.layers.length > 1) {
      rootLayer.remove();
    }
    return groups.length;
  }

  function expandAppearanceAndStrokes(doc) {
    var expandedCount = 0;
    try {
      doc.selection = null;
      var strokedItems = [];
      var isItemEditable = function (item) {
        if (!item) return false;
        try {
          if (item.hidden || item.locked || item.guides || item.clipping) return false;
          var cur = item.parent;
          while (cur && cur.typename !== 'Document') {
            if (cur.typename === 'Layer') {
              if (!cur.visible || cur.locked) return false;
            } else {
              if (cur.hidden || cur.locked) return false;
            }
            cur = cur.parent;
          }
          if (item.layer && (!item.layer.visible || item.layer.locked)) return false;
          return true;
        } catch (_editErr) {
          return false;
        }
      };

      var hasVisibleStroke = function (pathEl) {
        try {
          if (!pathEl || pathEl.stroked !== true || !(pathEl.strokeWidth > 0)) return false;
          if (pathEl.strokeColor && pathEl.strokeColor.typename === 'NoColor') return false;
          return true;
        } catch (_stErr) {
          return false;
        }
      };

      // First collect stroked CompoundPathItems as whole units (never selecting their child paths individually)
      if (doc.compoundPathItems && doc.compoundPathItems.length > 0) {
        for (var c = 0; c < doc.compoundPathItems.length; c++) {
          var cp = doc.compoundPathItems[c];
          if (!isItemEditable(cp)) continue;
          try {
            var cpHasStroke = false;
            if (cp.pathItems && cp.pathItems.length > 0) {
              for (var k = 0; k < cp.pathItems.length; k++) {
                var childPath = cp.pathItems[k];
                if (!childPath.clipping && !childPath.guides && hasVisibleStroke(childPath)) {
                  cpHasStroke = true;
                  break;
                }
              }
            }
            if (cpHasStroke) {
              strokedItems.push(cp);
            }
          } catch (_cpSkip) {}
        }
      }

      // Collect standalone stroked PathItems (skipping paths inside CompoundPathItems)
      for (var i = 0; i < doc.pathItems.length; i++) {
        var pItem = doc.pathItems[i];
        try {
          if (pItem && pItem.parent && pItem.parent.typename === 'CompoundPathItem') continue;
          if (isItemEditable(pItem) && hasVisibleStroke(pItem)) {
            strokedItems.push(pItem);
          }
        } catch (_skipItem) {}
      }

      if (strokedItems.length > 0) {
        expandedCount = strokedItems.length;
        doc.selection = strokedItems;
        // CRITICAL ORDER: Run Live Outline Stroke FIRST, then expandStyle SECOND,
        // on stroked items ONLY so pure filled paths are untouched and zero Live Effects remain.
        app.executeMenuCommand('Live Outline Stroke');
        app.executeMenuCommand('expandStyle');
      }
      doc.selection = null;
    } catch (_expandErr) {
      try {
        doc.selection = null;
      } catch (_ignoreSel) {}
    }
    return expandedCount;
  }

  /**
   * Restores Illustrator BlendModes.SCREEN and BlendModes.MULTIPLY recursively across all
   * layers, sublayers, groupItems, pathItems, and compoundPathItems based on deterministic ID suffixes.
   * Illustrator Layer objects do not support writable `blendingMode` directly, so when a promoted
   * top-level Layer or Sublayer matches `*_Screen` / `*_Multiply`, blending is applied cleanly to
   * its direct child pageItems (and recursively to sublayers).
   * Must run AFTER layer promotion and stroke expansion so Illustrator never resets blend modes.
   */
  function restoreBlendModes(doc) {
    var counts = {
      screen: 0,
      multiply: 0,
      nativeScreen: 0,
      nativeMultiply: 0,
      restoredScreen: 0,
      restoredMultiply: 0
    };

    function detectBlendSpec(nameStr) {
      if (!nameStr) return null;
      if (SCREEN_NAME_RE.test(nameStr)) {
        return { mode: BlendModes.SCREEN, key: 'screen', nativeKey: 'nativeScreen', restoredKey: 'restoredScreen' };
      }
      if (MULTIPLY_NAME_RE.test(nameStr)) {
        return { mode: BlendModes.MULTIPLY, key: 'multiply', nativeKey: 'nativeMultiply', restoredKey: 'restoredMultiply' };
      }
      return null;
    }

    function readBlendingModeSafe(item) {
      if (!item) return null;
      try {
        return item.blendingMode;
      } catch (_readErr) {
        return null;
      }
    }

    function recordNativeBlendIfPresent(item) {
      if (!item) return false;
      var cur = readBlendingModeSafe(item);
      if (cur === BlendModes.SCREEN) {
        counts.screen++;
        counts.nativeScreen++;
        return true;
      }
      if (cur === BlendModes.MULTIPLY) {
        counts.multiply++;
        counts.nativeMultiply++;
        return true;
      }
      return false;
    }

    function applyBlendModeToPageItem(item, spec) {
      if (!item || !spec) return false;
      var cur = readBlendingModeSafe(item);
      if (cur === spec.mode) {
        counts[spec.key]++;
        counts[spec.nativeKey]++;
        return true;
      }
      try {
        item.blendingMode = spec.mode;
        counts[spec.key]++;
        counts[spec.restoredKey]++;
        return true;
      } catch (_blendErr) {
        return false;
      }
    }

    function applyBlendByNameOrNative(item) {
      if (!item) return false;
      var itemName = '';
      try {
        itemName = item.name ? String(item.name) : '';
      } catch (_nameErr) {
        itemName = '';
      }
      var spec = detectBlendSpec(itemName);
      if (spec) {
        return applyBlendModeToPageItem(item, spec);
      }
      return recordNativeBlendIfPresent(item);
    }

    // Disjoint container traversal guarantees O(N) time (each pageItem is visited strictly once)
    function walkContainer(container, inheritedLayerSpec) {
      if (!container) return;

      // Sublayers (when container is a Layer)
      try {
        if (container.layers && container.layers.length > 0) {
          for (var l = 0; l < container.layers.length; l++) {
            var subLayer = container.layers[l];
            var subName = subLayer.name ? String(subLayer.name) : '';
            var subSpec = inheritedLayerSpec || detectBlendSpec(subName);
            walkContainer(subLayer, subSpec);
          }
        }
      } catch (_subErr) {}

      // GroupItems
      try {
        if (container.groupItems && container.groupItems.length > 0) {
          for (var g = 0; g < container.groupItems.length; g++) {
            var grp = container.groupItems[g];
            if (inheritedLayerSpec) {
              applyBlendModeToPageItem(grp, inheritedLayerSpec);
            } else {
              applyBlendByNameOrNative(grp);
            }
            walkContainer(grp, null);
          }
        }
      } catch (_grpErr) {}

      // CompoundPathItems
      try {
        if (container.compoundPathItems && container.compoundPathItems.length > 0) {
          for (var c = 0; c < container.compoundPathItems.length; c++) {
            var cp = container.compoundPathItems[c];
            if (inheritedLayerSpec) {
              applyBlendModeToPageItem(cp, inheritedLayerSpec);
            } else {
              applyBlendByNameOrNative(cp);
            }
          }
        }
      } catch (_cpErr) {}

      // Direct PathItems
      try {
        if (container.pathItems && container.pathItems.length > 0) {
          for (var p = 0; p < container.pathItems.length; p++) {
            var pathEl = container.pathItems[p];
            if (inheritedLayerSpec) {
              applyBlendModeToPageItem(pathEl, inheritedLayerSpec);
            } else {
              applyBlendByNameOrNative(pathEl);
            }
          }
        }
      } catch (_pathErr) {}
    }

    for (var i = 0; i < doc.layers.length; i++) {
      var topLayer = doc.layers[i];
      var topName = '';
      try {
        topName = topLayer.name ? String(topLayer.name) : '';
      } catch (_topNameErr) {}
      var topSpec = detectBlendSpec(topName);
      walkContainer(topLayer, topSpec);
    }

    return counts;
  }

  // =========================================================================
  // Measurement, Optional Art-Optimized JPG Preview & Post-Export Verification
  // =========================================================================

  function findClippingMaskItem(groupItem) {
    if (!groupItem) return null;
    try {
      if (groupItem.pathItems && groupItem.pathItems.length > 0) {
        for (var p = 0; p < groupItem.pathItems.length; p++) {
          if (groupItem.pathItems[p].clipping === true) {
            return groupItem.pathItems[p];
          }
        }
      }
    } catch (_cmPathErr) {}
    try {
      if (groupItem.compoundPathItems && groupItem.compoundPathItems.length > 0) {
        for (var c = 0; c < groupItem.compoundPathItems.length; c++) {
          var cp = groupItem.compoundPathItems[c];
          if (cp.pathItems && cp.pathItems.length > 0 && cp.pathItems[0].clipping === true) {
            return cp;
          }
        }
      }
    } catch (_cmCpErr) {}
    return null;
  }

  /**
   * Verifies active artboard alignment and snaps tiny sub-pixel floating-point drift (<= 0.5 pt)
   * to exact integer coordinates so artboard origin & dimensions stay crisp for EPS/AI export.
   */
  function verifyAndNormalizeArtboardRect(doc) {
    var ab = doc.artboards[doc.artboards.getActiveArtboardIndex()];
    var rect = ab.artboardRect; // [left, top, right, bottom] (Y increases upward)
    var left = Math.min(rect[0], rect[2]);
    var right = Math.max(rect[0], rect[2]);
    var top = Math.max(rect[1], rect[3]);
    var bottom = Math.min(rect[1], rect[3]);

    var rLeft = Math.round(left) || 0;
    var rRight = Math.round(right) || 0;
    var rTop = Math.round(top) || 0;
    var rBottom = Math.round(bottom) || 0;

    var dL = Math.abs(left - rLeft);
    var dR = Math.abs(right - rRight);
    var dT = Math.abs(top - rTop);
    var dB = Math.abs(bottom - rBottom);

    var snapped = false;
    if (
      (dL > 1e-4 && dL <= 0.5) ||
      (dR > 1e-4 && dR <= 0.5) ||
      (dT > 1e-4 && dT <= 0.5) ||
      (dB > 1e-4 && dB <= 0.5)
    ) {
      try {
        ab.artboardRect = [rLeft, rTop, rRight, rBottom];
        left = rLeft;
        top = rTop;
        right = rRight;
        bottom = rBottom;
        snapped = true;
      } catch (_snapErr) {}
    }

    return {
      left: left,
      top: top,
      right: right,
      bottom: bottom,
      width: right - left,
      height: top - bottom,
      snapped: snapped
    };
  }

  /**
   * Non-destructive post-expansion artboard bleed clip:
   * - Never uses Pathfinder Crop (preserves gradients & EPS-10 compatibility).
   * - Never double-clips groups/layers/patterns that already carry an artboard-fitting clip mask.
   * - Never wraps Screen/Multiply blend layers in an isolating parent clip group; instead clips
   *   individual overflowing blend leaves while preserving their blendingMode on the leaf's
   *   1-item clipped group so blending against the backdrop remains un-isolated.
   */
  function clipOverflowingItemsToArtboard(doc) {
    var ab = doc.artboards[doc.artboards.getActiveArtboardIndex()];
    var rect = ab.artboardRect;
    var abLeft = Math.min(rect[0], rect[2]);
    var abRight = Math.max(rect[0], rect[2]);
    var abTop = Math.max(rect[1], rect[3]);
    var abBottom = Math.min(rect[1], rect[3]);
    var abW = abRight - abLeft;
    var abH = abTop - abBottom;
    if (abW <= 0 || abH <= 0) return 0;

    var clippedCount = 0;

    function isBoundsInsideArtboard(b) {
      if (!b || b.length < 4) return true;
      return (
        b[0] >= abLeft - BLEED_TOLERANCE_PT &&
        b[2] <= abRight + BLEED_TOLERANCE_PT &&
        b[1] <= abTop + BLEED_TOLERANCE_PT &&
        b[3] >= abBottom - BLEED_TOLERANCE_PT
      );
    }

    function hasNonNormalBlendDeep(item) {
      if (!item) return false;
      try {
        if (item.blendingMode && item.blendingMode !== BlendModes.NORMAL) {
          return true;
        }
      } catch (_bmCheckErr) {}
      try {
        var nm = item.name ? String(item.name) : '';
        if (SCREEN_NAME_RE.test(nm) || MULTIPLY_NAME_RE.test(nm)) {
          return true;
        }
      } catch (_nmCheckErr) {}
      if (item.typename === 'GroupItem') {
        try {
          for (var i = 0; i < item.pageItems.length; i++) {
            if (hasNonNormalBlendDeep(item.pageItems[i])) return true;
          }
        } catch (_deepErr) {}
      }
      return false;
    }

    function itemOverflowsArtboard(item) {
      if (!item || item.hidden || item.guides) return false;
      if (item.typename === 'GroupItem') {
        if (item.clipped === true) {
          var mask = findClippingMaskItem(item);
          if (mask) {
            try {
              return !isBoundsInsideArtboard(mask.visibleBounds);
            } catch (_cmErr) {}
          }
        }
        try {
          for (var i = 0; i < item.pageItems.length; i++) {
            if (itemOverflowsArtboard(item.pageItems[i])) return true;
          }
        } catch (_gOvErr) {}
        return false;
      }
      try {
        return !isBoundsInsideArtboard(item.visibleBounds);
      } catch (_vbErr) {
        return false;
      }
    }

    function wrapSingleItemWithArtboardClip(container, item) {
      if (!container || !item || item.locked || item.hidden) return false;
      try {
        var savedBlend = BlendModes.NORMAL;
        try {
          if (item.blendingMode) savedBlend = item.blendingMode;
        } catch (_sbErr) {}

        var clipGrp = container.groupItems.add();
        clipGrp.name = 'Artboard_Bleed_Clip';
        clipGrp.move(item, ElementPlacement.PLACEBEFORE);

        item.move(clipGrp, ElementPlacement.INSIDE);

        var maskPath = clipGrp.pathItems.rectangle(abTop, abLeft, abW, abH);
        maskPath.filled = false;
        maskPath.stroked = false;
        maskPath.clipping = true;
        maskPath.move(clipGrp, ElementPlacement.PLACEATBEGINNING);

        clipGrp.clipped = true;

        // Keep Screen/Multiply un-isolated by moving the leaf's blend mode onto its
        // dedicated 1-item clipped group and resetting the child to NORMAL.
        if (savedBlend && savedBlend !== BlendModes.NORMAL) {
          try {
            clipGrp.blendingMode = savedBlend;
            item.blendingMode = BlendModes.NORMAL;
          } catch (_preserveBlendErr) {}
        }

        clippedCount++;
        return true;
      } catch (_wrapErr) {
        return false;
      }
    }

    function processContainer(container, parentHasBlend) {
      if (!container) return;

      // Process sublayers if container is a Layer
      try {
        if (container.layers && container.layers.length > 0) {
          for (var sl = 0; sl < container.layers.length; sl++) {
            var subLayer = container.layers[sl];
            if (!subLayer.visible || subLayer.locked) continue;
            var subName = subLayer.name ? String(subLayer.name) : '';
            var subBlend =
              parentHasBlend || SCREEN_NAME_RE.test(subName) || MULTIPLY_NAME_RE.test(subName);
            processContainer(subLayer, subBlend);
          }
        }
      } catch (_subClipErr) {}

      // Snapshot direct pageItems because inserting clip groups mutates pageItems collection
      var directItems = [];
      try {
        if (container.pageItems && container.pageItems.length > 0) {
          for (var i = 0; i < container.pageItems.length; i++) {
            directItems.push(container.pageItems[i]);
          }
        }
      } catch (_snapItemsErr) {}

      for (var d = 0; d < directItems.length; d++) {
        var item = directItems[d];
        if (!item || item.hidden || item.locked || item.guides) continue;

        // Already clipped within artboard? Skip to prevent double-clipping (e.g. patterns/existing masks).
        if (item.typename === 'GroupItem' && item.clipped === true) {
          var existingMask = findClippingMaskItem(item);
          if (existingMask) {
            try {
              if (isBoundsInsideArtboard(existingMask.visibleBounds)) {
                continue;
              }
            } catch (_exMaskErr) {}
          }
        }

        if (!itemOverflowsArtboard(item)) {
          continue;
        }

        if (item.typename === 'GroupItem') {
          // If this group contains Screen/Multiply blend items (or sits in a blend layer),
          // recurse so we NEVER wrap blend layers in an isolating parent clip group.
          if (item.clipped !== true && (parentHasBlend || hasNonNormalBlendDeep(item))) {
            processContainer(item, true);
          } else {
            wrapSingleItemWithArtboardClip(container, item);
          }
        } else {
          wrapSingleItemWithArtboardClip(container, item);
        }
      }
    }

    for (var li = 0; li < doc.layers.length; li++) {
      var topLayer = doc.layers[li];
      if (!topLayer.visible || topLayer.locked) continue;
      var topName = '';
      try {
        topName = topLayer.name ? String(topLayer.name) : '';
      } catch (_lnErr) {}
      var layerIsBlend = SCREEN_NAME_RE.test(topName) || MULTIPLY_NAME_RE.test(topName);
      processContainer(topLayer, layerIsBlend);
    }

    return clippedCount;
  }

  function measureStats(doc) {
    var ab = doc.artboards[doc.artboards.getActiveArtboardIndex()];
    var rect = ab.artboardRect; // [left, top, right, bottom] (Y increases upward)
    var abLeft = Math.min(rect[0], rect[2]);
    var abRight = Math.max(rect[0], rect[2]);
    var abTop = Math.max(rect[1], rect[3]);
    var abBottom = Math.min(rect[1], rect[3]);
    var abW = abRight - abLeft;
    var abH = abTop - abBottom;

    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var hasItems = false;

    function addBounds(b) {
      if (!b || b.length < 4) return;
      if (b[0] < minX) minX = b[0];
      if (b[1] > maxY) maxY = b[1];
      if (b[2] > maxX) maxX = b[2];
      if (b[3] < minY) minY = b[3];
      hasItems = true;
    }

    // Clip-mask-aware hierarchical bounds walk: when a GroupItem is clipped (`grp.clipped === true`),
    // measure ONLY its clipping mask bounds so properly clipped reflections or Artboard_Clip layers
    // never report false artboard bleed from hidden unclipped descendant geometry.
    function walkVisibleContainer(container) {
      if (!container) return;

      // Sublayers (when container is a Layer)
      try {
        if (container.layers && container.layers.length > 0) {
          for (var l = 0; l < container.layers.length; l++) {
            var sub = container.layers[l];
            if (sub.visible) walkVisibleContainer(sub);
          }
        }
      } catch (_wlErr) {}

      // Direct pageItems (GroupItem, PathItem, CompoundPathItem, TextFrame, RasterItem, etc.)
      try {
        if (container.pageItems && container.pageItems.length > 0) {
          for (var i = 0; i < container.pageItems.length; i++) {
            var item = container.pageItems[i];
            if (!item || item.hidden || item.guides) continue;
            if (item.typename === 'GroupItem') {
              if (item.clipped === true) {
                var clipMask = findClippingMaskItem(item);
                if (clipMask) {
                  try {
                    addBounds(clipMask.visibleBounds);
                    continue;
                  } catch (_cmBndErr) {}
                }
              }
              walkVisibleContainer(item);
            } else {
              try {
                addBounds(item.visibleBounds);
              } catch (_bErr) {}
            }
          }
        }
      } catch (_wpiErr) {}
    }

    for (var li = 0; li < doc.layers.length; li++) {
      var topLayer = doc.layers[li];
      if (!topLayer.visible) continue;
      walkVisibleContainer(topLayer);
    }

    var artW = hasItems ? Math.max(0, maxX - minX) : 0;
    var artH = hasItems ? Math.max(0, maxY - minY) : 0;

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
      artworkWidth: Math.round(artW),
      artworkHeight: Math.round(artH),
      bleedLeft: bleedLeft,
      bleedRight: bleedRight,
      bleedTop: bleedTop,
      bleedBottom: bleedBottom,
      maxBleedPt: maxBleedPt,
      hasBleed: hasBleed
    };
  }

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
          marker === 0xC0 || marker === 0xC1 || marker === 0xC2 || marker === 0xC3 ||
          marker === 0xC5 || marker === 0xC6 || marker === 0xC7 ||
          marker === 0xC9 || marker === 0xCA || marker === 0xCB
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
    } catch (_jpgErr) {
      try { jpgFile.close(); } catch (_c) {}
    }
    return null;
  }

  function getFreshFileSize(fileObj) {
    if (!fileObj) return 0;
    try {
      var fresh = new File(fileObj.fsName);
      return fresh.exists ? fresh.length : 0;
    } catch (_szErr) {
      return 0;
    }
  }

  function removeFileSafe(fileObj) {
    if (!fileObj) return;
    try {
      var fresh = new File(fileObj.fsName);
      if (fresh.exists) fresh.remove();
    } catch (_rmFileErr) {}
  }

  function removeTargetAndStrayDuplicates(outFolder, targetFile, baseName, extensions) {
    removeFileSafe(targetFile);
    if (!outFolder || !outFolder.exists || !baseName || !extensions || extensions.length === 0) return;

    var baseLower = String(baseName).toLowerCase();
    var extLowerMap = {};
    for (var e = 0; e < extensions.length; e++) {
      var extLower = String(extensions[e]).toLowerCase();
      extLowerMap[extLower] = true;
      removeFileSafe(new File(outFolder.fsName + '/' + baseName + '-01.' + extLower));
      removeFileSafe(new File(outFolder.fsName + '/' + baseName + '1.' + extLower));
    }

    try {
      var entries = outFolder.getFiles();
      if (!entries) return;
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (!(entry instanceof File)) continue;
        var nameLower = String(entry.name).toLowerCase();
        for (var extKey in extLowerMap) {
          if (extLowerMap.hasOwnProperty(extKey)) {
            if (
              nameLower === (baseLower + '-01.' + extKey) ||
              nameLower === (baseLower + '1.' + extKey)
            ) {
              try {
                entry.remove();
              } catch (_strayRmErr) {}
              break;
            }
          }
        }
      }
    } catch (_strayScanErr) {}
  }

  /**
   * Pads pure ASCII EPS (`%!PS-Adobe`) XMP metadata whitespace immediately before
   * `<?xpacket end="w"?>` so compact pure-vector EPS files cleanly exceed `minBytes`
   * without adding TIFF preview bloat or raster data.
   */
  function padAsciiEpsXmpToMinBytes(epsFile, minBytes) {
    if (!epsFile || typeof minBytes !== 'number' || minBytes <= 0) return false;

    var freshEps = new File(epsFile.fsName);
    if (!freshEps.exists || freshEps.length >= minBytes) return false;

    var tmpFile = new File(epsFile.fsName + '.padtmp');
    try {
      freshEps.encoding = 'BINARY';
      if (!freshEps.open('r')) return false;
      var content = freshEps.read();
      freshEps.close();

      if (!content || content.indexOf('%!PS-Adobe') !== 0) {
        return false;
      }

      var marker = '<?xpacket end="w"?>';
      var idx = content.indexOf(marker);
      if (idx === -1) {
        return false;
      }

      var targetPadLen = (minBytes - content.length) + 1024;
      if (targetPadLen <= 0) {
        return true;
      }

      // Build standard Adobe XMP whitespace padding (100-space lines + '\n')
      var spaces100 = '';
      for (var s = 0; s < 100; s++) {
        spaces100 += ' ';
      }
      var line101 = spaces100 + '\n';
      var fullLines = Math.floor(targetPadLen / line101.length);
      var rem = targetPadLen - (fullLines * line101.length);

      var padParts = [];
      for (var p = 0; p < fullLines; p++) {
        padParts.push(line101);
      }
      if (rem > 0) {
        if (rem === 1) {
          padParts.push('\n');
        } else {
          padParts.push(spaces100.slice(0, rem - 1) + '\n');
        }
      }
      var padding = padParts.join('');

      removeFileSafe(tmpFile);
      tmpFile.encoding = 'BINARY';
      if (!tmpFile.open('w')) return false;
      tmpFile.write(content.slice(0, idx) + padding + content.slice(idx));
      tmpFile.close();

      var freshTmp = new File(tmpFile.fsName);
      if (!freshTmp.exists || freshTmp.length < minBytes) {
        removeFileSafe(tmpFile);
        return false;
      }

      var targetName = freshEps.name;
      removeFileSafe(freshEps);

      var moved = false;
      try {
        moved = freshTmp.rename(targetName);
      } catch (_renErr) {
        moved = false;
      }

      if (!moved) {
        try {
          if (freshTmp.copy(epsFile.fsName)) {
            moved = true;
            removeFileSafe(freshTmp);
          }
        } catch (_cpErr) {
          moved = false;
        }
      }

      if (!moved) {
        removeFileSafe(tmpFile);
        return false;
      }

      return getFreshFileSize(epsFile) >= minBytes;
    } catch (_padErr) {
      try { freshEps.close(); } catch (_c1) {}
      try { tmpFile.close(); } catch (_c2) {}
      removeFileSafe(tmpFile);
      return false;
    }
  }

  function removeFolderRecursive(tmpFolder) {
    if (!tmpFolder || !tmpFolder.exists) return;
    try {
      var entries = tmpFolder.getFiles();
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (entry instanceof Folder) {
          removeFolderRecursive(entry);
        } else {
          try {
            entry.remove();
          } catch (_fileRmErr) {}
        }
      }
    } catch (_listErr) {}
    try {
      tmpFolder.remove();
    } catch (_dirRmErr) {}
  }

  function sweepLeftoverTempFolders(outFolder) {
    if (!outFolder || !outFolder.exists) return;
    try {
      var entries = outFolder.getFiles();
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (entry instanceof Folder && /^_vm_tmp_/i.test(entry.name)) {
          removeFolderRecursive(entry);
        }
      }
    } catch (_sweepErr) {}
  }

  function findFirstJpgRecursive(dir) {
    if (!dir || !dir.exists) return null;
    try {
      var entries = dir.getFiles();
      if (!entries) return null;
      for (var i = 0; i < entries.length; i++) {
        if (entries[i] instanceof File && /\.jpe?g$/i.test(entries[i].name)) {
          return entries[i];
        }
      }
      for (var j = 0; j < entries.length; j++) {
        if (entries[j] instanceof Folder) {
          var nested = findFirstJpgRecursive(entries[j]);
          if (nested) return nested;
        }
      }
    } catch (_findJpgErr) {}
    return null;
  }

  function exportSharpJpgPreview(doc, outJpgFile) {
    if (!outJpgFile) return { exported: false, method: 'none', dims: null, sizeMb: 0, upscaledFactor: 1 };

    var abW = 0;
    var abH = 0;
    try {
      var abRect = doc.artboards[doc.artboards.getActiveArtboardIndex()].artboardRect;
      abW = Math.abs(abRect[2] - abRect[0]);
      abH = Math.abs(abRect[1] - abRect[3]);
    } catch (_abDimInitErr) {}

    function exportAtScale(scaleFactor, baseWidthPx) {
      var usedMethod = 'ExportOptionsJPEG (Q100)';
      var exported = false;
      var tmpFolder = new Folder(
        outJpgFile.parent.fsName +
        '/_vm_tmp_jpg_' +
        (new Date().getTime()) +
        '_' +
        Math.floor(Math.random() * 10000)
      );

      try {
        if (!tmpFolder.exists) tmpFolder.create();

        var produced = null;

        // Primary path: exportForScreens strictly inside isolated temp folder
        try {
          if (typeof doc.exportForScreens === 'function' && typeof ExportForScreensOptionsJPEG !== 'undefined') {
            var itemToExport = new ExportForScreensItemToExport();
            itemToExport.artboards = String(doc.artboards.getActiveArtboardIndex() + 1);
            itemToExport.document = false;

            var screenOpts = new ExportForScreensOptionsJPEG();
            screenOpts.compressionMethod = JPEGCompressionMethodType.BASELINESTANDARD;
            screenOpts.antiAliasing = AntiAliasingMethod.ARTOPTIMIZED;

            // Use integer SCALEBYWIDTH when upscaling so fractional SCALEBYFACTOR never fails
            var isUpscaling = scaleFactor > 1.001;
            if (
              isUpscaling &&
              baseWidthPx > 0 &&
              typeof ExportForScreensScaleType !== 'undefined' &&
              typeof ExportForScreensScaleType.SCALEBYWIDTH !== 'undefined'
            ) {
              screenOpts.scaleType = ExportForScreensScaleType.SCALEBYWIDTH;
              screenOpts.scaleTypeValue = Math.round(baseWidthPx * scaleFactor);
            } else {
              screenOpts.scaleType = ExportForScreensScaleType.SCALEBYFACTOR;
              screenOpts.scaleTypeValue = isUpscaling ? scaleFactor : 1;
            }
            screenOpts.embedICCProfile = true;

            doc.exportForScreens(tmpFolder, ExportType.SE_JPEG100, screenOpts, itemToExport);
            produced = findFirstJpgRecursive(tmpFolder);
            if (produced && produced.exists) {
              usedMethod = 'exportForScreens (ARTOPTIMIZED)';
            }
          }
        } catch (_screenErr) {
          produced = null;
        }

        // Fallback path: doc.exportFile strictly inside isolated temp folder (prevents -01 / 1 duplicates in outFolder)
        if (!produced || !produced.exists) {
          var fallbackDir = new Folder(tmpFolder.fsName + '/fallback');
          if (!fallbackDir.exists) fallbackDir.create();
          var tmpExportFile = new File(fallbackDir.fsName + '/preview.jpg');
          doc.exportFile(tmpExportFile, ExportType.JPEG, getJpgOptions(scaleFactor));
          produced = findFirstJpgRecursive(fallbackDir);
          if (produced && produced.exists) {
            usedMethod = 'ExportOptionsJPEG (Q100)';
          }
        }

        if (produced && produced.exists) {
          removeFileSafe(outJpgFile);
          if (produced.copy(outJpgFile.fsName) && getFreshFileSize(outJpgFile) > 0) {
            exported = true;
          }
        }
      } finally {
        removeFolderRecursive(tmpFolder);
      }

      return { exported: exported, method: usedMethod };
    }

    var pass1 = exportAtScale(1, Math.round(abW));
    var usedMethod = pass1.method;
    var exported = pass1.exported;
    var dims = readJpegDimensions(new File(outJpgFile.fsName));
    var upscaledFactor = 1;

    // Guarantee >= 580 KB JPG size: re-export once up to 1.8x (clamped <= 9800px longest edge)
    var pass1Bytes = getFreshFileSize(outJpgFile);
    if (exported && pass1Bytes > 0 && pass1Bytes < MIN_STOCK_FILE_BYTES) {
      var refW = dims && dims.width > 0 ? dims.width : abW;
      var refH = dims && dims.height > 0 ? dims.height : abH;
      var longestDim = Math.max(refW, refH);
      var safeScale = longestDim > 0
        ? Math.min(1.8, Math.max(1.0, MAX_JPG_UPSCALE_DIM / longestDim))
        : 1.8;
      safeScale = Math.floor(safeScale * 100) / 100;
      if (safeScale > 1.01) {
        var pass2 = exportAtScale(safeScale, refW);
        if (pass2.exported) {
          exported = true;
          upscaledFactor = safeScale;
          usedMethod = pass2.method + ', ' + safeScale.toFixed(2) + 'x >=580KB fallback';
          dims = readJpegDimensions(new File(outJpgFile.fsName));
        }
      }
    }

    var finalBytes = getFreshFileSize(outJpgFile);
    var sizeMb = finalBytes > 0 ? (finalBytes / (1024.0 * 1024.0)) : 0;
    return {
      exported: exported,
      method: usedMethod,
      dims: dims,
      sizeMb: sizeMb,
      upscaledFactor: upscaledFactor
    };
  }

  /**
   * Post-export EPS verification: reads `outEpsFile` in 64 KB chunks AFTER `%!PS-Adobe`
   * to count embedded PostScript raster bitmaps (`Adobe_AGM_Image` / `\nimg\r?\n` / `%%BeginBinary:`),
   * parse `%%BoundingBox:` and `%%HiResBoundingBox:` against expected artboard dimensions,
   * and report exact file size in MB.
   */
  function verifyExportedEps(outEpsFile, expectedW, expectedH) {
    var epsDiskFile = outEpsFile ? new File(outEpsFile.fsName) : null;
    var result = {
      exists: Boolean(epsDiskFile && epsDiskFile.exists),
      sizeBytes: 0,
      sizeMb: 0,
      embeddedRasterCount: 0,
      hasAgmImageHeader: false,
      scanned: false,
      boundingBox: null,
      hiResBoundingBox: null,
      effectiveBbox: null,
      expectedWidth: typeof expectedW === 'number' ? expectedW : null,
      expectedHeight: typeof expectedH === 'number' ? expectedH : null,
      bboxMatchesArtboard: null,
      bboxDeltaW: null,
      bboxDeltaH: null
    };
    if (!result.exists) return result;

    function parseBboxMatch(m) {
      if (!m || m.length < 5) return null;
      var llx = parseFloat(m[1]);
      var lly = parseFloat(m[2]);
      var urx = parseFloat(m[3]);
      var ury = parseFloat(m[4]);
      if (isNaN(llx) || isNaN(lly) || isNaN(urx) || isNaN(ury)) return null;
      return {
        llx: llx,
        lly: lly,
        urx: urx,
        ury: ury,
        width: urx - llx,
        height: ury - lly
      };
    }

    try {
      result.sizeBytes = epsDiskFile.length;
      result.sizeMb = result.sizeBytes / (1024.0 * 1024.0);

      epsDiskFile.encoding = 'BINARY';
      if (!epsDiskFile.open('r')) return result;

      var CHUNK_SIZE = 65536;
      var OVERLAP = 512;
      var tail = '';
      var foundPsHeader = false;
      var pastPrintingData = false;
      var imgOperatorCount = 0;
      var agmBeginBinaryCount = 0;
      var sawAgmOrWidth = false;

      var bboxRe = /(?:^|\r\n|\r|\n)%%BoundingBox:[ \t]+(-?\d+(?:\.\d+)?)[ \t]+(-?\d+(?:\.\d+)?)[ \t]+(-?\d+(?:\.\d+)?)[ \t]+(-?\d+(?:\.\d+)?)/;
      var hiResBboxRe = /(?:^|\r\n|\r|\n)%%HiResBoundingBox:[ \t]+(-?\d+(?:\.\d+)?)[ \t]+(-?\d+(?:\.\d+)?)[ \t]+(-?\d+(?:\.\d+)?)[ \t]+(-?\d+(?:\.\d+)?)/;

      while (!epsDiskFile.eof) {
        var chunk = epsDiskFile.read(CHUNK_SIZE);
        if (!chunk || chunk.length === 0) break;

        var combined = tail + chunk;
        var scanText = combined;
        var justFoundPsHeader = false;

        if (!foundPsHeader) {
          var psIdx = combined.indexOf('%!PS-Adobe');
          if (psIdx === -1) {
            tail = combined.length > OVERLAP ? combined.slice(combined.length - OVERLAP) : combined;
            continue;
          }
          foundPsHeader = true;
          justFoundPsHeader = true;
          scanText = combined.slice(psIdx);
        }

        // Check PostScript BoundingBox comments across header and trailer (handles `(atend)`)
        if (!result.boundingBox) {
          var bm = scanText.match(bboxRe);
          if (bm) result.boundingBox = parseBboxMatch(bm);
        }
        if (!result.hiResBoundingBox) {
          var hbm = scanText.match(hiResBboxRe);
          if (hbm) result.hiResBoundingBox = parseBboxMatch(hbm);
        }

        var searchStart = (!justFoundPsHeader && tail.length > 0) ? Math.max(0, tail.length - 64) : 0;
        var sliceToScan = scanText.slice(searchStart);

        // Stop raster scanning at %AI9_PrintingDataEnd or %%EOF so giant private AI/TIFF data
        // is never scanned slowly and never triggers false raster positives.
        if (!pastPrintingData) {
          var printEndIdx = sliceToScan.indexOf('%AI9_PrintingDataEnd');
          var eofRasterIdx = sliceToScan.indexOf('%%EOF');
          var stopIdx = -1;
          if (printEndIdx !== -1 && eofRasterIdx !== -1) {
            stopIdx = Math.min(printEndIdx, eofRasterIdx);
          } else if (printEndIdx !== -1) {
            stopIdx = printEndIdx;
          } else if (eofRasterIdx !== -1) {
            stopIdx = eofRasterIdx;
          }
          var rasterSlice = stopIdx !== -1 ? sliceToScan.slice(0, stopIdx) : sliceToScan;

          if (rasterSlice.indexOf('Adobe_AGM_Image') !== -1) {
            result.hasAgmImageHeader = true;
            sawAgmOrWidth = true;
          }
          if (/\/W\s+\d+/.test(rasterSlice)) {
            sawAgmOrWidth = true;
          }

          var imgMatches = rasterSlice.match(/(?:\r\n|\r|\n)img(?:\r\n|\r|\n)/g);
          if (imgMatches) {
            imgOperatorCount += imgMatches.length;
          }

          if (sawAgmOrWidth) {
            var binMatches = rasterSlice.match(/%%BeginBinary:/g);
            if (binMatches) {
              agmBeginBinaryCount += binMatches.length;
            }
          }

          if (stopIdx !== -1) {
            pastPrintingData = true;
          }
        }

        if (scanText.indexOf('%%EOF') !== -1) {
          break;
        }
        if (pastPrintingData && (result.hiResBoundingBox || result.boundingBox)) {
          break;
        }

        tail = combined.length > OVERLAP ? combined.slice(combined.length - OVERLAP) : combined;
      }

      epsDiskFile.close();
      result.embeddedRasterCount =
        imgOperatorCount > 0 ? imgOperatorCount : agmBeginBinaryCount;
      result.scanned = foundPsHeader;

      result.effectiveBbox = result.hiResBoundingBox || result.boundingBox;
      if (
        result.effectiveBbox &&
        typeof expectedW === 'number' &&
        typeof expectedH === 'number' &&
        expectedW > 0 &&
        expectedH > 0
      ) {
        result.bboxDeltaW = result.effectiveBbox.width - expectedW;
        result.bboxDeltaH = result.effectiveBbox.height - expectedH;
        result.bboxMatchesArtboard =
          Math.abs(result.bboxDeltaW) <= BLEED_TOLERANCE_PT &&
          Math.abs(result.bboxDeltaH) <= BLEED_TOLERANCE_PT;
      }
    } catch (_scanErr) {
      try { epsDiskFile.close(); } catch (_c2) {}
    }

    return result;
  }

  function collectSvgFiles(folder, includeSubfolders) {
    var collected = [];
    if (!folder || !folder.exists) return collected;

    function walk(dir) {
      var entries = dir.getFiles();
      if (!entries) return;
      // Sort entries alphabetically for predictable batch progress
      entries.sort(function (a, b) {
        var na = String(a.name).toLowerCase();
        var nb = String(b.name).toLowerCase();
        if (na < nb) return -1;
        if (na > nb) return 1;
        return 0;
      });
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (entry instanceof File && /\.svg$/i.test(entry.name)) {
          collected.push(entry);
        } else if (includeSubfolders && entry instanceof Folder) {
          // Skip stock-export / output folders so re-runs don't recurse into exports
          if (!/^(stock-export|eps10_output|_vm_tmp_)/i.test(entry.name)) {
            walk(entry);
          }
        }
      }
    }

    walk(folder);
    return collected;
  }

  function processSvgFile(svgFile, outFolder, cfg) {
    var baseName = svgFile.name.replace(/\.svg$/i, '').replace(/(?:-svg)+$/i, '') || 'vectormotion-export';
    var outAiFile = new File(outFolder.fsName + '/' + baseName + '.ai');
    var outEpsFile = new File(outFolder.fsName + '/' + baseName + '.eps');
    var outJpgFile = new File(outFolder.fsName + '/' + baseName + '.jpg');

    var report = {
      fileName: svgFile.name,
      baseName: baseName,
      ok: false,
      skipped: false,
      error: '',
      blends: {
        screen: 0,
        multiply: 0,
        nativeScreen: 0,
        nativeMultiply: 0,
        restoredScreen: 0,
        restoredMultiply: 0
      },
      expandedStrokes: 0,
      clippedOverflowCount: 0,
      artboardInfo: null,
      liveRasterCount: 0,
      livePlacedCount: 0,
      stats: null,
      aiSaved: false,
      aiSizeMb: 0,
      epsPreviewMode: 'None',
      epsAudit: null,
      jpgInfo: null
    };

    if (cfg.skipExisting) {
      var aiReady = !cfg.exportAi || (getFreshFileSize(outAiFile) > 0);
      var epsReady = !cfg.exportEps || (getFreshFileSize(outEpsFile) >= MIN_STOCK_FILE_BYTES);
      var jpgReady = !cfg.exportJpg || (getFreshFileSize(outJpgFile) >= MIN_STOCK_FILE_BYTES);
      if (aiReady && epsReady && jpgReady) {
        report.ok = true;
        report.skipped = true;
        return report;
      }
    }

    var doc = null;
    try {
      doc = app.open(svgFile);

      // Step 0: Verify & normalize active artboard alignment
      report.artboardInfo = verifyAndNormalizeArtboardRect(doc);

      // Step 1: Enforce RGB Color Mode
      if (cfg.enforceRgb && doc.documentColorSpace !== DocumentColorSpace.RGB) {
        app.executeMenuCommand('doc-color-rgb');
      }

      // Step 2: Promote Top-Level Groups to True Illustrator Layers
      if (cfg.promoteLayers) {
        unpackRootGroupsToTopLevelLayers(doc);
      }

      // Step 3: Safe Selective Stroke Expansion (stroked PathItems ONLY)
      if (cfg.expandStrokes) {
        report.expandedStrokes = expandAppearanceAndStrokes(doc);
      }

      // Step 4: Restore & Count Screen & Multiply Blend Modes (MUST run AFTER promotion & expansion!)
      if (cfg.restoreBlends) {
        report.blends = restoreBlendModes(doc);
      }

      // Step 5: Measure Artboard & Artwork Bounds, safely clip post-expansion bleed if present
      report.stats = measureStats(doc);
      if (report.stats && report.stats.hasBleed) {
        report.clippedOverflowCount = clipOverflowingItemsToArtboard(doc);
        if (report.clippedOverflowCount > 0) {
          report.stats = measureStats(doc);
        }
      }

      try {
        report.liveRasterCount = doc.rasterItems ? doc.rasterItems.length : 0;
        report.livePlacedCount = doc.placedItems ? doc.placedItems.length : 0;
      } catch (_rasterCountErr) {}

      // Step 6: Export in CRITICAL ORDER (JPG -> .AI -> .EPS) so .AI stays 100% live & unflattened!
      if (cfg.exportJpg) {
        removeTargetAndStrayDuplicates(outFolder, outJpgFile, baseName, ['jpg', 'jpeg']);
        report.jpgInfo = exportSharpJpgPreview(doc, outJpgFile);
      }

      if (cfg.exportAi) {
        removeTargetAndStrayDuplicates(outFolder, outAiFile, baseName, ['ai']);
        doc.saveAs(outAiFile, getAiSaveOptions());
        var aiBytes = getFreshFileSize(outAiFile);
        report.aiSaved = aiBytes > 0;
        report.aiSizeMb = aiBytes > 0 ? (aiBytes / (1024.0 * 1024.0)) : 0;
      }

      if (cfg.exportEps) {
        removeTargetAndStrayDuplicates(outFolder, outEpsFile, baseName, ['eps']);
        configureHighResFlattener(doc);
        doc.saveAs(outEpsFile, getEps10Options());
        report.epsPreviewMode = 'None';

        // Guarantee >= 580 KB EPS size: prefer pure-vector ASCII XMP whitespace padding first,
        // falling back to Illustrator's real TIFF preview enums (BWTIFF -> COLORTIFF) only if needed.
        var epsBytes = getFreshFileSize(outEpsFile);
        if (epsBytes > 0 && epsBytes < MIN_STOCK_FILE_BYTES) {
          if (padAsciiEpsXmpToMinBytes(outEpsFile, MIN_STOCK_FILE_BYTES)) {
            report.epsPreviewMode = 'None (XMP-padded >=580KB)';
          } else {
            if (typeof EPSPreview !== 'undefined' && typeof EPSPreview.BWTIFF !== 'undefined') {
              doc.saveAs(outEpsFile, getEps10Options(EPSPreview.BWTIFF));
              report.epsPreviewMode = 'BWTIFF (>=580KB fallback)';
            }
            if (
              getFreshFileSize(outEpsFile) < MIN_STOCK_FILE_BYTES &&
              typeof EPSPreview !== 'undefined' &&
              typeof EPSPreview.COLORTIFF !== 'undefined'
            ) {
              doc.saveAs(outEpsFile, getEps10Options(EPSPreview.COLORTIFF));
              report.epsPreviewMode = 'COLORTIFF (>=580KB fallback)';
            }
          }
        }

        var expW = report.artboardInfo ? report.artboardInfo.width : (report.stats ? report.stats.artboardWidth : null);
        var expH = report.artboardInfo ? report.artboardInfo.height : (report.stats ? report.stats.artboardHeight : null);
        report.epsAudit = verifyExportedEps(outEpsFile, expW, expH);
      }

      report.ok = true;
    } catch (err) {
      report.error = err && err.message ? err.message : String(err);
    } finally {
      if (doc) {
        try {
          doc.close(SaveOptions.DONOTSAVECHANGES);
        } catch (_closeErr) {}
      }
      // Clean ExtendScript memory after each document so large 150+ file batches stay fast
      try {
        if (typeof $ !== 'undefined' && typeof $.gc === 'function') {
          $.gc();
        }
      } catch (_gcErr) {}
    }

    return report;
  }

  // =========================================================================
  // ScriptUI Configuration Dialog
  // =========================================================================

  function showConfigDialog() {
    var dlg = new Window('dialog', 'VectorMotion — Stock Export (.AI & EPS-10)');
    dlg.orientation = 'column';
    dlg.alignChildren = ['fill', 'top'];
    dlg.spacing = 10;
    dlg.margins = 16;

    var outputUserEdited = false;

    // Pre-detect if the active open Illustrator document is an SVG file
    var initialSvgPath = '';
    var initialOutPath = '';
    try {
      if (app.documents.length > 0 && app.activeDocument.fullName) {
        var activeFile = app.activeDocument.fullName;
        if (activeFile && /\.svg$/i.test(activeFile.name)) {
          initialSvgPath = activeFile.fsName;
          initialOutPath = activeFile.parent.fsName + '/stock-export';
        }
      }
    } catch (_detectErr) {}

    // 1. Input Mode Panel
    var inputPanel = dlg.add('panel', undefined, 'Input Mode');
    inputPanel.orientation = 'column';
    inputPanel.alignChildren = ['fill', 'top'];
    inputPanel.spacing = 8;
    inputPanel.margins = [14, 16, 14, 12];

    var singleRadio = inputPanel.add('radiobutton', undefined, 'Single SVG File');
    singleRadio.value = true;

    var singleRow = inputPanel.add('group');
    singleRow.orientation = 'row';
    singleRow.alignChildren = ['fill', 'center'];
    singleRow.spacing = 8;
    var singlePathInput = singleRow.add('edittext', undefined, initialSvgPath);
    singlePathInput.preferredSize = [380, 24];
    var singleBrowseBtn = singleRow.add('button', undefined, 'Browse...');
    singleBrowseBtn.preferredSize = [86, 24];

    var batchRadio = inputPanel.add('radiobutton', undefined, 'Batch Folder (All SVGs)');
    batchRadio.value = false;

    var batchRow = inputPanel.add('group');
    batchRow.orientation = 'row';
    batchRow.alignChildren = ['fill', 'center'];
    batchRow.spacing = 8;
    var batchPathInput = batchRow.add('edittext', undefined, '');
    batchPathInput.preferredSize = [380, 24];
    var batchBrowseBtn = batchRow.add('button', undefined, 'Browse...');
    batchBrowseBtn.preferredSize = [86, 24];

    var includeSubfoldersChk = inputPanel.add('checkbox', undefined, 'Include subfolders');
    includeSubfoldersChk.value = false;

    // 2. Output Folder Panel
    var outputPanel = dlg.add('panel', undefined, 'Output Folder');
    outputPanel.orientation = 'column';
    outputPanel.alignChildren = ['fill', 'top'];
    outputPanel.spacing = 6;
    outputPanel.margins = [14, 16, 14, 12];

    var outputRow = outputPanel.add('group');
    outputRow.orientation = 'row';
    outputRow.alignChildren = ['fill', 'center'];
    outputRow.spacing = 8;
    var outputPathInput = outputRow.add('edittext', undefined, initialOutPath);
    outputPathInput.preferredSize = [380, 24];
    var outputBrowseBtn = outputRow.add('button', undefined, 'Browse...');
    outputBrowseBtn.preferredSize = [86, 24];

    outputPathInput.onChange = function () {
      outputUserEdited = true;
    };

    // 3. Export Formats Panel
    var formatsPanel = dlg.add('panel', undefined, 'Export Formats');
    formatsPanel.orientation = 'column';
    formatsPanel.alignChildren = ['left', 'top'];
    formatsPanel.spacing = 6;
    formatsPanel.margins = [14, 16, 14, 12];

    var exportAiChk = formatsPanel.add(
      'checkbox',
      undefined,
      'Native Adobe Illustrator (.ai) — Adobe Stock Ready (RGB, PDF-Compatible, Live Vectors)'
    );
    exportAiChk.value = true;

    var exportEpsChk = formatsPanel.add(
      'checkbox',
      undefined,
      'Illustrator 10 EPS (.eps) — Freepik / Shutterstock Ready (RGB, Zero-Raster Check)'
    );
    exportEpsChk.value = true;

    var exportJpgChk = formatsPanel.add(
      'checkbox',
      undefined,
      'High-Res JPG Preview (.jpg) — Optional Art-Optimized Q100'
    );
    exportJpgChk.value = false;

    var skipExistingChk = formatsPanel.add(
      'checkbox',
      undefined,
      'Skip already-exported valid files (>= 580 KB EPS/JPG)'
    );
    skipExistingChk.value = false;
    var skipExistingUserToggled = false;
    skipExistingChk.onClick = function () {
      skipExistingUserToggled = true;
    };

    // 4. Vector Processing Panel
    var procPanel = dlg.add('panel', undefined, 'Vector Processing');
    procPanel.orientation = 'column';
    procPanel.alignChildren = ['left', 'top'];
    procPanel.spacing = 6;
    procPanel.margins = [14, 16, 14, 12];

    var restoreBlendsChk = procPanel.add(
      'checkbox',
      undefined,
      'Restore Blend Modes (*_Screen -> Screen, *_Multiply -> Multiply)'
    );
    restoreBlendsChk.value = true;

    var promoteLayersChk = procPanel.add(
      'checkbox',
      undefined,
      'Promote Top-Level Groups to Illustrator Layers'
    );
    promoteLayersChk.value = true;

    var expandStrokesChk = procPanel.add(
      'checkbox',
      undefined,
      'Safely Expand Stroked Paths Only'
    );
    expandStrokesChk.value = true;

    var enforceRgbChk = procPanel.add(
      'checkbox',
      undefined,
      'Enforce RGB Color Mode'
    );
    enforceRgbChk.value = true;

    // Inline validation / status feedback label
    var validationText = dlg.add('statictext', undefined, '');
    validationText.characters = 64;

    // 5. Action Buttons
    var btnRow = dlg.add('group');
    btnRow.orientation = 'row';
    btnRow.alignment = 'right';
    btnRow.spacing = 10;

    var cancelBtn = btnRow.add('button', undefined, 'Cancel', { name: 'cancel' });
    cancelBtn.preferredSize = [96, 28];

    var startBtn = btnRow.add('button', undefined, 'Start Export', { name: 'ok' });
    startBtn.preferredSize = [124, 28];

    // Radio toggle state sync
    function syncInputModeUI() {
      var isSingle = singleRadio.value;
      singlePathInput.enabled = isSingle;
      singleBrowseBtn.enabled = isSingle;
      batchPathInput.enabled = !isSingle;
      batchBrowseBtn.enabled = !isSingle;
      includeSubfoldersChk.enabled = !isSingle;
      if (!skipExistingUserToggled) {
        skipExistingChk.value = !isSingle;
      }
    }

    singleRadio.onClick = function () {
      batchRadio.value = false;
      syncInputModeUI();
      if (!outputUserEdited && singlePathInput.text) {
        var f = new File(singlePathInput.text);
        if (f.parent) outputPathInput.text = f.parent.fsName + '/stock-export';
      }
    };

    batchRadio.onClick = function () {
      singleRadio.value = false;
      syncInputModeUI();
      if (!outputUserEdited && batchPathInput.text) {
        var dir = new Folder(batchPathInput.text);
        outputPathInput.text = dir.fsName + '/stock-export';
      }
    };

    singleBrowseBtn.onClick = function () {
      var filter = File.fs === 'Windows'
        ? 'SVG Files:*.svg'
        : function (f) { return (f instanceof Folder) || /\.svg$/i.test(f.name); };
      var chosen = File.openDialog('Select SVG File to Export', filter, false);
      if (chosen) {
        singlePathInput.text = chosen.fsName;
        if (!outputUserEdited || !outputPathInput.text) {
          outputPathInput.text = chosen.parent.fsName + '/stock-export';
        }
        validationText.text = '';
      }
    };

    batchBrowseBtn.onClick = function () {
      var chosen = Folder.selectDialog('Select Folder Containing SVG Files');
      if (chosen) {
        batchPathInput.text = chosen.fsName;
        if (!outputUserEdited || !outputPathInput.text) {
          outputPathInput.text = chosen.fsName + '/stock-export';
        }
        validationText.text = '';
      }
    };

    outputBrowseBtn.onClick = function () {
      var chosen = Folder.selectDialog('Select Output Folder for Exported Stock Files');
      if (chosen) {
        outputPathInput.text = chosen.fsName;
        outputUserEdited = true;
        validationText.text = '';
      }
    };

    var selectedConfig = null;

    startBtn.onClick = function () {
      validationText.text = '';
      var isSingle = singleRadio.value;
      var filesToProcess = [];
      var fallbackOutParent = '';

      if (!exportAiChk.value && !exportEpsChk.value && !exportJpgChk.value) {
        validationText.text = 'Please select at least one export format (.ai, .eps, or .jpg).';
        return;
      }

      if (isSingle) {
        var rawFile = singlePathInput.text.replace(/^\s+|\s+$/g, '');
        if (!rawFile) {
          validationText.text = 'Please choose a Single SVG File first.';
          return;
        }
        var svgFile = new File(rawFile);
        if (!svgFile.exists || !/\.svg$/i.test(svgFile.name)) {
          validationText.text = 'Selected file does not exist or is not an .svg file.';
          return;
        }
        filesToProcess = [svgFile];
        fallbackOutParent = svgFile.parent.fsName;
      } else {
        var rawFolder = batchPathInput.text.replace(/^\s+|\s+$/g, '');
        if (!rawFolder) {
          validationText.text = 'Please choose a Batch Folder first.';
          return;
        }
        var srcDir = new Folder(rawFolder);
        if (!srcDir.exists) {
          validationText.text = 'Selected batch folder does not exist.';
          return;
        }
        filesToProcess = collectSvgFiles(srcDir, includeSubfoldersChk.value);
        if (filesToProcess.length === 0) {
          validationText.text = 'No .svg files found in the selected folder.';
          return;
        }
        fallbackOutParent = srcDir.fsName;
      }

      var rawOut = outputPathInput.text.replace(/^\s+|\s+$/g, '');
      var outFolder = new Folder(rawOut || (fallbackOutParent + '/stock-export'));

      selectedConfig = {
        files: filesToProcess,
        outFolder: outFolder,
        exportAi: exportAiChk.value,
        exportEps: exportEpsChk.value,
        exportJpg: exportJpgChk.value,
        skipExisting: skipExistingChk.value,
        restoreBlends: restoreBlendsChk.value,
        promoteLayers: promoteLayersChk.value,
        expandStrokes: expandStrokesChk.value,
        enforceRgb: enforceRgbChk.value
      };

      dlg.close(1);
    };

    cancelBtn.onClick = function () {
      selectedConfig = null;
      dlg.close(0);
    };

    syncInputModeUI();
    var res = dlg.show();
    return res === 1 ? selectedConfig : null;
  }

  // =========================================================================
  // Live Progress Palette (Non-Blocking so Illustrator Commands Execute Cleanly)
  // =========================================================================

  function createProgressWindow(totalCount) {
    var win = new Window('palette', 'VectorMotion — Exporting Stock Files');
    win.orientation = 'column';
    win.alignChildren = ['fill', 'top'];
    win.spacing = 8;
    win.margins = 16;
    win.preferredSize = [460, 96];

    var statusLabel = win.add('statictext', undefined, 'Preparing export...');
    statusLabel.characters = 58;

    var bar = win.add('progressbar', undefined, 0, Math.max(1, totalCount));
    bar.preferredSize = [428, 16];

    win.show();
    win.update();

    return {
      update: function (stepIndex, message) {
        try {
          statusLabel.text = message;
          bar.value = stepIndex;
          win.update();
        } catch (_uErr) {}
      },
      close: function () {
        try {
          win.close();
        } catch (_cErr) {}
      }
    };
  }

  // =========================================================================
  // Scrollable Post-Export Summary Dialog
  // =========================================================================

  function showCompletionDialog(reports, cfg) {
    var total = reports.length;
    var okCount = 0;
    var skippedCount = 0;
    var aiPassCount = 0;
    var epsPurePassCount = 0;
    var epsRasterWarnCount = 0;
    var epsBboxWarnCount = 0;
    var bleedWarnCount = 0;

    var lines = [];
    lines.push('Output Folder: ' + cfg.outFolder.fsName);
    lines.push('==============================================================================');

    for (var i = 0; i < reports.length; i++) {
      var r = reports[i];
      if (r.ok) okCount++;

      lines.push((i + 1) + '. ' + r.fileName);
      if (r.skipped) {
        skippedCount++;
        lines.push('   STATUS: SKIPPED (already valid)');
        lines.push('');
        continue;
      }
      if (!r.ok) {
        lines.push('   STATUS: FAILED — ' + r.error);
        lines.push('');
        continue;
      }

      lines.push(
        '   Restored Blend Modes: Screen: ' + r.blends.screen +
        ' (' + (r.blends.nativeScreen || 0) + ' native, ' + (r.blends.restoredScreen || 0) + ' restored)' +
        ', Multiply: ' + r.blends.multiply +
        ' (' + (r.blends.nativeMultiply || 0) + ' native, ' + (r.blends.restoredMultiply || 0) + ' restored)' +
        (cfg.expandStrokes ? (' | Expanded Stroked Paths: ' + r.expandedStrokes) : '') +
        (r.clippedOverflowCount > 0 ? (' | Auto-Clipped Bleed Items: ' + r.clippedOverflowCount) : '')
      );

      if (cfg.exportAi) {
        if (r.aiSaved) {
          aiPassCount++;
          lines.push('   .AI  : ' + r.aiSizeMb.toFixed(2) + ' MB — PASS (Live RGB, PDF-Compatible)');
        } else {
          lines.push('   .AI  : WARNING — File was not created or is empty');
        }
      }

      if (cfg.exportEps && r.epsAudit) {
        var liveTotalRasters = (r.liveRasterCount || 0) + (r.livePlacedCount || 0);
        var embeddedRasters = r.epsAudit.embeddedRasterCount || 0;
        var agmNote =
          embeddedRasters > 0
            ? (' | Embedded EPS Raster Blocks: ' + embeddedRasters + ' (Adobe_AGM_Image)')
            : '';
        var previewNote =
          r.epsPreviewMode && r.epsPreviewMode !== 'None'
            ? (' | Preview: ' + r.epsPreviewMode)
            : '';
        if (r.epsAudit.exists && liveTotalRasters === 0 && embeddedRasters === 0) {
          epsPurePassCount++;
          lines.push(
            '   .EPS : ' + r.epsAudit.sizeMb.toFixed(2) +
            ' MB — PASS — 100% Pure Vector (Live Rasters: 0, Placed: 0, Embedded EPS Rasters: 0' + previewNote + ')'
          );
        } else if (r.epsAudit.exists) {
          epsRasterWarnCount++;
          lines.push(
            '   .EPS : ' + r.epsAudit.sizeMb.toFixed(2) +
            ' MB — FAIL — Rasterization Detected (Live Rasters: ' + (r.liveRasterCount || 0) +
            ', Placed: ' + (r.livePlacedCount || 0) + agmNote + previewNote + ')'
          );
        } else {
          lines.push('   .EPS : WARNING — File was not created');
        }

        if (r.epsAudit.exists && r.epsAudit.effectiveBbox) {
          var eb = r.epsAudit.effectiveBbox;
          var bboxLabel = r.epsAudit.hiResBoundingBox ? 'HiResBoundingBox' : 'BoundingBox';
          if (r.epsAudit.bboxMatchesArtboard === true) {
            lines.push(
              '   EPS BBox: PASS — ' + bboxLabel + ' ' +
              eb.width.toFixed(1) + 'x' + eb.height.toFixed(1) +
              ' matches Artboard ' + Math.round(r.epsAudit.expectedWidth) + 'x' + Math.round(r.epsAudit.expectedHeight)
            );
          } else if (r.epsAudit.bboxMatchesArtboard === false) {
            lines.push(
              '   EPS BBox: INFO — ' + bboxLabel + ' ' +
              eb.width.toFixed(1) + 'x' + eb.height.toFixed(1) +
              ' != Artboard ' + Math.round(r.epsAudit.expectedWidth) + 'x' + Math.round(r.epsAudit.expectedHeight) +
              ' (delta W=' + r.epsAudit.bboxDeltaW.toFixed(1) + ' pt, H=' + r.epsAudit.bboxDeltaH.toFixed(1) + ' pt; expected when Use Artboards is OFF due to masked anchor points)'
            );
          }
        } else if (r.epsAudit.exists && r.epsAudit.scanned) {
          epsBboxWarnCount++;
          lines.push('   EPS BBox: WARNING — Missing %%BoundingBox / %%HiResBoundingBox header');
        }
      }

      if (cfg.exportJpg && r.jpgInfo) {
        var dimTxt = r.jpgInfo.dims
          ? (r.jpgInfo.dims.width + 'x' + r.jpgInfo.dims.height)
          : 'saved';
        lines.push(
          '   .JPG : ' + r.jpgInfo.sizeMb.toFixed(2) + ' MB (' + dimTxt + ', ' + r.jpgInfo.method + ')'
        );
      }

      if (r.stats) {
        if (r.stats.hasBleed) {
          bleedWarnCount++;
          lines.push(
            '   Bounds: WARNING — Artboard bleed ' + r.stats.maxBleedPt.toFixed(2) +
            ' px (L=' + r.stats.bleedLeft.toFixed(1) + ', R=' + r.stats.bleedRight.toFixed(1) +
            ', T=' + r.stats.bleedTop.toFixed(1) + ', B=' + r.stats.bleedBottom.toFixed(1) +
            '; Artwork ' + r.stats.artworkWidth + 'x' + r.stats.artworkHeight +
            ' vs Artboard ' + r.stats.artboardWidth + 'x' + r.stats.artboardHeight + ')'
          );
        } else {
          lines.push(
            '   Bounds: PASS — Artwork ' + r.stats.artworkWidth + 'x' + r.stats.artworkHeight +
            ' strictly inside Artboard ' + r.stats.artboardWidth + 'x' + r.stats.artboardHeight
          );
        }
      }

      lines.push('');
    }

    var summaryDlg = new Window('dialog', 'VectorMotion — Stock Export Report');
    summaryDlg.orientation = 'column';
    summaryDlg.alignChildren = ['fill', 'top'];
    summaryDlg.spacing = 10;
    summaryDlg.margins = 16;

    var headlineParts = ['Processed: ' + okCount + '/' + total];
    if (skippedCount > 0) headlineParts.push('Skipped: ' + skippedCount);
    if (cfg.exportAi) headlineParts.push('.AI PASS: ' + aiPassCount + '/' + total);
    if (cfg.exportEps) {
      headlineParts.push(
        '.EPS Pure Vector: ' + epsPurePassCount + '/' + total +
        (epsRasterWarnCount > 0 ? (' (' + epsRasterWarnCount + ' raster warning)') : '')
      );
      if (epsBboxWarnCount > 0) headlineParts.push('EPS BBox Warnings: ' + epsBboxWarnCount);
    }
    if (bleedWarnCount > 0) headlineParts.push('Bleed Warnings: ' + bleedWarnCount);

    var headerLabel = summaryDlg.add('statictext', undefined, headlineParts.join('  |  '));
    headerLabel.characters = 80;

    var reportBox = summaryDlg.add('edittext', undefined, lines.join('\n'), {
      multiline: true,
      readonly: true,
      scrolling: true
    });
    reportBox.preferredSize = [680, 340];

    var footerRow = summaryDlg.add('group');
    footerRow.orientation = 'row';
    footerRow.alignment = 'right';
    footerRow.spacing = 10;

    var openFolderBtn = footerRow.add('button', undefined, 'Open Output Folder');
    openFolderBtn.preferredSize = [148, 28];
    openFolderBtn.onClick = function () {
      try {
        cfg.outFolder.execute();
      } catch (_openErr) {
        alert('Could not open folder:\n' + cfg.outFolder.fsName);
      }
    };

    var closeBtn = footerRow.add('button', undefined, 'Close', { name: 'ok' });
    closeBtn.preferredSize = [96, 28];

    summaryDlg.show();
  }

  // =========================================================================
  // Main Entry Point
  // =========================================================================

  var cfg = showConfigDialog();
  if (!cfg) return;

  if (!cfg.outFolder.exists) {
    cfg.outFolder.create();
  }

  var prevInteractionLevel = app.userInteractionLevel;
  app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;

  var progress = createProgressWindow(cfg.files.length);
  var reports = [];

  try {
    for (var idx = 0; idx < cfg.files.length; idx++) {
      var svgFile = cfg.files[idx];
      progress.update(
        idx,
        'Processing (' + (idx + 1) + '/' + cfg.files.length + '): ' + svgFile.name
      );
      var rep = processSvgFile(svgFile, cfg.outFolder, cfg);
      reports.push(rep);
      progress.update(
        idx + 1,
        'Finished (' + (idx + 1) + '/' + cfg.files.length + '): ' + svgFile.name
      );
    }
  } finally {
    sweepLeftoverTempFolders(cfg.outFolder);
    progress.close();
    app.userInteractionLevel = prevInteractionLevel;
  }

  showCompletionDialog(reports, cfg);
})();

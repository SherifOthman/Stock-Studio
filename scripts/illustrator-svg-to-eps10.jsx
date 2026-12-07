/*
 * VectorMotion — Pro Microstock Export (.AI & EPS-10)
 * Adobe Illustrator CC ExtendScript (ES3, Windows & macOS)
 *
 * Architecture:
 *   1. Minimal ScriptUI Dialog:
 *      - Input Mode: Single SVG File OR Batch Folder (+ optional Include subfolders)
 *      - Output Folder: Editable path + Browse
 *      - Export Formats: .AI [ON], .EPS [ON], .JPG [OFF]
 *      - Batch Resume: Skip already-exported valid files (.ai > 0, .eps >= 550 KB, .jpg > 0)
 *   2. Built-in Automatic Vector Preparation (Always ON, Operating Directly on Untouched .svg):
 *      - Active artboard alignment snap (dynamic artboard dimensions, e.g. 5334x3000pt)
 *      - Enforce RGB Color Mode
 *      - Promote top-level groups to true Illustrator Layers
 *      - Safe per-layer Stroke Expansion (`Live Outline Stroke` -> `expandStyle`)
 *      - Auto-outline any stray live TextFrames
 *      - Restore Screen & Multiply Blend Modes (`*_Screen`, `*_Multiply`)
 *      - Non-destructive artboard bleed clipping
 *   3. Exact Two-Stage Export Pipeline (One Open per SVG):
 *      1) Optional crisp Art-Optimized JPG preview (isolated temp folder, Pass 2 <= 1.8x if < 580 KB)
 *      2) Native Adobe Illustrator (.ai) — Live RGB, PDF-Compatible, Compressed, Live Blends intact
 *      3) Pure In-Memory Transparency & Blend Baking -> Illustrator 10 EPS (.eps):
 *         - Bottom-to-top Z-order baker with lazy pathPoints extraction & 3-tier hybrid splitting
 *         - Guaranteed opacity = 100, BlendModes.NORMAL, opaque gradient stops (HasVisibleTransparency: False)
 *         - 72 PPI rasterEffectSettings, RGB Level 2, PRESERVEPATHS, EPSPreview.None, saveMultipleArtboards = false
 *         - Automatic pure-ASCII XMP whitespace padding to >= 580 KB (NEVER BWTIFF/COLORTIFF)
 *         - Fast fresh disk-size check + persistent export_log.txt + $.gc() per file
 */
#target illustrator

(function () {
  var BLEED_TOLERANCE_PT = 1.0;
  var MIN_STOCK_FILE_BYTES = 593920; // 580 KB target floor (clears Magnific 500 KB & StockPulse 512 KB)
  var SKIP_EPS_MIN_BYTES = 563200; // 550 KB floor for Batch Resume skip check
  var MAX_JPG_UPSCALE_DIM = 9800; // Stay safely under Magnific's 10,000px long-side cap

  // Smart Hybrid In-Memory Baking Thresholds
  var TIER1_MAX_DELTA = 28; // Max channel delta across backdrop probes to bake directly in place
  var TIER2_MAX_OVERLAPS = 24; // Cap significant overlapping backdrop shapes per clip-partition
  var TIER2_MAX_ANCESTOR_CLIPS = 2; // Preserve up to 2 ancestor clip levels; deeper -> Tier 1
  var TIER3_MAX_ALPHA = 0.08; // Ultra-faint full-frame wash drop threshold
  var TIER3_MIN_COVERAGE = 0.50; // Min artboard area ratio for ultra-faint wash drop
  var TIER3_MIN_DELTA = 40; // Min backdrop contrast delta for ultra-faint wash drop

  var SCREEN_NAME_RE = /_Screen($|_| )/i;
  var MULTIPLY_NAME_RE = /_Multiply($|_| )/i;

  // =========================================================================
  // Export Option Factories
  // =========================================================================

  function getAiSaveOptions() {
    var opts = new IllustratorSaveOptions();
    opts.compatibility = Compatibility.ILLUSTRATOR17; // Illustrator CC (preserves live vectors & blends)
    opts.pdfCompatible = true; // REQUIRED for Adobe Stock preview generation
    opts.compressed = true; // Keeps file compact
    opts.embedICCProfile = false;
    opts.embedLinkedFiles = false;
    opts.subsetThreshold = 100;
    return opts;
  }

  /**
   * Configures safe raster effect resolution (72 ppi) for EPS-10 export.
   * Pure vectors do not use raster resolution; 72 ppi avoids hangs on 5334x3000pt artboards.
   */
  function configureEpsRasterSettings(doc) {
    try {
      if (doc && doc.rasterEffectSettings) {
        doc.rasterEffectSettings.resolution = 72;
      }
    } catch (_resErr) {}
  }

  function getEps10Options() {
    var opts = new EPSSaveOptions();
    opts.compatibility = Compatibility.ILLUSTRATOR10;
    opts.cmykPostScript = false; // CRITICAL: keeps RGB for microstock EPS-10
    opts.postScript = EPSPostScriptLevelEnum.LEVEL2;
    opts.flattenOutput = OutputFlattening.PRESERVEPATHS;
    if (typeof EPSPreview !== 'undefined' && typeof EPSPreview.None !== 'undefined') {
      opts.preview = EPSPreview.None;
    }
    opts.embedAllFonts = false;
    opts.embedLinkedFiles = false;
    opts.includeDocumentThumbnails = false;
    // Shutterstock strictly rejects EPS files saved with "Use Artboards" enabled.
    try {
      opts.saveMultipleArtboards = false;
    } catch (_abRangeOffErr) {}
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
  // Built-In Vector Preparation Helpers (Run Before .JPG & .AI Export)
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

      // Keep clipped groups and groups carrying opacity/blend modes intact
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

    if (rootLayer.pageItems.length === 0 && doc.layers.length > 1) {
      rootLayer.remove();
    }
    return groups.length;
  }

  function expandAppearanceAndStrokes(doc) {
    var expandedCount = 0;
    try {
      doc.selection = null;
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

      var collectLayerStrokedItems = function (container, outList) {
        if (!container) return;
        try {
          if (container.compoundPathItems && container.compoundPathItems.length > 0) {
            for (var c = 0; c < container.compoundPathItems.length; c++) {
              var cp = container.compoundPathItems[c];
              if (!isItemEditable(cp)) continue;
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
              if (cpHasStroke) outList.push(cp);
            }
          }
          if (container.pathItems && container.pathItems.length > 0) {
            for (var i = 0; i < container.pathItems.length; i++) {
              var pItem = container.pathItems[i];
              if (pItem && pItem.parent && pItem.parent.typename === 'CompoundPathItem') continue;
              if (isItemEditable(pItem) && hasVisibleStroke(pItem)) {
                outList.push(pItem);
              }
            }
          }
          if (container.groupItems && container.groupItems.length > 0) {
            for (var g = 0; g < container.groupItems.length; g++) {
              var grp = container.groupItems[g];
              if (grp && !grp.hidden && !grp.locked) {
                collectLayerStrokedItems(grp, outList);
              }
            }
          }
          if (container.layers && container.layers.length > 0) {
            for (var sl = 0; sl < container.layers.length; sl++) {
              var subLyr = container.layers[sl];
              if (subLyr && subLyr.visible && !subLyr.locked) {
                collectLayerStrokedItems(subLyr, outList);
              }
            }
          }
        } catch (_collectErr) {}
      };

      // Expand stroked paths per top-level layer so layer hierarchy never breaks
      for (var lIdx = 0; lIdx < doc.layers.length; lIdx++) {
        var topLayer = doc.layers[lIdx];
        if (!topLayer || !topLayer.visible || topLayer.locked) continue;
        var layerStroked = [];
        collectLayerStrokedItems(topLayer, layerStroked);
        if (layerStroked.length > 0) {
          expandedCount += layerStroked.length;
          doc.selection = layerStroked;
          // CRITICAL ORDER: Live Outline Stroke FIRST, then expandStyle SECOND
          app.executeMenuCommand('Live Outline Stroke');
          app.executeMenuCommand('expandStyle');
          doc.selection = null;
        }
      }
      doc.selection = null;
    } catch (_expandErr) {
      try {
        doc.selection = null;
      } catch (_ignoreSel) {}
    }
    return expandedCount;
  }

  function outlineAllTextFrames(doc) {
    var outlined = 0;
    try {
      if (!doc || !doc.textFrames || doc.textFrames.length === 0) return 0;
      for (var t = doc.textFrames.length - 1; t >= 0; t--) {
        try {
          var tf = doc.textFrames[t];
          if (tf && !tf.locked && !tf.hidden) {
            tf.createOutline();
            outlined++;
          }
        } catch (_tfErr) {}
      }
    } catch (_txtErr) {}
    return outlined;
  }

  function readBlendingModeSafe(item) {
    if (!item) return null;
    try {
      return item.blendingMode;
    } catch (_readErr) {
      return null;
    }
  }

  /**
   * Restores Illustrator BlendModes.SCREEN and BlendModes.MULTIPLY recursively across all
   * layers, sublayers, groupItems, pathItems, and compoundPathItems based on deterministic ID suffixes.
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

    function walkContainer(container, inheritedLayerSpec) {
      if (!container) return;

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
  // Artboard Alignment, Non-Destructive Bleed Clipping & Bounds Measurement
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
    var rect = ab.artboardRect;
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

    function walkVisibleContainer(container) {
      if (!container) return;

      try {
        if (container.layers && container.layers.length > 0) {
          for (var l = 0; l < container.layers.length; l++) {
            var sub = container.layers[l];
            if (sub.visible) walkVisibleContainer(sub);
          }
        }
      } catch (_wlErr) {}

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

  // =========================================================================
  // Pure In-Memory ES3 Transparency & Blend Baking Engine (Runs Before EPS-10)
  // =========================================================================

  function clamp255(v) {
    var r = Math.round(v);
    if (r < 0) return 0;
    if (r > 255) return 255;
    return r;
  }

  function clampUnit(v) {
    if (v < 0) return 0;
    if (v > 1) return 1;
    return v;
  }

  function makeRgbColor(r, g, b) {
    var c = new RGBColor();
    c.red = clamp255(r);
    c.green = clamp255(g);
    c.blue = clamp255(b);
    return c;
  }

  function extractRgbSafe(colorObj) {
    if (!colorObj) return null;
    try {
      var tn = colorObj.typename;
      if (tn === 'RGBColor') {
        return { r: colorObj.red, g: colorObj.green, b: colorObj.blue };
      }
      if (tn === 'GrayColor') {
        var v = clamp255(255.0 * (1.0 - (colorObj.gray / 100.0)));
        return { r: v, g: v, b: v };
      }
      if (tn === 'CMYKColor') {
        var c = colorObj.cyan / 100.0;
        var m = colorObj.magenta / 100.0;
        var y = colorObj.yellow / 100.0;
        var k = colorObj.black / 100.0;
        return {
          r: clamp255(255.0 * (1.0 - c) * (1.0 - k)),
          g: clamp255(255.0 * (1.0 - m) * (1.0 - k)),
          b: clamp255(255.0 * (1.0 - y) * (1.0 - k))
        };
      }
      if (tn === 'SpotColor' && colorObj.spot && colorObj.spot.color) {
        var base = extractRgbSafe(colorObj.spot.color);
        if (!base) return null;
        var tint = typeof colorObj.tint === 'number' ? clampUnit(colorObj.tint / 100.0) : 1.0;
        return {
          r: clamp255(255.0 + tint * (base.r - 255.0)),
          g: clamp255(255.0 + tint * (base.g - 255.0)),
          b: clamp255(255.0 + tint * (base.b - 255.0))
        };
      }
    } catch (_colErr) {}
    return null;
  }

  function normalizeBlendKey(bm) {
    if (!bm || typeof BlendModes === 'undefined' || bm === BlendModes.NORMAL) return 'normal';
    try {
      if (bm === BlendModes.SCREEN) return 'screen';
      if (bm === BlendModes.MULTIPLY) return 'multiply';
      if (bm === BlendModes.DARKEN) return 'darken';
      if (bm === BlendModes.LIGHTEN) return 'lighten';
      if (bm === BlendModes.OVERLAY) return 'overlay';
      if (bm === BlendModes.SOFTLIGHT) return 'softlight';
      if (bm === BlendModes.HARDLIGHT) return 'hardlight';
      if (bm === BlendModes.COLORDODGE) return 'colordodge';
      if (bm === BlendModes.COLORBURN) return 'colorburn';
      if (bm === BlendModes.DIFFERENCE) return 'difference';
      if (bm === BlendModes.EXCLUSION) return 'exclusion';
    } catch (_bmKeyErr) {}
    return 'normal';
  }

  function blendChannel(bg, fg, modeKey) {
    if (modeKey === 'screen') {
      return 255.0 - ((255.0 - bg) * (255.0 - fg)) / 255.0;
    }
    if (modeKey === 'multiply') {
      return (bg * fg) / 255.0;
    }
    if (modeKey === 'darken') {
      return bg < fg ? bg : fg;
    }
    if (modeKey === 'lighten') {
      return bg > fg ? bg : fg;
    }
    if (modeKey === 'overlay') {
      return bg < 128.0
        ? (2.0 * bg * fg) / 255.0
        : 255.0 - (2.0 * (255.0 - bg) * (255.0 - fg)) / 255.0;
    }
    if (modeKey === 'hardlight') {
      return fg < 128.0
        ? (2.0 * bg * fg) / 255.0
        : 255.0 - (2.0 * (255.0 - bg) * (255.0 - fg)) / 255.0;
    }
    if (modeKey === 'softlight') {
      var b = bg / 255.0;
      var s = fg / 255.0;
      var out;
      if (s <= 0.5) {
        out = b - (1.0 - 2.0 * s) * b * (1.0 - b);
      } else {
        var d = b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : Math.sqrt(b);
        out = b + (2.0 * s - 1.0) * (d - b);
      }
      return out * 255.0;
    }
    if (modeKey === 'colordodge') {
      if (fg >= 255.0) return 255.0;
      var cd = (bg * 255.0) / Math.max(1.0, 255.0 - fg);
      return cd > 255.0 ? 255.0 : cd;
    }
    if (modeKey === 'colorburn') {
      if (fg <= 0.0) return 0.0;
      var cb = 255.0 - ((255.0 - bg) * 255.0) / Math.max(1.0, fg);
      return cb < 0.0 ? 0.0 : cb;
    }
    if (modeKey === 'difference') {
      return Math.abs(bg - fg);
    }
    if (modeKey === 'exclusion') {
      return bg + fg - (2.0 * bg * fg) / 255.0;
    }
    return fg;
  }

  function compositeRgb(bg, fg, alpha, modeKey) {
    var a = clampUnit(alpha);
    var br = blendChannel(bg.r, fg.r, modeKey);
    var bg2 = blendChannel(bg.g, fg.g, modeKey);
    var bb = blendChannel(bg.b, fg.b, modeKey);
    return {
      r: clamp255(bg.r + a * (br - bg.r)),
      g: clamp255(bg.g + a * (bg2 - bg.g)),
      b: clamp255(bg.b + a * (bb - bg.b))
    };
  }

  function colorChannelDelta(c1, c2) {
    var dr = Math.abs(c1.r - c2.r);
    var dg = Math.abs(c1.g - c2.g);
    var db = Math.abs(c1.b - c2.b);
    return Math.max(dr, Math.max(dg, db));
  }

  function intersectBounds(b1, b2) {
    if (!b1 || b1.length < 4) return b2 ? [b2[0], b2[1], b2[2], b2[3]] : null;
    if (!b2 || b2.length < 4) return [b1[0], b1[1], b1[2], b1[3]];
    var l = Math.max(b1[0], b2[0]);
    var t = Math.min(b1[1], b2[1]);
    var r = Math.min(b1[2], b2[2]);
    var bt = Math.max(b1[3], b2[3]);
    if (l >= r || bt >= t) return null;
    return [l, t, r, bt];
  }

  function boundsArea(b) {
    if (!b || b.length < 4) return 0;
    var w = b[2] - b[0];
    var h = b[1] - b[3];
    return (w > 0 && h > 0) ? (w * h) : 0;
  }

  function pointInBounds(px, py, b) {
    if (!b || b.length < 4) return false;
    return px >= b[0] && px <= b[2] && py <= b[1] && py >= b[3];
  }

  /**
   * Lazily extracts polygon vertices (anchors + curved cubic Bezier midpoints) from a single PathItem.
   * Never called upfront when building backdropIndex[] so 800+ path scenes stay fast.
   */
  function extractPolyFromPathItem(pathItem) {
    if (!pathItem) return null;
    try {
      var pts = pathItem.pathPoints;
      if (!pts || pts.length < 3) return null;
      var poly = [];
      var count = pts.length;
      for (var i = 0; i < count; i++) {
        var p0 = pts[i];
        var a0 = p0.anchor;
        poly.push([a0[0], a0[1]]);

        // Sample cubic Bezier midpoint when segment is curved for accurate arch/leaf/hill hit tests
        var p1 = pts[(i + 1) % count];
        var r0 = p0.rightDirection;
        var l1 = p1.leftDirection;
        var a1 = p1.anchor;
        if (
          Math.abs(r0[0] - a0[0]) > 0.5 ||
          Math.abs(r0[1] - a0[1]) > 0.5 ||
          Math.abs(l1[0] - a1[0]) > 0.5 ||
          Math.abs(l1[1] - a1[1]) > 0.5
        ) {
          var mx = 0.125 * a0[0] + 0.375 * r0[0] + 0.375 * l1[0] + 0.125 * a1[0];
          var my = 0.125 * a0[1] + 0.375 * r0[1] + 0.375 * l1[1] + 0.125 * a1[1];
          poly.push([mx, my]);
        }
      }
      return poly.length >= 3 ? poly : null;
    } catch (_polyErr) {
      return null;
    }
  }

  function extractPolysForItem(item) {
    var polys = [];
    if (!item) return polys;
    try {
      if (item.typename === 'PathItem') {
        var p = extractPolyFromPathItem(item);
        if (p) polys.push(p);
      } else if (item.typename === 'CompoundPathItem' && item.pathItems) {
        for (var c = 0; c < item.pathItems.length; c++) {
          var subP = extractPolyFromPathItem(item.pathItems[c]);
          if (subP) polys.push(subP);
        }
      }
    } catch (_epErr) {}
    return polys;
  }

  function pointInPolygon(px, py, poly) {
    if (!poly || poly.length < 3) return false;
    var inside = false;
    var n = poly.length;
    for (var i = 0, j = n - 1; i < n; j = i++) {
      var xi = poly[i][0];
      var yi = poly[i][1];
      var xj = poly[j][0];
      var yj = poly[j][1];
      var intersect = ((yi > py) !== (yj > py)) &&
        (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-12) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function pointInPolysEvenOdd(px, py, polys) {
    if (!polys || polys.length === 0) return false;
    var hits = 0;
    for (var i = 0; i < polys.length; i++) {
      if (pointInPolygon(px, py, polys[i])) hits++;
    }
    return (hits % 2) === 1;
  }

  function isItemClippableClosed(item) {
    if (!item) return false;
    try {
      if (item.typename === 'PathItem') {
        return item.closed === true && !item.guides && !item.hidden;
      }
      if (item.typename === 'CompoundPathItem') {
        if (!item.pathItems || item.pathItems.length === 0 || item.hidden) return false;
        for (var i = 0; i < item.pathItems.length; i++) {
          var sub = item.pathItems[i];
          if (!sub || sub.closed !== true || sub.guides) return false;
        }
        return true;
      }
    } catch (_clipChkErr) {}
    return false;
  }

  function isIdentityMatrix(m) {
    if (!m) return true;
    try {
      return (
        Math.abs(m.mValueA - 1) < 1e-5 &&
        Math.abs(m.mValueB) < 1e-5 &&
        Math.abs(m.mValueC) < 1e-5 &&
        Math.abs(m.mValueD - 1) < 1e-5 &&
        Math.abs(m.mValueTX) < 1e-5 &&
        Math.abs(m.mValueTY) < 1e-5
      );
    } catch (_idMErr) {
      return true;
    }
  }

  function readMatrixSafe(gc) {
    try {
      if (gc && gc.matrix && !isIdentityMatrix(gc.matrix)) {
        return {
          a: gc.matrix.mValueA,
          b: gc.matrix.mValueB,
          c: gc.matrix.mValueC,
          d: gc.matrix.mValueD,
          tx: gc.matrix.mValueTX,
          ty: gc.matrix.mValueTY
        };
      }
    } catch (_rmErr) {}
    return null;
  }

  function getRepresentativePathItem(item) {
    if (!item) return null;
    try {
      if (item.typename === 'PathItem') return item;
      if (item.typename === 'CompoundPathItem') {
        if (!item.pathItems || item.pathItems.length === 0) return null;
        return item.pathItems[0];
      }
    } catch (_repErr) {}
    return null;
  }

  function buildFillDescriptor(item, itemBounds) {
    var rep = getRepresentativePathItem(item);
    if (!rep) return null;
    try {
      if (rep.filled !== true || !rep.fillColor) return null;
      var fc = rep.fillColor;
      var tn = fc.typename;
      if (tn === 'NoColor') return null;
      if (tn === 'PatternColor') return { kind: 'pattern' };
      if (tn === 'GradientColor') {
        var grad = fc.gradient;
        if (!grad || !grad.gradientStops || grad.gradientStops.length === 0) return null;
        var stops = [];
        var hasAlphaStops = false;
        for (var i = 0; i < grad.gradientStops.length; i++) {
          var st = grad.gradientStops[i];
          var rgb = extractRgbSafe(st.color) || { r: 0, g: 0, b: 0 };
          var stOp = (typeof st.opacity === 'number') ? clampUnit(st.opacity / 100.0) : 1.0;
          if (stOp < 0.999) hasAlphaStops = true;
          var mp = (typeof st.midPoint === 'number' && !isNaN(st.midPoint)) ? st.midPoint : 50;
          if (mp < 13) mp = 13;
          if (mp > 87) mp = 87;
          stops.push({
            rampPoint: typeof st.rampPoint === 'number' ? st.rampPoint : (i * 100 / Math.max(1, grad.gradientStops.length - 1)),
            midPoint: mp,
            rgb: rgb,
            opacity: stOp
          });
        }
        stops.sort(function (a, b) { return a.rampPoint - b.rampPoint; });

        var origin = null;
        try {
          if (fc.origin && fc.origin.length >= 2) {
            origin = [fc.origin[0], fc.origin[1]];
          }
        } catch (_oErr) {}
        var angle = 0;
        var length = 0;
        try { angle = typeof fc.angle === 'number' ? fc.angle : 0; } catch (_aErr) {}
        try { length = typeof fc.length === 'number' ? fc.length : 0; } catch (_lErr) {}

        return {
          kind: 'gradient',
          isRadial: grad.type === GradientType.RADIAL,
          origin: origin,
          angle: angle,
          length: length,
          matrix: readMatrixSafe(fc),
          stops: stops,
          hasAlphaStops: hasAlphaStops,
          bounds: itemBounds
        };
      }
      var solidRgb = extractRgbSafe(fc);
      if (solidRgb) {
        return { kind: 'solid', rgb: solidRgb };
      }
    } catch (_fdErr) {}
    return null;
  }

  function evaluateGradientDescAt(desc, px, py) {
    if (!desc || !desc.stops || desc.stops.length === 0) return { r: 255, g: 255, b: 255 };
    var stops = desc.stops;
    if (stops.length === 1) return stops[0].rgb;

    var ox = desc.origin ? desc.origin[0] : (desc.bounds ? (desc.bounds[0] + desc.bounds[2]) * 0.5 : px);
    var oy = desc.origin ? desc.origin[1] : (desc.bounds ? (desc.bounds[1] + desc.bounds[3]) * 0.5 : py);
    var t = 0.5;

    if (!desc.isRadial) {
      var rad = (desc.angle || 0) * Math.PI / 180.0;
      var len = desc.length > 1e-4
        ? desc.length
        : (desc.bounds ? Math.max(desc.bounds[2] - desc.bounds[0], desc.bounds[1] - desc.bounds[3]) : 1);
      var vx = len * Math.cos(rad);
      var vy = len * Math.sin(rad);
      if (desc.matrix) {
        var mvx = desc.matrix.a * vx + desc.matrix.c * vy;
        var mvy = desc.matrix.b * vx + desc.matrix.d * vy;
        vx = mvx;
        vy = mvy;
      }
      var len2 = vx * vx + vy * vy;
      if (len2 > 1e-4) {
        t = ((px - ox) * vx + (py - oy) * vy) / len2;
      }
    } else {
      var dx = px - ox;
      var dy = py - oy;
      var ux = dx;
      var uy = dy;
      if (desc.matrix) {
        var det = desc.matrix.a * desc.matrix.d - desc.matrix.b * desc.matrix.c;
        if (Math.abs(det) > 1e-6) {
          ux = (desc.matrix.d * dx - desc.matrix.c * dy) / det;
          uy = (-desc.matrix.b * dx + desc.matrix.a * dy) / det;
        }
      }
      var radLen = desc.length > 1e-4
        ? desc.length
        : (desc.bounds ? Math.max(desc.bounds[2] - desc.bounds[0], desc.bounds[1] - desc.bounds[3]) * 0.5 : 1);
      t = Math.sqrt(ux * ux + uy * uy) / Math.max(1e-4, radLen);
    }

    t = clampUnit(t) * 100.0;
    if (t <= stops[0].rampPoint) return stops[0].rgb;
    if (t >= stops[stops.length - 1].rampPoint) return stops[stops.length - 1].rgb;

    for (var i = 0; i < stops.length - 1; i++) {
      var s0 = stops[i];
      var s1 = stops[i + 1];
      if (t >= s0.rampPoint && t <= s1.rampPoint) {
        var span = s1.rampPoint - s0.rampPoint;
        var localT = span > 1e-4 ? (t - s0.rampPoint) / span : 0;
        var mp = s0.midPoint;
        if (mp && Math.abs(mp - 50) > 0.5) {
          var mpFrac = mp / 100.0;
          if (mpFrac > 0.05 && mpFrac < 0.95) {
            localT = Math.pow(clampUnit(localT), Math.log(0.5) / Math.log(mpFrac));
          }
        }
        return {
          r: clamp255(s0.rgb.r + (s1.rgb.r - s0.rgb.r) * localT),
          g: clamp255(s0.rgb.g + (s1.rgb.g - s0.rgb.g) * localT),
          b: clamp255(s0.rgb.b + (s1.rgb.b - s0.rgb.b) * localT)
        };
      }
    }
    return stops[0].rgb;
  }

  function computeLinearStopWorldPoint(desc, rampPoint) {
    var b = desc.bounds;
    var cx = b ? (b[0] + b[2]) * 0.5 : 0;
    var cy = b ? (b[1] + b[3]) * 0.5 : 0;
    if (!desc || desc.isRadial || !desc.origin || !(desc.length > 1e-4)) {
      return { x: cx, y: cy };
    }
    var rad = (desc.angle || 0) * Math.PI / 180.0;
    var vx = desc.length * Math.cos(rad);
    var vy = desc.length * Math.sin(rad);
    if (desc.matrix) {
      var mvx = desc.matrix.a * vx + desc.matrix.c * vy;
      var mvy = desc.matrix.b * vx + desc.matrix.d * vy;
      vx = mvx;
      vy = mvy;
    }
    var frac = clampUnit(rampPoint / 100.0);
    var sx = desc.origin[0] + vx * frac;
    var sy = desc.origin[1] + vy * frac;
    if (b) {
      if (sx < b[0]) sx = b[0];
      if (sx > b[2]) sx = b[2];
      if (sy > b[1]) sy = b[1];
      if (sy < b[3]) sy = b[3];
    }
    return { x: sx, y: sy };
  }

  /**
   * Safely clones a GradientColor into a brand-new `doc.gradients.add()` swatch so shared
   * gradients are never mutated in place. Reuses Illustrator's 2 default stops, adds only
   * `srcCount - 2` stops, clamps midPoints to [13, 87], forces every stop opacity = 100,
   * and guards `GradientColor.matrix` assignment inside try/catch.
   */
  function cloneAndBakeGradientColor(doc, origFillColor, srcStops, bakeStopRgbFn) {
    var origGrad = origFillColor.gradient;
    var newGrad = doc.gradients.add();
    newGrad.type = origGrad.type;

    var count = srcStops.length;
    if (count < 2) {
      var singleRgb = bakeStopRgbFn(srcStops[0], 0);
      newGrad.gradientStops[0].rampPoint = 0;
      newGrad.gradientStops[0].opacity = 100;
      newGrad.gradientStops[0].color = makeRgbColor(singleRgb.r, singleRgb.g, singleRgb.b);
      newGrad.gradientStops[1].rampPoint = 100;
      newGrad.gradientStops[1].opacity = 100;
      newGrad.gradientStops[1].color = makeRgbColor(singleRgb.r, singleRgb.g, singleRgb.b);
    } else {
      // Illustrator initializes every new Gradient with 2 default stops
      for (var a = 2; a < count; a++) {
        newGrad.gradientStops.add();
      }

      // Compute all baked RGBs first
      var bakedList = [];
      for (var i = 0; i < count; i++) {
        bakedList.push({
          rampPoint: srcStops[i].rampPoint,
          midPoint: srcStops[i].midPoint,
          rgb: bakeStopRgbFn(srcStops[i], i)
        });
      }

      // Snapshot stop references so Illustrator reordering during rampPoint edits cannot swap colors
      var stopRefs = [];
      for (var r = 0; r < count; r++) {
        stopRefs.push(newGrad.gradientStops[r]);
      }

      // Assign endpoints first (0 and last), then interior stops
      stopRefs[0].rampPoint = bakedList[0].rampPoint;
      stopRefs[0].opacity = 100;
      stopRefs[0].color = makeRgbColor(bakedList[0].rgb.r, bakedList[0].rgb.g, bakedList[0].rgb.b);

      stopRefs[count - 1].rampPoint = bakedList[count - 1].rampPoint;
      stopRefs[count - 1].opacity = 100;
      stopRefs[count - 1].color = makeRgbColor(
        bakedList[count - 1].rgb.r,
        bakedList[count - 1].rgb.g,
        bakedList[count - 1].rgb.b
      );

      for (var k = 1; k < count - 1; k++) {
        stopRefs[k].rampPoint = bakedList[k].rampPoint;
        stopRefs[k].opacity = 100;
        stopRefs[k].color = makeRgbColor(bakedList[k].rgb.r, bakedList[k].rgb.g, bakedList[k].rgb.b);
      }

      // Apply midPoints in a clean second pass (clamped 13..87 to avoid Illustrator invalid-param errors)
      for (var m = 0; m < count - 1; m++) {
        try {
          var mp = bakedList[m].midPoint;
          if (mp < 13) mp = 13;
          if (mp > 87) mp = 87;
          stopRefs[m].midPoint = mp;
        } catch (_mpErr) {}
      }
    }

    var newGc = new GradientColor();
    newGc.gradient = newGrad;
    try { newGc.origin = origFillColor.origin; } catch (_oSetErr) {}
    try { newGc.angle = origFillColor.angle; } catch (_aSetErr) {}
    try { newGc.length = origFillColor.length; } catch (_lSetErr) {}
    try { newGc.hiliteAngle = origFillColor.hiliteAngle; } catch (_haSetErr) {}
    try { newGc.hiliteLength = origFillColor.hiliteLength; } catch (_hlSetErr) {}
    try {
      if (origFillColor.matrix && !isIdentityMatrix(origFillColor.matrix)) {
        newGc.matrix = origFillColor.matrix;
      }
    } catch (_matSetErr) {}

    return newGc;
  }

  function applyFillColorToItem(item, newColor) {
    if (!item || !newColor) return;
    try {
      if (item.typename === 'PathItem') {
        item.filled = true;
        item.fillColor = newColor;
      } else if (item.typename === 'CompoundPathItem' && item.pathItems && item.pathItems.length > 0) {
        for (var i = 0; i < item.pathItems.length; i++) {
          item.pathItems[i].filled = true;
          item.pathItems[i].fillColor = newColor;
        }
      }
    } catch (_afErr) {}
  }

  function resetItemOpacityAndBlend(item) {
    if (!item) return;
    try { item.opacity = 100; } catch (_opResetErr) {}
    try { item.blendingMode = BlendModes.NORMAL; } catch (_bmResetErr) {}
    try {
      if (item.typename === 'CompoundPathItem' && item.pathItems) {
        for (var i = 0; i < item.pathItems.length; i++) {
          try { item.pathItems[i].opacity = 100; } catch (_subOpErr) {}
          try { item.pathItems[i].blendingMode = BlendModes.NORMAL; } catch (_subBmErr) {}
        }
      }
    } catch (_cpResetErr) {}
  }

  function markItemAsClippingMask(item) {
    if (!item) return false;
    try {
      if (item.typename === 'PathItem') {
        item.filled = false;
        item.stroked = false;
        item.opacity = 100;
        item.blendingMode = BlendModes.NORMAL;
        item.clipping = true;
        return true;
      }
      if (item.typename === 'CompoundPathItem' && item.pathItems && item.pathItems.length > 0) {
        item.opacity = 100;
        item.blendingMode = BlendModes.NORMAL;
        for (var i = 0; i < item.pathItems.length; i++) {
          var sub = item.pathItems[i];
          sub.filled = false;
          sub.stroked = false;
          sub.opacity = 100;
          sub.blendingMode = BlendModes.NORMAL;
          sub.clipping = true;
        }
        return true;
      }
    } catch (_mkClipErr) {}
    return false;
  }

  /**
   * Main In-Memory EPS-10 Transparency & Blend Baking Engine.
   * Runs strictly AFTER .JPG and .AI have been saved, and BEFORE .EPS 10 is saved.
   * Mutates `doc` in-memory to 100% opaque RGB vectors (HasVisibleTransparency: False).
   */
  function bakeTransparencyAndBlendsForEps10(doc) {
    var stats = {
      bakedItems: 0,
      clipSplits: 0,
      droppedWashes: 0,
      droppedZeroAlpha: 0,
      sweptResiduals: 0
    };

    var abRect = doc.artboards[doc.artboards.getActiveArtboardIndex()].artboardRect;
    var abBounds = [
      Math.min(abRect[0], abRect[2]),
      Math.max(abRect[1], abRect[3]),
      Math.max(abRect[0], abRect[2]),
      Math.min(abRect[1], abRect[3])
    ];
    var artboardArea = Math.max(1.0, boundsArea(abBounds));

    // Progressive opaque backdrop spatial index (built bottom-to-top in exact painter's order).
    // Stores ONLY lightweight metadata upfront; `polys` is lazily extracted on AABB hits.
    var backdropIndex = [];
    var fallbackBgRgb = { r: 255, g: 255, b: 255 };

    function pointInClipEntry(clipEntry, px, py) {
      if (!clipEntry) return true;
      if (!pointInBounds(px, py, clipEntry.bounds)) return false;
      if (clipEntry.polys === null) {
        clipEntry.polys = extractPolysForItem(clipEntry.item);
      }
      if (!clipEntry.polys || clipEntry.polys.length === 0) return true;
      return pointInPolysEvenOdd(px, py, clipEntry.polys);
    }

    function pointInBackdropEntry(entry, px, py) {
      if (!pointInBounds(px, py, entry.effBounds)) return false;

      if (entry.ancestorClipEntries && entry.ancestorClipEntries.length > 0) {
        for (var c = 0; c < entry.ancestorClipEntries.length; c++) {
          if (!pointInClipEntry(entry.ancestorClipEntries[c], px, py)) {
            return false;
          }
        }
      }

      // Lazy COM pathPoints extraction — only executed when (px, py) passes AABB + clipBounds
      if (entry.polys === null) {
        entry.polys = extractPolysForItem(entry.item);
      }
      if (!entry.polys || entry.polys.length === 0) return true;
      return pointInPolysEvenOdd(px, py, entry.polys);
    }

    function evaluateEntryColorAt(entry, px, py) {
      if (!entry || !entry.fillDesc) return fallbackBgRgb;
      if (entry.fillDesc.kind === 'solid') return entry.fillDesc.rgb;
      if (entry.fillDesc.kind === 'gradient') return evaluateGradientDescAt(entry.fillDesc, px, py);
      return fallbackBgRgb;
    }

    function sampleBackdropAt(px, py) {
      for (var i = backdropIndex.length - 1; i >= 0; i--) {
        var entry = backdropIndex[i];
        if (pointInBackdropEntry(entry, px, py)) {
          return {
            rgb: evaluateEntryColorAt(entry, px, py),
            entryIndex: i,
            entry: entry
          };
        }
      }
      return {
        rgb: fallbackBgRgb,
        entryIndex: -1,
        entry: null
      };
    }

    function registerOpaqueBackdrop(item, visBounds, clipBounds, ancestorClipEntries, fillDesc) {
      if (!fillDesc || fillDesc.kind === 'pattern') return;
      var effBounds = intersectBounds(visBounds, clipBounds);
      if (!effBounds) return;
      var entry = {
        item: item,
        visibleBounds: visBounds,
        clipBounds: clipBounds,
        effBounds: effBounds,
        ancestorClipEntries: ancestorClipEntries,
        fillDesc: fillDesc,
        polys: null // Lazy! Populated only if probed
      };
      backdropIndex.push(entry);

      // Update artboard fallback color from the first full-canvas opaque background rect
      if (backdropIndex.length <= 3 && boundsArea(effBounds) >= artboardArea * 0.85) {
        var cx = (abBounds[0] + abBounds[2]) * 0.5;
        var cy = (abBounds[1] + abBounds[3]) * 0.5;
        fallbackBgRgb = evaluateEntryColorAt(entry, cx, cy);
      }
    }

    function buildProbePoints(item, itemBounds) {
      var l = itemBounds[0];
      var t = itemBounds[1];
      var r = itemBounds[2];
      var bt = itemBounds[3];
      var w = r - l;
      var h = t - bt;
      var cx = l + w * 0.5;
      var cy = bt + h * 0.5;

      var candidates = [
        [cx, cy],
        [l + w * 0.25, bt + h * 0.25],
        [l + w * 0.75, bt + h * 0.25],
        [l + w * 0.25, bt + h * 0.75],
        [l + w * 0.75, bt + h * 0.75],
        [cx, bt + h * 0.12],
        [cx, bt + h * 0.88],
        [l + w * 0.12, cy],
        [l + w * 0.88, cy]
      ];

      // Filter probes to points actually inside the overlay polygon when possible
      var itemPolys = extractPolysForItem(item);
      if (!itemPolys || itemPolys.length === 0) return candidates;

      var insidePts = [];
      for (var i = 0; i < candidates.length; i++) {
        if (pointInPolysEvenOdd(candidates[i][0], candidates[i][1], itemPolys)) {
          insidePts.push(candidates[i]);
        }
      }
      return insidePts.length > 0 ? insidePts : [[cx, cy]];
    }

    /**
     * Wraps a newly created/duplicated item inside duplicates of `ancestorClipEntries`
     * (up to TIER2_MAX_ANCESTOR_CLIPS = 2 levels deep) so clipped backdrop elements
     * (e.g., lake reflections, window/arch interiors) NEVER spill outside their original masks.
     */
    function placeWithAncestorClips(targetContainer, itemToWrap, ancestorClipEntries) {
      if (!ancestorClipEntries || ancestorClipEntries.length === 0) {
        return true;
      }

      var host = targetContainer;
      var createdClipGroups = [];
      for (var c = 0; c < ancestorClipEntries.length; c++) {
        // host.groupItems.add() inserts clipGrp directly inside host at index 0 (frontmost)
        var clipGrp = host.groupItems.add();
        clipGrp.name = 'Ancestor_Clip_' + (c + 1);
        clipGrp.opacity = 100;
        clipGrp.blendingMode = BlendModes.NORMAL;
        createdClipGroups.push({ grp: clipGrp, maskItem: ancestorClipEntries[c].item });
        host = clipGrp;
      }

      itemToWrap.move(host, ElementPlacement.PLACEATBEGINNING);

      // Apply masks innermost-to-outermost so every level is strictly clipped
      for (var m = createdClipGroups.length - 1; m >= 0; m--) {
        var pair = createdClipGroups[m];
        var dupMask = pair.maskItem.duplicate(pair.grp, ElementPlacement.PLACEATBEGINNING);
        if (!markItemAsClippingMask(dupMask)) return false;
        pair.grp.clipped = true;
        if (pair.grp.clipped !== true) return false;
      }
      return true;
    }

    /**
     * Tier 2: Pure-Vector Clip-Partitioning for wide translucent overlays crossing
     * strongly contrasting backdrop regions. Atomic try/catch rollback to Tier 1 on any error.
     */
    function tryClipPartitionOverlay(parentContainer, overlayItem, overlayBounds, overlayFillDesc, effAlpha, blendKey) {
      // Safeguard: Overlay MUST be a verified closed PathItem or closed CompoundPathItem
      if (!isItemClippableClosed(overlayItem)) return false;
      if (!overlayFillDesc || (overlayFillDesc.kind !== 'solid' && overlayFillDesc.kind !== 'gradient')) {
        return false;
      }

      var isGradOverlay = (overlayFillDesc.kind === 'gradient');
      var overlayRep = getRepresentativePathItem(overlayItem);
      if (!overlayRep) return false;

      // Collect overlapping significant backdrop entries in exact back-to-front Z-order
      var overlaps = [];
      for (var i = 0; i < backdropIndex.length; i++) {
        var bEntry = backdropIndex[i];
        var ovRect = intersectBounds(overlayBounds, bEntry.effBounds);
        if (!ovRect) continue;
        if (boundsArea(ovRect) < 4.0) continue; // Ignore sub-2pt micro-specks

        // Ancestor-clip safeguard: allow up to 2 clean closed ancestor clip levels; deeper -> Tier 1
        var ancClips = bEntry.ancestorClipEntries || [];
        if (ancClips.length > TIER2_MAX_ANCESTOR_CLIPS) return false;
        for (var ac = 0; ac < ancClips.length; ac++) {
          if (!isItemClippableClosed(ancClips[ac].item)) return false;
        }

        // For Sub-case 2B (gradient overlay), each overlapping B_i is used as a sub-clip mask
        if (isGradOverlay && !isItemClippableClosed(bEntry.item)) {
          return false;
        }

        overlaps.push({ entry: bEntry, ovRect: ovRect });
        if (overlaps.length > TIER2_MAX_OVERLAPS) {
          return false; // Exceeds complexity cap -> caller handles Tier 3 or Tier 1
        }
      }

      if (overlaps.length < 2) return false;

      var wasParentClipped = false;
      try {
        wasParentClipped = (parentContainer.typename === 'GroupItem' && parentContainer.clipped === true);
      } catch (_pcErr) {}

      var partGrp = null;
      try {
        partGrp = parentContainer.groupItems.add();
        partGrp.name = (overlayItem.name ? String(overlayItem.name) : 'Overlay') + '_BakedSplit';
        partGrp.move(overlayItem, ElementPlacement.PLACEBEFORE);
        if (wasParentClipped) {
          try { parentContainer.clipped = true; } catch (_pcReErr) {}
        }
        partGrp.opacity = 100;
        partGrp.blendingMode = BlendModes.NORMAL;

        for (var j = 0; j < overlaps.length; j++) {
          var bItem = overlaps[j].entry.item;
          var bDesc = overlaps[j].entry.fillDesc;
          var bAncClips = overlaps[j].entry.ancestorClipEntries || [];
          var ovRect2 = overlaps[j].ovRect;

          if (!isGradOverlay) {
            // Sub-case 2A: Solid translucent overlay O over solid or gradient backdrop B_i
            var dupB = bItem.duplicate(partGrp, ElementPlacement.PLACEATBEGINNING);
            resetItemOpacityAndBlend(dupB);
            // Remove stroke on duplicate so only the filled surface receives the overlay tint
            try {
              if (dupB.typename === 'PathItem') {
                dupB.stroked = false;
              } else if (dupB.typename === 'CompoundPathItem' && dupB.pathItems) {
                for (var ds = 0; ds < dupB.pathItems.length; ds++) {
                  dupB.pathItems[ds].stroked = false;
                }
              }
            } catch (_noStErr) {}

            if (bDesc.kind === 'solid') {
              var bakedSolid = compositeRgb(bDesc.rgb, overlayFillDesc.rgb, effAlpha, blendKey);
              applyFillColorToItem(dupB, makeRgbColor(bakedSolid.r, bakedSolid.g, bakedSolid.b));
            } else if (bDesc.kind === 'gradient') {
              var dupBRep = getRepresentativePathItem(dupB);
              if (!dupBRep || !dupBRep.fillColor || dupBRep.fillColor.typename !== 'GradientColor') {
                throw new Error('Unexpected backdrop gradient state');
              }
              var bakedGradB = cloneAndBakeGradientColor(
                doc,
                dupBRep.fillColor,
                bDesc.stops,
                function (stopInfo) {
                  return compositeRgb(stopInfo.rgb, overlayFillDesc.rgb, effAlpha, blendKey);
                }
              );
              applyFillColorToItem(dupB, bakedGradB);
            }

            if (bAncClips.length > 0) {
              if (!placeWithAncestorClips(partGrp, dupB, bAncClips)) {
                throw new Error('Ancestor clip wrap failed');
              }
            }
          } else {
            // Sub-case 2B: Gradient translucent overlay O (e.g. fading sunbeam) over backdrop B_i
            var ovCx = (ovRect2[0] + ovRect2[2]) * 0.5;
            var ovCy = (ovRect2[1] + ovRect2[3]) * 0.5;
            var sampledBg = evaluateEntryColorAt(overlaps[j].entry, ovCx, ovCy);

            var subClipGrp = partGrp.groupItems.add();
            subClipGrp.name = 'Region_Split_' + (j + 1);
            subClipGrp.opacity = 100;
            subClipGrp.blendingMode = BlendModes.NORMAL;

            var dupOverlay = overlayItem.duplicate(subClipGrp, ElementPlacement.PLACEATBEGINNING);
            resetItemOpacityAndBlend(dupOverlay);
            var dupOvRep = getRepresentativePathItem(dupOverlay);
            if (!dupOvRep || !dupOvRep.fillColor || dupOvRep.fillColor.typename !== 'GradientColor') {
              throw new Error('Unexpected overlay gradient state');
            }
            var bakedGradO = cloneAndBakeGradientColor(
              doc,
              dupOvRep.fillColor,
              overlayFillDesc.stops,
              function (stopInfo) {
                return compositeRgb(sampledBg, stopInfo.rgb, effAlpha * stopInfo.opacity, blendKey);
              }
            );
            applyFillColorToItem(dupOverlay, bakedGradO);

            var dupBClip = bItem.duplicate(subClipGrp, ElementPlacement.PLACEATBEGINNING);
            if (!markItemAsClippingMask(dupBClip)) {
              throw new Error('Backdrop clip mask failed');
            }
            subClipGrp.clipped = true;
            if (subClipGrp.clipped !== true) {
              throw new Error('Sub-clip did not activate');
            }

            if (bAncClips.length > 0) {
              if (!placeWithAncestorClips(partGrp, subClipGrp, bAncClips)) {
                throw new Error('Ancestor clip wrap failed on sub-clip');
              }
            }
          }
        }

        // Apply outer clipping mask = exact duplicate of overlay O LAST (at PLACEATBEGINNING)
        var outerClip = overlayItem.duplicate(partGrp, ElementPlacement.PLACEATBEGINNING);
        if (!markItemAsClippingMask(outerClip)) {
          throw new Error('Outer clip mask failed');
        }
        partGrp.clipped = true;
        if (partGrp.clipped !== true) {
          throw new Error('Outer partition group did not clip');
        }

        // Success! Remove original translucent overlay
        overlayItem.remove();
        stats.clipSplits++;
        stats.bakedItems++;
        return true;
      } catch (_splitErr) {
        // Atomic rollback: remove partial group so an unclipped group can NEVER flood the canvas
        if (partGrp) {
          try { partGrp.remove(); } catch (_rbErr) {}
        }
        if (wasParentClipped) {
          try { parentContainer.clipped = true; } catch (_pcRbErr) {}
        }
        return false;
      }
    }

    /**
     * Tier 1: Direct mathematical in-place baking against local Z-order backdrop.
     */
    function bakeItemInPlaceTier1(item, visBounds, clipBounds, ancestorClipEntries, fillDesc, effAlpha, blendKey, centerBg) {
      var rep = getRepresentativePathItem(item);
      if (fillDesc && fillDesc.kind === 'solid') {
        var bakedSolid = compositeRgb(centerBg, fillDesc.rgb, effAlpha, blendKey);
        applyFillColorToItem(item, makeRgbColor(bakedSolid.r, bakedSolid.g, bakedSolid.b));
      } else if (fillDesc && fillDesc.kind === 'gradient' && rep && rep.fillColor && rep.fillColor.typename === 'GradientColor') {
        var newGc = cloneAndBakeGradientColor(
          doc,
          rep.fillColor,
          fillDesc.stops,
          function (stopInfo) {
            var stopBg = centerBg;
            // For linear gradients, sample backdrop at EACH stop's actual world point along the axis!
            if (!fillDesc.isRadial) {
              var sp = computeLinearStopWorldPoint(fillDesc, stopInfo.rampPoint);
              stopBg = sampleBackdropAt(sp.x, sp.y).rgb;
            }
            return compositeRgb(stopBg, stopInfo.rgb, effAlpha * stopInfo.opacity, blendKey);
          }
        );
        applyFillColorToItem(item, newGc);
      }

      // Defensive: if any unexpanded stroke still exists on the item, bake its stroke color too
      try {
        if (rep && rep.stroked === true && rep.strokeColor && rep.strokeColor.typename !== 'NoColor') {
          var stRgb = extractRgbSafe(rep.strokeColor);
          if (stRgb) {
            var bakedSt = compositeRgb(centerBg, stRgb, effAlpha, blendKey);
            var stCol = makeRgbColor(bakedSt.r, bakedSt.g, bakedSt.b);
            if (item.typename === 'PathItem') {
              item.strokeColor = stCol;
            } else if (item.typename === 'CompoundPathItem' && item.pathItems) {
              for (var si = 0; si < item.pathItems.length; si++) {
                item.pathItems[si].strokeColor = stCol;
              }
            }
          }
        }
      } catch (_stBakeErr) {}

      resetItemOpacityAndBlend(item);
      stats.bakedItems++;

      // Register newly baked opaque item in backdropIndex[] so higher overlays composite over it!
      var updatedDesc = buildFillDescriptor(item, visBounds);
      if (updatedDesc) {
        registerOpaqueBackdrop(item, visBounds, clipBounds, ancestorClipEntries, updatedDesc);
      }
    }

    function processLeafItem(parentContainer, item, inheritedAlpha, inheritedBlendKey, clipBounds, ancestorClipEntries) {
      if (!item) return;
      try {
        if (item.hidden || item.guides) return;
        if (item.typename === 'PathItem' && item.clipping === true) return;
        if (item.typename === 'CompoundPathItem') {
          if (!item.pathItems || item.pathItems.length === 0) return;
          if (item.pathItems[0].clipping === true) return;
        }
      } catch (_skipLeafErr) {
        return;
      }

      var ownOp = 1.0;
      try {
        if (typeof item.opacity === 'number') ownOp = clampUnit(item.opacity / 100.0);
      } catch (_ownOpErr) {}
      var ownBlendKey = normalizeBlendKey(readBlendingModeSafe(item));

      var effAlpha = inheritedAlpha * ownOp;
      var effBlendKey = ownBlendKey !== 'normal' ? ownBlendKey : inheritedBlendKey;

      var visBounds = null;
      try {
        visBounds = item.visibleBounds;
      } catch (_vbErr) {}
      if (!visBounds || visBounds.length < 4) {
        resetItemOpacityAndBlend(item);
        return;
      }

      var fillDesc = buildFillDescriptor(item, visBounds);

      // Safeguard: PatternColor — do not throw; reset opacity/blend cleanly
      if (fillDesc && fillDesc.kind === 'pattern') {
        resetItemOpacityAndBlend(item);
        return;
      }

      // Skip unfilled / NoColor items from fill baking and backdropIndex[] (still reset opacity/blend)
      var rep = getRepresentativePathItem(item);
      var hasVisibleStroke = false;
      try {
        hasVisibleStroke = Boolean(rep && rep.stroked === true && rep.strokeColor && rep.strokeColor.typename !== 'NoColor');
      } catch (_hsErr) {}

      if (!fillDesc && !hasVisibleStroke) {
        resetItemOpacityAndBlend(item);
        return;
      }

      var hasAlphaStops = Boolean(fillDesc && fillDesc.kind === 'gradient' && fillDesc.hasAlphaStops);
      var needsBake = (effAlpha < 0.999) || (effBlendKey !== 'normal') || hasAlphaStops;

      // Drop completely invisible zero-alpha items instead of baking them opaque
      if (effAlpha <= 0.004) {
        try {
          item.remove();
          stats.droppedZeroAlpha++;
        } catch (_rmZeroErr) {
          resetItemOpacityAndBlend(item);
        }
        return;
      }

      if (!needsBake) {
        // Already 100% opaque normal blend -> register lazily into backdropIndex[]
        if (fillDesc) {
          registerOpaqueBackdrop(item, visBounds, clipBounds, ancestorClipEntries, fillDesc);
        }
        return;
      }

      // Multi-point backdrop probe across the translucent/blended item
      var probes = buildProbePoints(item, visBounds);
      var samples = [];
      var hitEntryMap = {};
      var distinctHitCount = 0;
      var maxDelta = 0;

      for (var p = 0; p < probes.length; p++) {
        var hit = sampleBackdropAt(probes[p][0], probes[p][1]);
        samples.push(hit.rgb);
        var key = String(hit.entryIndex);
        if (!hitEntryMap[key]) {
          hitEntryMap[key] = true;
          distinctHitCount++;
        }
      }

      for (var s1 = 0; s1 < samples.length; s1++) {
        for (var s2 = s1 + 1; s2 < samples.length; s2++) {
          var d = colorChannelDelta(samples[s1], samples[s2]);
          if (d > maxDelta) maxDelta = d;
        }
      }

      var centerBg = samples.length > 0 ? samples[0] : fallbackBgRgb;
      var effBounds = intersectBounds(visBounds, clipBounds) || visBounds;
      var coverage = boundsArea(effBounds) / artboardArea;

      // TIER 3: Truly imperceptible ultra-faint full-frame wash over high-contrast scene
      if (
        effAlpha < TIER3_MAX_ALPHA &&
        coverage >= TIER3_MIN_COVERAGE &&
        maxDelta >= TIER3_MIN_DELTA &&
        !hasVisibleStroke
      ) {
        try {
          item.remove();
          stats.droppedWashes++;
          return;
        } catch (_dropWashErr) {}
      }

      // TIER 2: Wide / multi-region translucent overlay crossing strongly contrasting backdrops
      if (distinctHitCount >= 2 && maxDelta > TIER1_MAX_DELTA && fillDesc && !hasVisibleStroke) {
        if (tryClipPartitionOverlay(parentContainer, item, visBounds, fillDesc, effAlpha, effBlendKey)) {
          return;
        }
        // If Tier 2 exceeded overlap cap on a very faint large wash, drop cleanly rather than painting an opaque slab
        if (effAlpha < 0.12 && coverage >= 0.35 && maxDelta >= TIER3_MIN_DELTA) {
          try {
            item.remove();
            stats.droppedWashes++;
            return;
          } catch (_dropHiOvErr) {}
        }
      }

      // TIER 1: Uniform / smooth local backdrop (or clean fallback from Tier 2)
      bakeItemInPlaceTier1(
        item,
        visBounds,
        clipBounds,
        ancestorClipEntries,
        fillDesc,
        effAlpha,
        effBlendKey,
        centerBg
      );
    }

    function walkBottomToTop(container, inheritedAlpha, inheritedBlendKey, clipBounds, ancestorClipEntries) {
      if (!container) return;

      // Snapshot direct pageItems in back-to-front painter's order (length - 1 down to 0)
      var directItems = [];
      try {
        if (container.pageItems && container.pageItems.length > 0) {
          for (var i = container.pageItems.length - 1; i >= 0; i--) {
            directItems.push(container.pageItems[i]);
          }
        }
      } catch (_snapErr) {}

      // If container is a Layer with sublayers, process sublayers back-to-front first
      try {
        if (container.layers && container.layers.length > 0) {
          for (var sl = container.layers.length - 1; sl >= 0; sl--) {
            var subLyr = container.layers[sl];
            if (!subLyr || !subLyr.visible) continue;
            walkBottomToTop(subLyr, inheritedAlpha, inheritedBlendKey, clipBounds, ancestorClipEntries);
          }
        }
      } catch (_subWalkErr) {}

      for (var d = 0; d < directItems.length; d++) {
        var item = directItems[d];
        if (!item) continue;
        var tn = '';
        try {
          if (item.hidden || item.guides) continue;
          tn = item.typename;
        } catch (_tnErr) {
          continue;
        }

        if (tn === 'GroupItem') {
          var gOp = 1.0;
          try {
            if (typeof item.opacity === 'number') gOp = clampUnit(item.opacity / 100.0);
          } catch (_gOpErr) {}
          var gBlendKey = normalizeBlendKey(readBlendingModeSafe(item));
          var nextAlpha = inheritedAlpha * gOp;
          var nextBlendKey = gBlendKey !== 'normal' ? gBlendKey : inheritedBlendKey;

          var nextClipBounds = clipBounds;
          var nextAncestorClips = ancestorClipEntries;

          try {
            if (item.clipped === true) {
              var maskItem = findClippingMaskItem(item);
              if (maskItem) {
                var mBounds = maskItem.visibleBounds;
                nextClipBounds = intersectBounds(clipBounds, mBounds);
                var clonedAnc = ancestorClipEntries.slice(0);
                clonedAnc.push({ item: maskItem, bounds: mBounds, polys: null });
                nextAncestorClips = clonedAnc;
              }
            }
          } catch (_grpClipErr) {}

          walkBottomToTop(item, nextAlpha, nextBlendKey, nextClipBounds, nextAncestorClips);

          // Unconditionally reset GroupItem (including Artboard_Bleed_Clip) to 100% NORMAL
          try { item.opacity = 100; } catch (_grOpErr) {}
          try { item.blendingMode = BlendModes.NORMAL; } catch (_grBmErr) {}
        } else if (tn === 'PathItem' || tn === 'CompoundPathItem') {
          processLeafItem(container, item, inheritedAlpha, inheritedBlendKey, clipBounds, ancestorClipEntries);
        } else {
          // Any other pageItem type: force opaque normal defensively
          resetItemOpacityAndBlend(item);
        }
      }
    }

    // Main bottom-to-top pass across all visible top-level layers
    for (var li = doc.layers.length - 1; li >= 0; li--) {
      var topLayer = doc.layers[li];
      if (!topLayer || !topLayer.visible) continue;
      walkBottomToTop(topLayer, 1.0, 'normal', abBounds, []);
    }

    // Final Zero-Transparency Guarantee Sweep (explicitly catches Artboard_Bleed_Clip,
    // hidden/residual opacities, blend modes, and any remaining GradientStop.opacity < 100)
    function finalSweepContainer(container) {
      if (!container) return;
      try {
        if (container.layers && container.layers.length > 0) {
          for (var l = 0; l < container.layers.length; l++) {
            finalSweepContainer(container.layers[l]);
          }
        }
      } catch (_fsLyrErr) {}

      try {
        if (container.groupItems && container.groupItems.length > 0) {
          for (var g = 0; g < container.groupItems.length; g++) {
            var grp = container.groupItems[g];
            try {
              if ((typeof grp.opacity === 'number' && grp.opacity < 99.99) ||
                  (readBlendingModeSafe(grp) !== BlendModes.NORMAL)) {
                grp.opacity = 100;
                grp.blendingMode = BlendModes.NORMAL;
                stats.sweptResiduals++;
              }
            } catch (_fsGrpErr) {}
            finalSweepContainer(grp);
          }
        }
      } catch (_fsGrpsErr) {}

      try {
        if (container.compoundPathItems && container.compoundPathItems.length > 0) {
          for (var c = 0; c < container.compoundPathItems.length; c++) {
            var cp = container.compoundPathItems[c];
            try {
              if ((typeof cp.opacity === 'number' && cp.opacity < 99.99) ||
                  (readBlendingModeSafe(cp) !== BlendModes.NORMAL)) {
                resetItemOpacityAndBlend(cp);
                stats.sweptResiduals++;
              }
            } catch (_fsCpErr) {}
          }
        }
      } catch (_fsCpsErr) {}

      try {
        if (container.pathItems && container.pathItems.length > 0) {
          for (var p = 0; p < container.pathItems.length; p++) {
            var pi = container.pathItems[p];
            try {
              if ((typeof pi.opacity === 'number' && pi.opacity < 99.99) ||
                  (readBlendingModeSafe(pi) !== BlendModes.NORMAL)) {
                pi.opacity = 100;
                pi.blendingMode = BlendModes.NORMAL;
                stats.sweptResiduals++;
              }
            } catch (_fsPiErr) {}
          }
        }
      } catch (_fsPisErr) {}
    }

    for (var sLi = 0; sLi < doc.layers.length; sLi++) {
      finalSweepContainer(doc.layers[sLi]);
    }

    // Force every GradientStop across doc.gradients to opacity = 100 so Illustrator writes
    // <xmpTPg:HasVisibleTransparency>False</xmpTPg:HasVisibleTransparency> cleanly
    try {
      if (doc.gradients && doc.gradients.length > 0) {
        for (var gi = 0; gi < doc.gradients.length; gi++) {
          var grd = doc.gradients[gi];
          if (grd && grd.gradientStops) {
            for (var si = 0; si < grd.gradientStops.length; si++) {
              try {
                if (typeof grd.gradientStops[si].opacity === 'number' && grd.gradientStops[si].opacity < 99.99) {
                  grd.gradientStops[si].opacity = 100;
                  stats.sweptResiduals++;
                }
              } catch (_gsOpErr) {}
            }
          }
        }
      }
    } catch (_allGradsErr) {}

    return stats;
  }

  // =========================================================================
  // File Helpers, Pure-ASCII XMP Padding & Isolated JPG Preview Export
  // =========================================================================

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
   * `<?xpacket end="w"?>` to reach `>= minBytes` (580 KB) for Magnific/StockPulse.
   * NEVER uses TIFF preview fallbacks (BWTIFF/COLORTIFF).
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

        // Fallback path: doc.exportFile strictly inside isolated temp folder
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

  function collectSvgFiles(folder, includeSubfolders) {
    var collected = [];
    if (!folder || !folder.exists) return collected;

    function walk(dir) {
      var entries = dir.getFiles();
      if (!entries) return;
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
          if (!/^(stock-export|eps10_output|_vm_tmp_|_eps10_ready_svg)/i.test(entry.name)) {
            walk(entry);
          }
        }
      }
    }

    walk(folder);
    return collected;
  }

  // =========================================================================
  // Single-Document Processing Pipeline (Untouched .SVG -> .JPG -> .AI -> Bake -> .EPS)
  // =========================================================================

  function processSvgFile(svgFile, outFolder, cfg) {
    var startMs = new Date().getTime();
    var baseName = svgFile.name.replace(/\.svg$/i, '').replace(/(?:-svg)+$/i, '') || 'vectormotion-export';
    var outAiFile = new File(outFolder.fsName + '/' + baseName + '.ai');
    var outEpsFile = new File(outFolder.fsName + '/' + baseName + '.eps');
    var outJpgFile = new File(outFolder.fsName + '/' + baseName + '.jpg');

    var report = {
      fileName: svgFile.name,
      baseName: baseName,
      ok: false,
      skipped: false,
      durationSec: 0,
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
      outlinedTexts: 0,
      clippedOverflowCount: 0,
      artboardInfo: null,
      liveRasterCount: 0,
      livePlacedCount: 0,
      stats: null,
      aiSaved: false,
      aiSizeMb: 0,
      epsSaved: false,
      epsSizeBytes: 0,
      epsSizeMb: 0,
      epsPreviewMode: 'None',
      bakeStats: null,
      jpgInfo: null
    };

    // Crash-safe Batch Resume: skip only if every selected format already exists & passes floor
    if (cfg.skipExisting) {
      var aiReady = !cfg.exportAi || (getFreshFileSize(outAiFile) > 0);
      var epsReady = !cfg.exportEps || (getFreshFileSize(outEpsFile) >= SKIP_EPS_MIN_BYTES);
      var jpgReady = !cfg.exportJpg || (getFreshFileSize(outJpgFile) > 0);
      if (aiReady && epsReady && jpgReady) {
        report.ok = true;
        report.skipped = true;
        return report;
      }
    }

    var doc = null;
    try {
      doc = app.open(svgFile);

      // Built-in Step 1: Verify & snap active artboard coordinates
      report.artboardInfo = verifyAndNormalizeArtboardRect(doc);

      // Built-in Step 2: Enforce RGB color mode
      if (doc.documentColorSpace !== DocumentColorSpace.RGB) {
        app.executeMenuCommand('doc-color-rgb');
      }

      // Built-in Step 3: Promote top-level groups to Illustrator layers
      unpackRootGroupsToTopLevelLayers(doc);

      // Built-in Step 4: Safe per-layer stroke expansion + auto-outline any stray text frames
      report.expandedStrokes = expandAppearanceAndStrokes(doc);
      report.outlinedTexts = outlineAllTextFrames(doc);

      // Built-in Step 5: Restore live Screen & Multiply blend modes (for .JPG and .AI)
      report.blends = restoreBlendModes(doc);

      // Built-in Step 6: Measure bounds & non-destructively clip overflowing artboard bleed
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

      // Export 1 (Optional): Art-Optimized JPG Preview (reflects live .AI blends)
      if (cfg.exportJpg) {
        removeTargetAndStrayDuplicates(outFolder, outJpgFile, baseName, ['jpg', 'jpeg']);
        report.jpgInfo = exportSharpJpgPreview(doc, outJpgFile);
      }

      // Export 2: Live RGB Native Adobe Illustrator (.ai) with Screen/Multiply preserved
      if (cfg.exportAi) {
        removeTargetAndStrayDuplicates(outFolder, outAiFile, baseName, ['ai']);
        doc.saveAs(outAiFile, getAiSaveOptions());
        var aiBytes = getFreshFileSize(outAiFile);
        report.aiSaved = aiBytes > 0;
        report.aiSizeMb = aiBytes > 0 ? (aiBytes / (1024.0 * 1024.0)) : 0;
      }

      // Export 3: In-Memory Transparency & Blend Baking -> Pure Vector EPS-10 (.eps)
      if (cfg.exportEps) {
        removeTargetAndStrayDuplicates(outFolder, outEpsFile, baseName, ['eps']);

        // Bake all opacity < 100, blend modes, and alpha gradient stops into pure opaque RGB
        report.bakeStats = bakeTransparencyAndBlendsForEps10(doc);

        // Configure 72 PPI raster effect resolution & save pure PostScript Level 2 EPS-10
        configureEpsRasterSettings(doc);
        doc.saveAs(outEpsFile, getEps10Options());
        report.epsPreviewMode = 'None';

        // Built-in auto-pad pure ASCII EPS XMP whitespace to >= 580 KB (NEVER BWTIFF/COLORTIFF)
        var epsBytes = getFreshFileSize(outEpsFile);
        if (epsBytes > 0 && epsBytes < MIN_STOCK_FILE_BYTES) {
          if (padAsciiEpsXmpToMinBytes(outEpsFile, MIN_STOCK_FILE_BYTES)) {
            report.epsPreviewMode = 'None (XMP-padded >=580KB)';
          }
        }

        // Fast fresh disk-size check ONLY (zero slow binary scanning inside ExtendScript)
        var finalEpsBytes = getFreshFileSize(outEpsFile);
        report.epsSaved = finalEpsBytes > 0;
        report.epsSizeBytes = finalEpsBytes;
        report.epsSizeMb = finalEpsBytes > 0 ? (finalEpsBytes / (1024.0 * 1024.0)) : 0;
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
      report.durationSec = Math.round(((new Date().getTime() - startMs) / 1000.0) * 10) / 10;
      try {
        if (typeof $ !== 'undefined' && typeof $.gc === 'function') {
          $.gc();
        }
      } catch (_gcErr) {}
    }

    return report;
  }

  // =========================================================================
  // Minimal, Clutter-Free ScriptUI Configuration Dialog
  // =========================================================================

  function showConfigDialog() {
    var dlg = new Window('dialog', 'VectorMotion — Stock Export (.AI & EPS-10)');
    dlg.orientation = 'column';
    dlg.alignChildren = ['fill', 'top'];
    dlg.spacing = 10;
    dlg.margins = 16;

    var outputUserEdited = false;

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
      'Native Adobe Illustrator (.ai) — Live RGB, PDF-Compatible (Adobe Stock)'
    );
    exportAiChk.value = true;

    var exportEpsChk = formatsPanel.add(
      'checkbox',
      undefined,
      'Illustrator 10 EPS (.eps) — Pure Vector Zero-Raster, >= 580 KB (Shutterstock / Freepik / Magnific)'
    );
    exportEpsChk.value = true;

    var exportJpgChk = formatsPanel.add(
      'checkbox',
      undefined,
      'High-Res JPG Preview (.jpg) — Optional Art-Optimized Q100'
    );
    exportJpgChk.value = false;

    // 4. Batch Resume Panel
    var resumePanel = dlg.add('panel', undefined, 'Batch Resume');
    resumePanel.orientation = 'column';
    resumePanel.alignChildren = ['left', 'top'];
    resumePanel.spacing = 6;
    resumePanel.margins = [14, 16, 14, 12];

    var skipExistingChk = resumePanel.add(
      'checkbox',
      undefined,
      'Skip already-exported files (Resume batch)'
    );
    skipExistingChk.value = false;
    var skipExistingUserToggled = false;
    skipExistingChk.onClick = function () {
      skipExistingUserToggled = true;
    };

    // Inline validation feedback label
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
        skipExisting: skipExistingChk.value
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
  // Scrollable Post-Export Summary Dialog & Persistent Export Log
  // =========================================================================

  function showCompletionDialog(reports, cfg) {
    var total = reports.length;
    var okCount = 0;
    var skippedCount = 0;
    var aiPassCount = 0;
    var epsPassCount = 0;
    var bleedWarnCount = 0;

    var lines = [];
    lines.push('Output Folder: ' + cfg.outFolder.fsName);
    lines.push('Log File: ' + cfg.outFolder.fsName + '/export_log.txt');
    lines.push('==============================================================================');

    for (var i = 0; i < reports.length; i++) {
      var r = reports[i];
      if (r.ok) okCount++;

      lines.push((i + 1) + '. ' + r.fileName + ' (' + r.durationSec + 's)');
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
        '   Blends (AI): Screen ' + r.blends.screen +
        ' (' + (r.blends.nativeScreen || 0) + ' native, ' + (r.blends.restoredScreen || 0) + ' restored)' +
        ', Multiply ' + r.blends.multiply +
        ' (' + (r.blends.nativeMultiply || 0) + ' native, ' + (r.blends.restoredMultiply || 0) + ' restored)' +
        ' | Expanded Strokes: ' + r.expandedStrokes +
        (r.outlinedTexts > 0 ? (' | Outlined Texts: ' + r.outlinedTexts) : '') +
        (r.clippedOverflowCount > 0 ? (' | Auto-Clipped Bleed: ' + r.clippedOverflowCount) : '')
      );

      if (cfg.exportAi) {
        if (r.aiSaved) {
          aiPassCount++;
          lines.push('   .AI  : ' + r.aiSizeMb.toFixed(2) + ' MB — PASS (Live RGB, PDF-Compatible)');
        } else {
          lines.push('   .AI  : WARNING — File was not created or is empty');
        }
      }

      if (cfg.exportEps) {
        var liveTotalRasters = (r.liveRasterCount || 0) + (r.livePlacedCount || 0);
        var bakeNote = '';
        if (r.bakeStats) {
          bakeNote =
            ' | Baked: ' + r.bakeStats.bakedItems +
            (r.bakeStats.clipSplits > 0 ? (', Clip-Splits: ' + r.bakeStats.clipSplits) : '') +
            (r.bakeStats.droppedWashes > 0 ? (', Dropped Faint Washes: ' + r.bakeStats.droppedWashes) : '');
        }
        var previewNote =
          r.epsPreviewMode && r.epsPreviewMode !== 'None'
            ? (' | ' + r.epsPreviewMode)
            : '';
        if (r.epsSaved) {
          epsPassCount++;
          var sizeKb = Math.round(r.epsSizeBytes / 1024);
          var sizeFlag = r.epsSizeBytes >= SKIP_EPS_MIN_BYTES ? 'PASS' : 'WARN (<550KB)';
          lines.push(
            '   .EPS : ' + r.epsSizeMb.toFixed(2) + ' MB (' + sizeKb + ' KB) — ' + sizeFlag +
            ' (Live Rasters: ' + liveTotalRasters + bakeNote + previewNote + ')'
          );
        } else {
          lines.push('   .EPS : WARNING — File was not created or is empty');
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
            ' pt (Artwork ' + r.stats.artworkWidth + 'x' + r.stats.artworkHeight +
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
    if (cfg.exportAi) headlineParts.push('.AI: ' + aiPassCount + '/' + total);
    if (cfg.exportEps) headlineParts.push('.EPS: ' + epsPassCount + '/' + total);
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

  function appendExportLog(outFolder, r) {
    try {
      var logFile = new File(outFolder.fsName + '/export_log.txt');
      logFile.encoding = 'UTF-8';
      if (logFile.open('a')) {
        var aiText = r.aiSaved ? (r.aiSizeMb.toFixed(2) + ' MB') : 'none';
        var epsText = r.epsSaved ? (r.epsSizeMb.toFixed(2) + ' MB') : 'none';
        var bakeText = r.bakeStats
          ? ('baked=' + r.bakeStats.bakedItems + ',splits=' + r.bakeStats.clipSplits + ',dropped=' + r.bakeStats.droppedWashes)
          : 'none';
        var bleedText = (r.stats && r.stats.hasBleed) ? ('bleed(' + r.clippedOverflowCount + ' clipped)') : 'clean';
        var statusText = r.ok ? (r.skipped ? 'SKIPPED' : 'OK') : ('ERR: ' + r.error);
        var line =
          r.fileName +
          ' | ' + r.durationSec + 's' +
          ' | AI: ' + aiText +
          ' | EPS: ' + epsText +
          ' | Bake: ' + bakeText +
          ' | Bleed: ' + bleedText +
          ' | ' + statusText;
        logFile.writeln(line);
        logFile.close();
      }
    } catch (_logErr) {}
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
      appendExportLog(cfg.outFolder, rep);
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

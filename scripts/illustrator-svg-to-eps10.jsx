/*
 * VectorMotion — Pro Microstock Export (.AI & EPS-10)
 * Adobe Illustrator CC ExtendScript (ES3, Windows & macOS)
 *
 * 100% Opaque Native EPS-10 Pipeline:
 *   1. Minimal ScriptUI Dialog:
 *      - Input Mode: Single SVG File OR Batch Folder (+ optional Include subfolders)
 *      - Output Folder: Editable path + Browse
 *      - Export Formats: .AI [ON], .EPS [ON], .JPG [OFF]
 *      - Batch Resume: Skip already-exported valid files (.ai > 0, .eps >= 500 KB, .jpg > 0)
 *   2. Built-In Clean Vector Preparation (Preserves All Editable Top-Level Illustrator Layers):
 *      - Exact active artboard coordinate normalization (e.g. 5334x3000pt)
 *      - Enforce RGB Color Mode
 *      - Promote top-level SVG groups to true editable Illustrator Layers (back-to-front Z-order)
 *      - Safe per-layer Stroke Expansion ('Live Outline Stroke' -> 'expandStyle')
 *      - Auto-outline any stray live TextFrames
 *      - Exact per-layer/per-item artboard bleed clipping (NEVER wraps whole doc in a root Clip Group)
 *      - Pre-export live DOM guard warning if any opacity < 100%, non-normal blend mode, or raster exists
 *   3. Native Manual-Mirroring Export Pipeline (Identical 100% Opaque Vectors for .AI and .EPS):
 *      1) Optional Art-Optimized Q100 JPG preview (isolated temp folder)
 *      2) Native Adobe Illustrator (.ai) — RGB, PDF-Compatible, Compressed
 *      3) Illustrator 10 EPS (.eps) — Mirrors native Illustrator EPS-10 save:
 *         - Compatibility.ILLUSTRATOR10, PostScript Level 2, DeviceRGB (cmykPostScript = false)
 *         - EPSPreview.COLORTIFF (8-bit Color TIFF preview) + includeDocumentThumbnails = true
 *         - OutputFlattening.PRESERVEPATHS, saveMultipleArtboards = false (Shutterstock)
 *         - 72 PPI rasterEffectSettings, zero XMP padding hacks, zero clip-split background duplication
 *      4) Binary-Safe 4-Gate EPS Post-Export Verifier:
 *         - Reads 30-byte DOS EPS binary header in BINARY mode & seeks strictly to PostScript offset
 *         - Verifies: (1) Zero embedded rasters, (2) HasVisibleTransparency: False,
 *           (3) Exact %%BoundingBox within artboard, (4) Fresh disk size >= 500 KB (512,000 bytes)
 */
#target illustrator

(function () {
  var BLEED_TOLERANCE_PT = 0.05; // Strict bleed tolerance so %%BoundingBox lands strictly on exact artboard size
  var MIN_EPS_STOCK_BYTES = 512000; // 500 KB natural floor (Magnific / microstock minimum)
  var MIN_JPG_STOCK_BYTES = 593920; // 580 KB floor for optional JPG preview
  var MAX_JPG_UPSCALE_DIM = 9800; // Stay safely under 10,000px long-side cap

  // =========================================================================
  // Export Option Factories
  // =========================================================================

  function getAiSaveOptions() {
    var opts = new IllustratorSaveOptions();
    opts.compatibility = Compatibility.ILLUSTRATOR17; // Illustrator CC
    opts.pdfCompatible = true; // REQUIRED for Adobe Stock preview generation
    opts.compressed = true;
    opts.embedICCProfile = false;
    opts.embedLinkedFiles = false;
    opts.subsetThreshold = 100;
    return opts;
  }

  /**
   * Configures safe raster effect resolution (72 ppi) for EPS-10 export.
   * Pure opaque vectors do not rasterize; 72 ppi prevents slowdowns on large artboards.
   */
  function configureEpsRasterSettings(doc) {
    try {
      if (doc && doc.rasterEffectSettings) {
        doc.rasterEffectSettings.resolution = 72;
      }
    } catch (_resErr) {}
  }

  /**
   * Mirrors Illustrator's native manual File -> Save As -> Illustrator 10 EPS settings:
   *   - Version: Illustrator 10 EPS
   *   - Preview: TIFF (8-bit Color) -> EPSPreview.COLORTIFF
   *   - Include Document Thumbnails: ON
   *   - PostScript: Level 2, DeviceRGB (cmykPostScript = false)
   *   - Flatten Output: Preserve Paths
   *   - Use Artboards: OFF (Shutterstock requirement)
   */
  function getEps10Options() {
    var opts = new EPSSaveOptions();
    opts.compatibility = Compatibility.ILLUSTRATOR10;
    opts.cmykPostScript = false; // CRITICAL: keeps RGB for microstock EPS-10
    opts.postScript = EPSPostScriptLevelEnum.LEVEL2;
    opts.flattenOutput = OutputFlattening.PRESERVEPATHS;

    if (typeof EPSPreview !== 'undefined') {
      if (typeof EPSPreview.COLORTIFF !== 'undefined') {
        opts.preview = EPSPreview.COLORTIFF;
      } else if (typeof EPSPreview.BWTIFF !== 'undefined') {
        opts.preview = EPSPreview.BWTIFF;
      }
    }

    opts.embedAllFonts = false;
    opts.embedLinkedFiles = false;
    opts.includeDocumentThumbnails = true;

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
  // Built-In Vector Preparation Helpers (Preserves Clean Top-Level Layers)
  // =========================================================================

  function extractTopLevelSvgLayerNamesFromText(svgText) {
    var names = [];
    if (!svgText || typeof svgText !== 'string') return names;
    var len = svgText.length;

    // Locate opening <svg ...> tag cleanly via indexOf (ES3-fast, zero lazy regexes)
    var lower = svgText.toLowerCase();
    var svgStart = lower.indexOf('<svg');
    if (svgStart < 0) return names;
    var pos = svgText.indexOf('>', svgStart + 4);
    if (pos < 0) return names;
    pos++;

    function isHiddenOpenTag(openTag) {
      var low = openTag.toLowerCase();
      if (/display\s*=\s*["']\s*none\s*["']/.test(low)) return true;
      if (/visibility\s*=\s*["']\s*(?:hidden|collapse)\s*["']/.test(low)) return true;
      var styleMatch = low.match(/style\s*=\s*(?:"([^"]*)"|'([^']*)')/);
      if (styleMatch) {
        var styleStr = styleMatch[1] || styleMatch[2] || '';
        if (/(?:^|;)\s*display\s*:\s*none\s*(?:;|$)/.test(styleStr)) return true;
        if (/(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)\s*(?:;|$)/.test(styleStr)) return true;
      }
      return false;
    }

    function extractTagId(openTag) {
      var m = openTag.match(/\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (!m) return '';
      return String(m[1] !== undefined ? m[1] : (m[2] || '')).replace(/^\s+|\s+$/g, '');
    }

    var defsDepth = 0;
    var gDepth = 0;

    while (pos < len) {
      var lt = svgText.indexOf('<', pos);
      if (lt < 0) break;

      // Skip XML comments <!-- ... -->
      if (svgText.substr(lt, 4) === '<!--') {
        var cEnd = svgText.indexOf('-->', lt + 4);
        if (cEnd < 0) break;
        pos = cEnd + 3;
        continue;
      }
      // Skip CDATA <![CDATA[ ... ]]>
      if (svgText.substr(lt, 9) === '<![CDATA[') {
        var cdEnd = svgText.indexOf(']]>', lt + 9);
        if (cdEnd < 0) break;
        pos = cdEnd + 3;
        continue;
      }
      // Skip processing instructions <? ... ?>
      if (svgText.substr(lt, 2) === '<?') {
        var piEnd = svgText.indexOf('?>', lt + 2);
        if (piEnd < 0) break;
        pos = piEnd + 2;
        continue;
      }

      var gt = svgText.indexOf('>', lt + 1);
      if (gt < 0) break;

      var tagText = svgText.slice(lt, gt + 1);
      var tagLow = lower.slice(lt + 1, gt);
      var isClose = tagLow.charAt(0) === '/';
      var isSelfClose = tagText.charAt(tagText.length - 2) === '/';
      var nameStart = isClose ? 1 : 0;
      while (nameStart < tagLow.length && (tagLow.charAt(nameStart) === ' ' || tagLow.charAt(nameStart) === '\t' || tagLow.charAt(nameStart) === '\n' || tagLow.charAt(nameStart) === '\r')) {
        nameStart++;
      }
      var nameEnd = nameStart;
      while (nameEnd < tagLow.length) {
        var ch = tagLow.charAt(nameEnd);
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/' || ch === '>') break;
        nameEnd++;
      }
      var tagName = tagLow.slice(nameStart, nameEnd);
      var colonPos = tagName.indexOf(':');
      if (colonPos >= 0) tagName = tagName.slice(colonPos + 1);

      if (tagName === 'defs') {
        if (isClose) {
          if (defsDepth > 0) defsDepth--;
        } else if (!isSelfClose) {
          defsDepth++;
        }
      } else if (defsDepth === 0 && tagName === 'g') {
        if (isClose) {
          if (gDepth > 0) gDepth--;
        } else {
          if (gDepth === 0) {
            if (!isHiddenOpenTag(tagText)) {
              names.push(extractTagId(tagText));
            }
          }
          if (!isSelfClose) {
            gDepth++;
          }
        }
      } else if (defsDepth === 0 && isClose && tagName === 'svg') {
        break;
      }

      pos = gt + 1;
    }

    return names;
  }

  function extractTopLevelSvgLayerNames(svgFile) {
    if (!svgFile || !svgFile.exists) return [];
    var f = new File(svgFile.fsName);
    f.encoding = 'UTF-8';
    var content = '';
    try {
      if (f.open('r')) {
        var parts = [];
        while (!f.eof) {
          var chunk = f.read(262144);
          if (!chunk || chunk.length === 0) break;
          parts.push(chunk);
        }
        f.close();
        content = parts.join('');
      }
    } catch (_readSvgErr) {
      try { f.close(); } catch (_cErr) {}
      return [];
    }
    return extractTopLevelSvgLayerNamesFromText(content);
  }

  function unlockAndRemoveHiddenItems(doc) {
    var result = {
      unlockedCount: 0,
      removedHiddenCount: 0
    };
    if (!doc) return result;

    // Phase A: Unlock EVERY layer, sublayer, and pageItem FIRST so deleting hidden+locked items never throws
    function unlockItemsRecursive(container) {
      if (!container) return;
      try {
        if (container.layers && container.layers.length > 0) {
          for (var l = 0; l < container.layers.length; l++) {
            var subL = container.layers[l];
            if (!subL) continue;
            try {
              if (subL.locked) {
                subL.locked = false;
                result.unlockedCount++;
              }
            } catch (_ulErr) {}
            unlockItemsRecursive(subL);
          }
        }
      } catch (_ulArrErr) {}
      try {
        if (container.pageItems && container.pageItems.length > 0) {
          for (var i = 0; i < container.pageItems.length; i++) {
            var it = container.pageItems[i];
            if (!it) continue;
            try {
              if (it.locked) {
                it.locked = false;
                result.unlockedCount++;
              }
            } catch (_uiErr) {}
            if (it.typename === 'GroupItem') {
              unlockItemsRecursive(it);
            }
          }
        }
      } catch (_upArrErr) {}
    }

    unlockItemsRecursive(doc);

    // Phase B: Remove hidden layers/sublayers and hidden pageItems safely
    // Guard: NEVER remove the last remaining top-level layer and NEVER remove a clipping === true mask path
    function removeHiddenInContainer(container) {
      if (!container) return;
      try {
        if (container.layers && container.layers.length > 0) {
          for (var sl = container.layers.length - 1; sl >= 0; sl--) {
            var subLayer = container.layers[sl];
            if (!subLayer) continue;
            if (subLayer.visible === false) {
              try {
                subLayer.remove();
                result.removedHiddenCount++;
              } catch (_rmSubErr) {}
            } else {
              removeHiddenInContainer(subLayer);
            }
          }
        }
      } catch (_rmSubArrErr) {}

      try {
        if (container.pageItems && container.pageItems.length > 0) {
          for (var p = container.pageItems.length - 1; p >= 0; p--) {
            var item = container.pageItems[p];
            if (!item) continue;
            var isClipMask = false;
            try {
              if (item.clipping === true) isClipMask = true;
            } catch (_cmCheckErr) {}
            if (item.hidden === true && !isClipMask) {
              try {
                item.remove();
                result.removedHiddenCount++;
              } catch (_rmItemErr) {}
            } else if (item.typename === 'GroupItem') {
              removeHiddenInContainer(item);
            }
          }
        }
      } catch (_rmItemArrErr) {}
    }

    try {
      if (doc.layers && doc.layers.length > 0) {
        for (var tl = doc.layers.length - 1; tl >= 0; tl--) {
          var topLayer = doc.layers[tl];
          if (!topLayer) continue;
          if (topLayer.visible === false) {
            if (doc.layers.length > 1) {
              try {
                topLayer.remove();
                result.removedHiddenCount++;
              } catch (_rmTopErr) {}
            } else {
              // Last remaining layer: keep layer alive, make visible, and purge hidden contents
              try {
                topLayer.visible = true;
              } catch (_visErr) {}
              try {
                for (var lp = topLayer.pageItems.length - 1; lp >= 0; lp--) {
                  var lastIt = topLayer.pageItems[lp];
                  if (lastIt && lastIt.clipping !== true) {
                    lastIt.remove();
                    result.removedHiddenCount++;
                  }
                }
              } catch (_purgeLastErr) {}
            }
          } else {
            removeHiddenInContainer(topLayer);
          }
        }
      }
    } catch (_topCleanErr) {}

    return result;
  }

  function expandAllSymbolItems(doc) {
    var result = {
      brokenSymbolsCount: 0,
      purgedSymbolDefsCount: 0
    };
    if (!doc) return result;
    try {
      var pass = 0;
      while (doc.symbolItems && doc.symbolItems.length > 0 && pass < 5) {
        var brokenThisPass = 0;
        for (var i = doc.symbolItems.length - 1; i >= 0; i--) {
          try {
            var sym = doc.symbolItems[i];
            if (!sym) continue;
            if (sym.locked) sym.locked = false;
            if (sym.hidden) {
              sym.remove();
              continue;
            }
            sym.breakLink();
            result.brokenSymbolsCount++;
            brokenThisPass++;
          } catch (_symErr) {}
        }
        pass++;
        if (brokenThisPass === 0) break;
      }
    } catch (_symLoopErr) {}

    try {
      if (doc.symbols && doc.symbols.length > 0) {
        var beforeDefs = doc.symbols.length;
        doc.symbols.removeAll();
        var afterDefs = doc.symbols ? doc.symbols.length : 0;
        result.purgedSymbolDefsCount = Math.max(0, beforeDefs - afterDefs);
      }
    } catch (_purgeSymErr) {}

    return result;
  }

  function cleanupStrayAndGhostPaths(doc) {
    var removedCount = 0;
    if (!doc) return 0;

    function walkAndClean(container) {
      if (!container) return;
      try {
        if (container.layers && container.layers.length > 0) {
          for (var sl = container.layers.length - 1; sl >= 0; sl--) {
            walkAndClean(container.layers[sl]);
          }
        }
      } catch (_slCleanErr) {}

      try {
        if (container.pageItems && container.pageItems.length > 0) {
          for (var i = container.pageItems.length - 1; i >= 0; i--) {
            var item = container.pageItems[i];
            if (!item) continue;

            if (item.typename === 'GroupItem') {
              walkAndClean(item);
              try {
                if (item.pageItems && item.pageItems.length === 0) {
                  item.remove();
                  removedCount++;
                }
              } catch (_rmEmptyGrpErr) {}
              continue;
            }

            if (item.typename === 'CompoundPathItem') {
              try {
                if (!item.pathItems || item.pathItems.length === 0) {
                  item.remove();
                  removedCount++;
                } else {
                  for (var ci = 0; ci < item.pathItems.length; ci++) {
                    var cpSub = item.pathItems[ci];
                    if (cpSub && cpSub.clipping === true && cpSub.stroked === true) {
                      try { cpSub.stroked = false; } catch (_cpStrErr) {}
                    }
                  }
                }
              } catch (_cpCleanErr) {}
              continue;
            }

            if (item.typename === 'PathItem') {
              try {
                if (item.guides === true) continue;
                if (item.clipping === true) {
                  if (item.stroked === true) {
                    item.stroked = false;
                  }
                  continue;
                }
                var ptCount = item.pathPoints ? item.pathPoints.length : 0;
                var isStrayPoint = ptCount <= 1;
                var isUnpaintedGhost = item.filled !== true && item.stroked !== true;
                var isZeroArea = false;
                if (!isStrayPoint && !isUnpaintedGhost) {
                  try {
                    var gb = item.geometricBounds;
                    if (gb && gb.length >= 4) {
                      var gw = Math.abs(gb[2] - gb[0]);
                      var gh = Math.abs(gb[1] - gb[3]);
                      if (gw < 0.01 && gh < 0.01) {
                        isZeroArea = true;
                      }
                    }
                  } catch (_gbErr) {}
                }
                if (isStrayPoint || isUnpaintedGhost || isZeroArea) {
                  item.remove();
                  removedCount++;
                }
              } catch (_pCleanErr) {}
            }
          }
        }
      } catch (_piCleanErr) {}
    }

    try {
      for (var li = 0; li < doc.layers.length; li++) {
        walkAndClean(doc.layers[li]);
      }
    } catch (_topStrayErr) {}

    return removedCount;
  }

  function unpackRootGroupsToTopLevelLayers(doc, expectedSvgLayerNames) {
    if (doc.layers.length !== 1) return doc.layers.length;
    var rootLayer = doc.layers[0];
    var sourceItems = (rootLayer.pageItems && rootLayer.pageItems.length > 0)
      ? rootLayer.pageItems
      : rootLayer.groupItems;
    if (!sourceItems || sourceItems.length === 0) return doc.layers.length;

    function decodeIllustratorName(raw) {
      if (!raw) return '';
      var s = String(raw).replace(/^\s+|\s+$/g, '');
      if (!s) return '';
      s = s.replace(/_x([0-9A-Fa-f]{2,4})_/g, function (_m, hex) {
        var code = parseInt(hex, 16);
        if (!isNaN(code) && code >= 32 && code <= 126) {
          return String.fromCharCode(code);
        }
        return '_';
      });
      return s.replace(/^\s+|\s+$/g, '');
    }

    function isGenericName(name) {
      if (!name) return true;
      if (/^<.*>$/.test(name)) return true;
      if (/^(?:Layer|Group|Clip Group)[_\s-]?\d*$/i.test(name)) return true;
      return false;
    }

    function recoverClippedInnerName(grp) {
      if (!grp || grp.typename !== 'GroupItem' || !grp.pageItems) return '';
      var candidateGroupName = '';
      var nonClipItems = [];
      for (var k = 0; k < grp.pageItems.length; k++) {
        var ch = grp.pageItems[k];
        if (!ch) continue;
        var isMask = false;
        try {
          if (ch.clipping === true) isMask = true;
        } catch (_mErr) {}
        if (isMask) continue;
        nonClipItems.push(ch);
        if (ch.typename === 'GroupItem' && !candidateGroupName) {
          var dec = decodeIllustratorName(ch.name);
          if (!isGenericName(dec)) candidateGroupName = dec;
        }
      }
      if (candidateGroupName) return candidateGroupName;
      if (nonClipItems.length === 1) {
        var onlyDec = decodeIllustratorName(nonClipItems[0].name);
        if (!isGenericName(onlyDec)) return onlyDec;
      }
      return '';
    }

    // Collect top-level items in rootLayer (index 0 is frontmost in Illustrator)
    var rootItems = [];
    for (var i = 0; i < sourceItems.length; i++) {
      rootItems.push(sourceItems[i]);
    }

    var canUseSvgIndexNames =
      expectedSvgLayerNames &&
      expectedSvgLayerNames.length === rootItems.length;
    var usedLayerNames = {};

    function allocateUniqueName(baseName) {
      if (!usedLayerNames[baseName]) {
        usedLayerNames[baseName] = true;
        return baseName;
      }
      var idx = 2;
      while (usedLayerNames[baseName + '_' + idx]) {
        idx++;
      }
      var unique = baseName + '_' + idx;
      usedLayerNames[unique] = true;
      return unique;
    }

    // Move back-to-front (reverse order) so exact Z-order is preserved
    for (var j = rootItems.length - 1; j >= 0; j--) {
      var item = rootItems[j];
      var bottomIdx = (rootItems.length - 1) - j;

      var resolvedName = decodeIllustratorName(item.name);
      if (isGenericName(resolvedName)) {
        var innerRecovered = '';
        try {
          if (item.typename === 'GroupItem' && item.clipped === true) {
            innerRecovered = recoverClippedInnerName(item);
          }
        } catch (_recErr) {}
        if (!isGenericName(innerRecovered)) {
          resolvedName = innerRecovered;
        } else if (canUseSvgIndexNames) {
          var svgName = decodeIllustratorName(expectedSvgLayerNames[bottomIdx]);
          if (!isGenericName(svgName)) {
            resolvedName = svgName;
          }
        }
      }
      if (!resolvedName || isGenericName(resolvedName)) {
        resolvedName = 'Layer_' + (bottomIdx + 1);
      }

      var newLayer = doc.layers.add();
      newLayer.name = allocateUniqueName(resolvedName);

      if (item.typename === 'GroupItem') {
        // Preserve clipped groups intact so their clipping mask continues to apply
        var shouldKeepGroupIntact = false;
        try {
          if (item.clipped === true) shouldKeepGroupIntact = true;
        } catch (_clipErr) {}

        if (shouldKeepGroupIntact) {
          try {
            if (!item.name || isGenericName(decodeIllustratorName(item.name))) {
              item.name = newLayer.name;
            }
          } catch (_nmSetErr) {}
          item.move(newLayer, ElementPlacement.PLACEATBEGINNING);
        } else {
          while (item.pageItems.length > 0) {
            item.pageItems[item.pageItems.length - 1].move(newLayer, ElementPlacement.PLACEATBEGINNING);
          }
          item.remove();
        }
      } else {
        // Single-shape top-level SVG <g> collapsed by Illustrator into a bare PathItem/CompoundPathItem
        item.move(newLayer, ElementPlacement.PLACEATBEGINNING);
      }
    }

    if (rootLayer.pageItems.length === 0 && doc.layers.length > 1) {
      rootLayer.remove();
    }
    return doc.layers.length;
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

  // =========================================================================
  // Artboard Alignment, Exact Per-Layer Bleed Clipping & Bounds Measurement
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

  /**
   * Clips ONLY individual overflowing items inside their owning top-level layer
   * strictly to the exact artboard rectangle [abLeft, abTop, abRight, abBottom].
   * NEVER merges or wraps the entire document into a single root Clip Group, so
   * every top-level semantic Illustrator layer remains intact and editable.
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
        var origName = '';
        try {
          origName = item.name ? String(item.name) : '';
        } catch (_nmErr) {}

        var clipGrp = container.groupItems.add();
        clipGrp.name = origName ? (origName + '_Clip') : 'Artboard_Bleed_Clip';
        clipGrp.move(item, ElementPlacement.PLACEBEFORE);

        item.move(clipGrp, ElementPlacement.INSIDE);

        var maskPath = clipGrp.pathItems.rectangle(abTop, abLeft, abW, abH);
        maskPath.filled = false;
        maskPath.stroked = false;
        maskPath.clipping = true;
        maskPath.move(clipGrp, ElementPlacement.PLACEATBEGINNING);

        clipGrp.clipped = true;
        clippedCount++;
        return true;
      } catch (_wrapErr) {
        return false;
      }
    }

    function processContainer(container) {
      if (!container) return;

      try {
        if (container.layers && container.layers.length > 0) {
          for (var sl = 0; sl < container.layers.length; sl++) {
            var subLayer = container.layers[sl];
            if (!subLayer.visible || subLayer.locked) continue;
            processContainer(subLayer);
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
              // Clamp axis-aligned rectangular clipping masks directly instead of nesting a second clip group
              if (
                existingMask.typename === 'PathItem' &&
                existingMask.closed === true &&
                existingMask.pathPoints &&
                existingMask.pathPoints.length === 4
              ) {
                var mb = existingMask.geometricBounds;
                if (mb && mb.length >= 4) {
                  var isAxisRect = true;
                  for (var mp = 0; mp < 4; mp++) {
                    var anc = existingMask.pathPoints[mp].anchor;
                    var onX = (Math.abs(anc[0] - mb[0]) < 0.05 || Math.abs(anc[0] - mb[2]) < 0.05);
                    var onY = (Math.abs(anc[1] - mb[1]) < 0.05 || Math.abs(anc[1] - mb[3]) < 0.05);
                    if (!onX || !onY) {
                      isAxisRect = false;
                      break;
                    }
                  }
                  if (isAxisRect) {
                    var cLeft = Math.max(abLeft, mb[0]);
                    var cRight = Math.min(abRight, mb[2]);
                    var cTop = Math.min(abTop, mb[1]);
                    var cBottom = Math.max(abBottom, mb[3]);
                    if (cRight > cLeft && cTop > cBottom) {
                      var clampedPts = [
                        [cLeft, cTop],
                        [cRight, cTop],
                        [cRight, cBottom],
                        [cLeft, cBottom]
                      ];
                      for (var rp = 0; rp < 4; rp++) {
                        existingMask.pathPoints[rp].anchor = clampedPts[rp];
                        existingMask.pathPoints[rp].leftDirection = clampedPts[rp];
                        existingMask.pathPoints[rp].rightDirection = clampedPts[rp];
                      }
                      clippedCount++;
                      continue;
                    }
                  }
                }
              }
            } catch (_exMaskErr) {}
          }
        }

        if (!itemOverflowsArtboard(item)) {
          continue;
        }

        wrapSingleItemWithArtboardClip(container, item);
      }
    }

    // Walk inside each top-level layer individually to preserve top-level layer structure
    for (var li = 0; li < doc.layers.length; li++) {
      var topLayer = doc.layers[li];
      if (!topLayer.visible || topLayer.locked) continue;
      processContainer(topLayer);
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
  // Pre-Export Live DOM Guard (Warns on Uncleaned Legacy SVGs)
  // =========================================================================

  function auditLiveDocumentBeforeEps(doc) {
    var audit = {
      topLayerCount: 0,
      liveRasterCount: 0,
      livePlacedCount: 0,
      opacityItemCount: 0,
      blendModeItemCount: 0,
      transparentGradientStopCount: 0,
      remainingStrokedCount: 0,
      remainingTextCount: 0,
      remainingSymbolCount: 0,
      patternFillCount: 0,
      sampleWarnings: []
    };

    try {
      audit.topLayerCount = doc.layers ? doc.layers.length : 0;
      audit.liveRasterCount = doc.rasterItems ? doc.rasterItems.length : 0;
      audit.livePlacedCount = doc.placedItems ? doc.placedItems.length : 0;
      audit.remainingTextCount = doc.textFrames ? doc.textFrames.length : 0;
      audit.remainingSymbolCount = doc.symbolItems ? doc.symbolItems.length : 0;
    } catch (_cntErr) {}

    function recordSample(msg) {
      if (audit.sampleWarnings.length < 6) {
        audit.sampleWarnings.push(msg);
      }
    }

    function inspectNode(node, labelPrefix) {
      if (!node) return;
      var nodeName = '';
      try {
        nodeName = node.name ? String(node.name) : node.typename;
      } catch (_nnErr) {
        nodeName = 'item';
      }
      var fullLabel = labelPrefix ? (labelPrefix + '/' + nodeName) : nodeName;

      try {
        if (typeof node.opacity === 'number' && node.opacity < 99.9) {
          audit.opacityItemCount++;
          recordSample('opacity=' + Math.round(node.opacity) + '% on ' + fullLabel);
        }
      } catch (_opErr) {}

      try {
        if (
          typeof BlendModes !== 'undefined' &&
          typeof node.blendingMode !== 'undefined' &&
          node.blendingMode !== BlendModes.NORMAL
        ) {
          audit.blendModeItemCount++;
          recordSample('blendMode=' + String(node.blendingMode) + ' on ' + fullLabel);
        }
      } catch (_bmErr) {}

      if (node.typename === 'PathItem') {
        try {
          if (!node.clipping && !node.guides && node.stroked === true && node.strokeWidth > 0) {
            if (!node.strokeColor || node.strokeColor.typename !== 'NoColor') {
              audit.remainingStrokedCount++;
              recordSample('unexpanded stroke on ' + fullLabel);
            }
          }
        } catch (_stAuditErr) {}
        try {
          if (node.filled === true && node.fillColor && node.fillColor.typename === 'PatternColor') {
            audit.patternFillCount++;
            recordSample('PatternColor fill on ' + fullLabel);
          }
          if (node.stroked === true && node.strokeColor && node.strokeColor.typename === 'PatternColor') {
            audit.patternFillCount++;
            recordSample('PatternColor stroke on ' + fullLabel);
          }
        } catch (_patAuditErr) {}
      }
    }

    function walkContainer(container, prefix) {
      if (!container) return;

      try {
        if (container.layers && container.layers.length > 0) {
          for (var l = 0; l < container.layers.length; l++) {
            var sub = container.layers[l];
            if (!sub || !sub.visible) continue;
            inspectNode(sub, prefix);
            var subName = sub.name ? String(sub.name) : ('Layer_' + (l + 1));
            walkContainer(sub, prefix ? (prefix + '/' + subName) : subName);
          }
        }
      } catch (_wlErr) {}

      try {
        if (container.pageItems && container.pageItems.length > 0) {
          for (var i = 0; i < container.pageItems.length; i++) {
            var item = container.pageItems[i];
            if (!item || item.hidden || item.guides) continue;
            inspectNode(item, prefix);
            if (item.typename === 'GroupItem') {
              var grpName = item.name ? String(item.name) : 'Group';
              walkContainer(item, prefix ? (prefix + '/' + grpName) : grpName);
            }
          }
        }
      } catch (_wpErr) {}
    }

    try {
      for (var li = 0; li < doc.layers.length; li++) {
        var topLayer = doc.layers[li];
        if (!topLayer || !topLayer.visible) continue;
        inspectNode(topLayer, '');
        var topName = topLayer.name ? String(topLayer.name) : ('Layer_' + (li + 1));
        walkContainer(topLayer, topName);
      }
    } catch (_topWalkErr) {}

    // Check gradient stops in document gradients table for stop-opacity < 100%
    try {
      if (doc.gradients && doc.gradients.length > 0) {
        for (var gi = 0; gi < doc.gradients.length; gi++) {
          var grd = doc.gradients[gi];
          if (!grd || !grd.gradientStops) continue;
          for (var si = 0; si < grd.gradientStops.length; si++) {
            try {
              var st = grd.gradientStops[si];
              if (typeof st.opacity === 'number' && st.opacity < 99.9) {
                audit.transparentGradientStopCount++;
                recordSample('gradientStop opacity=' + Math.round(st.opacity) + '% in ' + (grd.name || ('gradient_' + gi)));
              }
            } catch (_stErr) {}
          }
        }
      }
    } catch (_grdErr) {}

    return audit;
  }

  // =========================================================================
  // Binary-Safe 4-Gate Post-Export EPS Verifier
  // =========================================================================

  function readUint32LE(str, offset) {
    var b0 = str.charCodeAt(offset) & 0xFF;
    var b1 = str.charCodeAt(offset + 1) & 0xFF;
    var b2 = str.charCodeAt(offset + 2) & 0xFF;
    var b3 = str.charCodeAt(offset + 3) & 0xFF;
    return b0 + (b1 * 256) + (b2 * 65536) + (b3 * 16777216);
  }

  function readChunkedBytes(fileObj, totalLen) {
    var parts = [];
    var remaining = totalLen;
    var chunkSize = 262144; // 256 KB safe chunks for ExtendScript
    while (remaining > 0 && !fileObj.eof) {
      var toRead = remaining < chunkSize ? remaining : chunkSize;
      var chunk = fileObj.read(toRead);
      if (!chunk || chunk.length === 0) break;
      parts.push(chunk);
      remaining -= chunk.length;
    }
    return parts.join('');
  }

  /**
   * Binary-safe EPS QC verifier.
   * Explicitly sets file.encoding = 'BINARY' before opening, parses the 30-byte
   * DOS EPS binary header (0xC5 0xD0 0xD3 0xC6) when present, and seeks directly
   * to the PostScript section offset so binary COLORTIFF preview bytes never
   * break ExtendScript's string reader or trigger false raster positives.
   */
  function verifyExportedEps(epsFile, artboardInfo, liveAudit) {
    var result = {
      exists: false,
      fileBytes: 0,
      sizeKb: 0,
      sizeMb: 0,
      hasDosBinaryHeader: false,
      hasTiffPreview: false,
      sizePass: false,
      rasterPass: false,
      embeddedRasterHits: 0,
      transparencyPass: false,
      hasVisibleTransparencyValue: 'unknown',
      bboxPass: false,
      bboxText: 'not found',
      hiResBboxText: '',
      allPass: false,
      warnings: []
    };

    if (!epsFile) return result;
    var fresh = new File(epsFile.fsName);
    if (!fresh.exists) {
      result.warnings.push('EPS file not found on disk');
      return result;
    }

    result.exists = true;
    result.fileBytes = fresh.length;
    result.sizeKb = Math.round(result.fileBytes / 1024);
    result.sizeMb = result.fileBytes / (1024.0 * 1024.0);
    result.sizePass = result.fileBytes >= MIN_EPS_STOCK_BYTES;
    if (!result.sizePass) {
      result.warnings.push('File size ' + result.sizeKb + ' KB is below 500 KB floor');
    }

    var psText = '';
    try {
      // CRITICAL: explicitly set BINARY encoding before open() for DOS EPS + COLORTIFF safety
      fresh.encoding = 'BINARY';
      if (!fresh.open('r')) {
        result.warnings.push('Could not open EPS file for verification');
        return result;
      }

      var header30 = fresh.read(30);
      if (
        header30 &&
        header30.length >= 30 &&
        (header30.charCodeAt(0) & 0xFF) === 0xC5 &&
        (header30.charCodeAt(1) & 0xFF) === 0xD0 &&
        (header30.charCodeAt(2) & 0xFF) === 0xD3 &&
        (header30.charCodeAt(3) & 0xFF) === 0xC6
      ) {
        result.hasDosBinaryHeader = true;
        var psOffset = readUint32LE(header30, 4);
        var psLength = readUint32LE(header30, 8);
        var tiffLen = readUint32LE(header30, 24);
        result.hasTiffPreview = tiffLen > 0;

        if (psOffset >= 30 && psLength > 0 && (psOffset + psLength) <= result.fileBytes) {
          fresh.seek(psOffset, 0);
          psText = readChunkedBytes(fresh, psLength);
        } else {
          // Fallback: seek to 30 and read remaining
          fresh.seek(30, 0);
          psText = readChunkedBytes(fresh, Math.max(0, result.fileBytes - 30));
        }
      } else {
        // Pure ASCII EPS
        fresh.seek(0, 0);
        psText = readChunkedBytes(fresh, result.fileBytes);
      }

      fresh.close();
    } catch (readErr) {
      try { fresh.close(); } catch (_closeErr) {}
      result.warnings.push('EPS read error: ' + (readErr && readErr.message ? readErr.message : String(readErr)));
      return result;
    }

    // Gate 1: Zero Embedded Rasters (Live DOM + PostScript page drawing stream only)
    var liveTotalRasters =
      (liveAudit ? ((liveAudit.liveRasterCount || 0) + (liveAudit.livePlacedCount || 0)) : 0);

    var stripBlockByMarkers = function (src, startToken, endToken, stopAfterToken) {
      var out = src;
      var guard = 0;
      while (guard < 64) {
        guard++;
        var sIdx = out.indexOf(startToken);
        if (sIdx === -1) break;
        var eIdx = out.indexOf(endToken, sIdx + startToken.length);
        if (eIdx === -1) break;
        var cutEnd = eIdx + endToken.length;
        if (stopAfterToken) {
          var closeIdx = out.indexOf(stopAfterToken, cutEnd);
          if (closeIdx !== -1) {
            cutEnd = closeIdx + stopAfterToken.length;
          }
        } else {
          // Advance past the end of the endToken line (\r\n, \n, or \r)
          while (cutEnd < out.length) {
            var ch = out.charAt(cutEnd);
            if (ch === '\r') {
              cutEnd++;
              if (cutEnd < out.length && out.charAt(cutEnd) === '\n') cutEnd++;
              break;
            }
            if (ch === '\n') {
              cutEnd++;
              break;
            }
            cutEnd++;
          }
        }
        out = out.slice(0, sIdx) + out.slice(cutEnd);
      }
      return out;
    };

    var findEarliestEndMarker = function (src, fromIdx) {
      var endMarkers = ['%%PageTrailer', '%%Trailer', '%%EOF'];
      var earliest = -1;
      for (var em = 0; em < endMarkers.length; em++) {
        var found = src.indexOf(endMarkers[em], fromIdx);
        if (found !== -1 && (earliest === -1 || found < earliest)) {
          earliest = found;
        }
      }
      return earliest;
    };

    var pageStream = '';
    var endPageSetupToken = '%%EndPageSetup';
    var pageStartIdx = psText.indexOf(endPageSetupToken);
    if (pageStartIdx !== -1) {
      // Fast O(n) path: XMP, Prolog, Setup, and PageSetup all precede %%EndPageSetup
      var contentStart = pageStartIdx + endPageSetupToken.length;
      while (contentStart < psText.length) {
        var c = psText.charAt(contentStart);
        if (c === '\r') {
          contentStart++;
          if (contentStart < psText.length && psText.charAt(contentStart) === '\n') contentStart++;
          break;
        }
        if (c === '\n') {
          contentStart++;
          break;
        }
        contentStart++;
      }
      var pageEndIdx = findEarliestEndMarker(psText, contentStart);
      pageStream = (pageEndIdx !== -1)
        ? psText.slice(contentStart, pageEndIdx)
        : psText.slice(contentStart);
    } else {
      // Fallback for non-standard EPS without %%EndPageSetup: strip XMP/Prolog/Setup via fast indexOf
      var stripped = psText;
      stripped = stripBlockByMarkers(stripped, '<?xpacket', '<?xpacket end', '?>');
      stripped = stripBlockByMarkers(stripped, '%%BeginProlog', '%%EndProlog', null);
      stripped = stripBlockByMarkers(stripped, '%%BeginSetup', '%%EndSetup', null);
      stripped = stripBlockByMarkers(stripped, '%%BeginPageSetup', '%%EndPageSetup', null);
      var fallbackEndIdx = findEarliestEndMarker(stripped, 0);
      pageStream = (fallbackEndIdx !== -1) ? stripped.slice(0, fallbackEndIdx) : stripped;
    }

    var rasterHits = 0;
    var rasterPatterns = [
      /\/ImageType\b/,
      /\bcolorimage\b/,
      /\bimagemask\b/,
      /\bAGMIMG_[A-Za-z0-9_]+/,
      /%AI5_BeginRaster\b|\bBeginRaster\b/,
      /%%BeginBinary\b/,
      /(?:>>[ \t\r\n]*|\bcurrentdict[ \t\r\n]+|\bdict[ \t\r\n]+)img\b|(?:^|[\r\n])[ \t]*img[ \t]*(?:$|[\r\n])/
    ];
    for (var m = 0; m < rasterPatterns.length; m++) {
      if (rasterPatterns[m].test(pageStream)) {
        rasterHits++;
      }
    }
    result.embeddedRasterHits = rasterHits;
    result.rasterPass = (liveTotalRasters === 0 && rasterHits === 0);
    if (!result.rasterPass) {
      result.warnings.push(
        'Raster detected (Live: ' + liveTotalRasters + ', EPS stream markers: ' + rasterHits + ')'
      );
    }

    // Gate 2: HasVisibleTransparency === False in XMP metadata
    var xmpMatch = /<xmpTPg:HasVisibleTransparency>\s*([^<\s]+)\s*<\/xmpTPg:HasVisibleTransparency>/i.exec(psText);
    if (xmpMatch && xmpMatch[1]) {
      result.hasVisibleTransparencyValue = String(xmpMatch[1]);
      result.transparencyPass = /^false$/i.test(result.hasVisibleTransparencyValue);
    } else {
      // Some minimal EPS headers omit the XMP key when there is zero transparency
      var liveTransp =
        liveAudit
          ? ((liveAudit.opacityItemCount || 0) + (liveAudit.blendModeItemCount || 0) + (liveAudit.transparentGradientStopCount || 0))
          : 0;
      result.hasVisibleTransparencyValue = (liveTransp === 0) ? 'False (not flagged)' : 'unknown';
      result.transparencyPass = (liveTransp === 0);
    }
    if (!result.transparencyPass) {
      result.warnings.push('HasVisibleTransparency=' + result.hasVisibleTransparencyValue);
    }

    // Gate 3: Tight BoundingBox check strictly against exact artboard dimensions
    var targetW = artboardInfo ? Math.round(artboardInfo.width) : 0;
    var targetH = artboardInfo ? Math.round(artboardInfo.height) : 0;
    var headerSlice = psText.slice(0, Math.min(psText.length, 32768));

    var bbMatch = /^%%BoundingBox:\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/m.exec(headerSlice);
    var hiMatch = /^%%HiResBoundingBox:\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/m.exec(headerSlice);

    if (bbMatch) {
      var llx = parseFloat(bbMatch[1]);
      var lly = parseFloat(bbMatch[2]);
      var urx = parseFloat(bbMatch[3]);
      var ury = parseFloat(bbMatch[4]);
      var bbW = urx - llx;
      var bbH = ury - lly;
      result.bboxText = Math.round(bbW) + 'x' + Math.round(bbH) + ' [' + bbMatch[1] + ' ' + bbMatch[2] + ' ' + bbMatch[3] + ' ' + bbMatch[4] + ']';

      // Strict check: never allow +1 pt rounding overflow (e.g. 5335 on a 5334 artboard fails)
      var intOk = (targetW <= 0 || bbW <= targetW) && (targetH <= 0 || bbH <= targetH);
      var hiOk = true;

      if (hiMatch) {
        var hLlx = parseFloat(hiMatch[1]);
        var hLly = parseFloat(hiMatch[2]);
        var hUrx = parseFloat(hiMatch[3]);
        var hUry = parseFloat(hiMatch[4]);
        var hiW = hUrx - hLlx;
        var hiH = hUry - hLly;
        result.hiResBboxText = hiW.toFixed(2) + 'x' + hiH.toFixed(2);
        if ((targetW > 0 && hiW > targetW + BLEED_TOLERANCE_PT) || (targetH > 0 && hiH > targetH + BLEED_TOLERANCE_PT)) {
          hiOk = false;
        }
      }

      result.bboxPass = intOk && hiOk;
      if (!result.bboxPass) {
        result.warnings.push(
          'BoundingBox ' + result.bboxText + ' exceeds exact Artboard ' + targetW + 'x' + targetH
        );
      }
    } else {
      result.bboxPass = false;
      result.warnings.push('Missing %%BoundingBox header');
    }

    result.allPass = result.sizePass && result.rasterPass && result.transparencyPass && result.bboxPass;
    return result;
  }

  // =========================================================================
  // File Helpers & Isolated JPG Preview Export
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

    var pass1Bytes = getFreshFileSize(outJpgFile);
    if (exported && pass1Bytes > 0 && pass1Bytes < MIN_JPG_STOCK_BYTES) {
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
          usedMethod = pass2.method + ', ' + safeScale.toFixed(2) + 'x';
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
  // Single-Document Processing Pipeline (100% Opaque Native .AI & .EPS-10)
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
      topLayerCount: 0,
      unlockedCount: 0,
      removedHiddenCount: 0,
      brokenSymbolsCount: 0,
      purgedSymbolDefsCount: 0,
      expandedStrokes: 0,
      outlinedTexts: 0,
      removedStrayCount: 0,
      clippedOverflowCount: 0,
      artboardInfo: null,
      liveAudit: null,
      stats: null,
      aiSaved: false,
      aiSizeMb: 0,
      epsSaved: false,
      epsSizeBytes: 0,
      epsSizeKb: 0,
      epsSizeMb: 0,
      epsVerify: null,
      jpgInfo: null
    };

    // Crash-safe Batch Resume: skip only if every selected format already exists & passes floor
    if (cfg.skipExisting) {
      var aiReady = !cfg.exportAi || (getFreshFileSize(outAiFile) > 0);
      var epsReady = !cfg.exportEps || (getFreshFileSize(outEpsFile) >= MIN_EPS_STOCK_BYTES);
      var jpgReady = !cfg.exportJpg || (getFreshFileSize(outJpgFile) > 0);
      if (aiReady && epsReady && jpgReady) {
        report.ok = true;
        report.skipped = true;
        return report;
      }
    }

    var expectedSvgLayerNames = extractTopLevelSvgLayerNames(svgFile);

    var doc = null;
    try {
      doc = app.open(svgFile);

      // Step 1: Verify & snap active artboard coordinates to exact integers
      report.artboardInfo = verifyAndNormalizeArtboardRect(doc);

      // Step 2: Enforce RGB color mode
      if (doc.documentColorSpace !== DocumentColorSpace.RGB) {
        app.executeMenuCommand('doc-color-rgb');
      }

      // Step 3: Unlock ALL layers/items first, then delete hidden layers/items safely
      var cleanStats = unlockAndRemoveHiddenItems(doc);
      report.unlockedCount = cleanStats.unlockedCount;
      report.removedHiddenCount = cleanStats.removedHiddenCount;

      // Step 4: Promote top-level SVG groups & single-shape roots to true editable Illustrator layers
      report.topLayerCount = unpackRootGroupsToTopLevelLayers(doc, expectedSvgLayerNames);

      // Step 5: Break any nested symbol instances & purge unused symbol definitions
      var symStats = expandAllSymbolItems(doc);
      report.brokenSymbolsCount = symStats.brokenSymbolsCount;
      report.purgedSymbolDefsCount = symStats.purgedSymbolDefsCount;

      // Step 6: Safe per-layer stroke expansion + auto-outline any stray text frames
      report.expandedStrokes = expandAppearanceAndStrokes(doc);
      report.outlinedTexts = outlineAllTextFrames(doc);

      // Step 7: Remove stray 1-point paths, unpainted ghost objects, zero-area paths & empty groups
      report.removedStrayCount = cleanupStrayAndGhostPaths(doc);

      // Step 8: Exact per-layer/per-item bleed clipping (NEVER wraps whole doc in 1 root clip)
      report.stats = measureStats(doc);
      if (report.stats && report.stats.hasBleed) {
        report.clippedOverflowCount = clipOverflowingItemsToArtboard(doc);
        if (report.clippedOverflowCount > 0) {
          report.stats = measureStats(doc);
        }
      }

      // Step 9: Pre-export live DOM guard (detects uncleaned legacy opacity/blends/rasters/strokes/patterns)
      report.liveAudit = auditLiveDocumentBeforeEps(doc);

      // Export 1 (Optional): Art-Optimized JPG Preview
      if (cfg.exportJpg) {
        removeTargetAndStrayDuplicates(outFolder, outJpgFile, baseName, ['jpg', 'jpeg']);
        report.jpgInfo = exportSharpJpgPreview(doc, outJpgFile);
      }

      // Export 2: Native Adobe Illustrator (.ai) — 100% Opaque RGB, PDF-Compatible
      if (cfg.exportAi) {
        removeTargetAndStrayDuplicates(outFolder, outAiFile, baseName, ['ai']);
        doc.saveAs(outAiFile, getAiSaveOptions());
        var aiBytes = getFreshFileSize(outAiFile);
        report.aiSaved = aiBytes > 0;
        report.aiSizeMb = aiBytes > 0 ? (aiBytes / (1024.0 * 1024.0)) : 0;
      }

      // Export 3: Native Illustrator 10 EPS (.eps) — Mirror of Manual Illustrator EPS-10 Save
      if (cfg.exportEps) {
        removeTargetAndStrayDuplicates(outFolder, outEpsFile, baseName, ['eps']);
        configureEpsRasterSettings(doc);
        doc.saveAs(outEpsFile, getEps10Options());

        // Binary-safe 4-Gate QC Verification (DOS EPS header + COLORTIFF safe)
        report.epsVerify = verifyExportedEps(outEpsFile, report.artboardInfo, report.liveAudit);
        report.epsSaved = report.epsVerify.exists && report.epsVerify.fileBytes > 0;
        report.epsSizeBytes = report.epsVerify.fileBytes;
        report.epsSizeKb = report.epsVerify.sizeKb;
        report.epsSizeMb = report.epsVerify.sizeMb;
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
      'Native Adobe Illustrator (.ai) — 100% Opaque RGB, PDF-Compatible (Adobe Stock)'
    );
    exportAiChk.value = true;

    var exportEpsChk = formatsPanel.add(
      'checkbox',
      undefined,
      'Illustrator 10 EPS (.eps) — Native 8-Bit Color TIFF Preview, Level 2 RGB (Shutterstock / Freepik / Magnific)'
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
    var qcWarnCount = 0;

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
        qcWarnCount++;
        lines.push('   STATUS: FAILED — ' + r.error);
        lines.push('');
        continue;
      }

      lines.push(
        '   Layers: ' + r.topLayerCount +
        ' | Expanded Strokes: ' + r.expandedStrokes +
        (r.outlinedTexts > 0 ? (' | Outlined Texts: ' + r.outlinedTexts) : '') +
        (r.brokenSymbolsCount > 0 ? (' | Broken Symbols: ' + r.brokenSymbolsCount) : '') +
        (r.removedHiddenCount > 0 ? (' | Removed Hidden: ' + r.removedHiddenCount) : '') +
        (r.removedStrayCount > 0 ? (' | Removed Stray/Ghost: ' + r.removedStrayCount) : '') +
        (r.clippedOverflowCount > 0 ? (' | Per-Layer Bleed Clips: ' + r.clippedOverflowCount) : '')
      );

      if (r.liveAudit) {
        var liveIssues =
          (r.liveAudit.opacityItemCount || 0) +
          (r.liveAudit.blendModeItemCount || 0) +
          (r.liveAudit.transparentGradientStopCount || 0) +
          (r.liveAudit.liveRasterCount || 0) +
          (r.liveAudit.livePlacedCount || 0) +
          (r.liveAudit.remainingStrokedCount || 0) +
          (r.liveAudit.remainingTextCount || 0) +
          (r.liveAudit.remainingSymbolCount || 0) +
          (r.liveAudit.patternFillCount || 0);
        if (liveIssues > 0) {
          qcWarnCount++;
          lines.push(
            '   PRE-EXPORT WARNING (Uncleaned DOM): ' +
            'opacity<100%=' + r.liveAudit.opacityItemCount +
            ', blendModes=' + r.liveAudit.blendModeItemCount +
            ', alphaGradStops=' + r.liveAudit.transparentGradientStopCount +
            ', liveRasters=' + (r.liveAudit.liveRasterCount + r.liveAudit.livePlacedCount) +
            ', unexpandedStrokes=' + (r.liveAudit.remainingStrokedCount || 0) +
            ', liveText=' + (r.liveAudit.remainingTextCount || 0) +
            ', symbols=' + (r.liveAudit.remainingSymbolCount || 0) +
            ', patternFills=' + (r.liveAudit.patternFillCount || 0)
          );
          if (r.liveAudit.sampleWarnings && r.liveAudit.sampleWarnings.length > 0) {
            lines.push('     Samples: ' + r.liveAudit.sampleWarnings.join('; '));
          }
        }
      }

      if (cfg.exportAi) {
        if (r.aiSaved) {
          aiPassCount++;
          lines.push('   .AI  : ' + r.aiSizeMb.toFixed(2) + ' MB — PASS (100% Opaque RGB, PDF-Compatible)');
        } else {
          qcWarnCount++;
          lines.push('   .AI  : WARNING — File was not created or is empty');
        }
      }

      if (cfg.exportEps) {
        var v = r.epsVerify;
        if (r.epsSaved && v) {
          if (v.allPass) {
            epsPassCount++;
          } else {
            qcWarnCount++;
          }
          var qcTag = v.allPass ? 'PASS (4/4 QC Gates)' : 'WARN (' + v.warnings.join('; ') + ')';
          lines.push(
            '   .EPS : ' + r.epsSizeMb.toFixed(2) + ' MB (' + r.epsSizeKb + ' KB) — ' + qcTag
          );
          lines.push(
            '          Rasters: ' + (v.rasterPass ? '0 (PASS)' : ('DETECTED (' + v.embeddedRasterHits + ')')) +
            ' | HasVisibleTransparency: ' + v.hasVisibleTransparencyValue +
            ' | Preview: ' + (v.hasTiffPreview ? 'COLORTIFF 8-bit' : 'ASCII/None')
          );
          lines.push(
            '          BoundingBox: ' + v.bboxText +
            (v.hiResBboxText ? (' (HiRes: ' + v.hiResBboxText + ')') : '') +
            ' — ' + (v.bboxPass ? 'PASS' : 'EXCEEDS ARTBOARD')
          );
        } else {
          qcWarnCount++;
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
          qcWarnCount++;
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
    if (cfg.exportEps) headlineParts.push('.EPS QC PASS: ' + epsPassCount + '/' + total);
    if (qcWarnCount > 0) headlineParts.push('Warnings: ' + qcWarnCount);

    var headerLabel = summaryDlg.add('statictext', undefined, headlineParts.join('  |  '));
    headerLabel.characters = 84;

    var reportBox = summaryDlg.add('edittext', undefined, lines.join('\n'), {
      multiline: true,
      readonly: true,
      scrolling: true
    });
    reportBox.preferredSize = [700, 360];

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
        var epsText = r.epsSaved
          ? (r.epsSizeMb.toFixed(2) + ' MB (' + r.epsSizeKb + ' KB)')
          : 'none';
        var qcText = 'n/a';
        if (r.epsVerify) {
          qcText = r.epsVerify.allPass
            ? ('PASS[rasters=0,transp=' + r.epsVerify.hasVisibleTransparencyValue + ',bbox=' + r.epsVerify.bboxText + ']')
            : ('WARN[' + r.epsVerify.warnings.join('; ') + ']');
        }
        var liveWarn = '';
        if (r.liveAudit) {
          var liveIssues =
            (r.liveAudit.opacityItemCount || 0) +
            (r.liveAudit.blendModeItemCount || 0) +
            (r.liveAudit.transparentGradientStopCount || 0) +
            (r.liveAudit.remainingStrokedCount || 0) +
            (r.liveAudit.remainingTextCount || 0) +
            (r.liveAudit.remainingSymbolCount || 0) +
            (r.liveAudit.patternFillCount || 0);
          if (liveIssues > 0) {
            liveWarn =
              ' | LiveDOM(op=' + r.liveAudit.opacityItemCount +
              ',bm=' + r.liveAudit.blendModeItemCount +
              ',gs=' + r.liveAudit.transparentGradientStopCount +
              ',st=' + (r.liveAudit.remainingStrokedCount || 0) +
              ',tx=' + (r.liveAudit.remainingTextCount || 0) +
              ',sy=' + (r.liveAudit.remainingSymbolCount || 0) +
              ',pt=' + (r.liveAudit.patternFillCount || 0) + ')';
          }
        }
        var statusText = r.ok ? (r.skipped ? 'SKIPPED' : 'OK') : ('ERR: ' + r.error);
        var line =
          r.fileName +
          ' | ' + r.durationSec + 's' +
          ' | Layers: ' + r.topLayerCount +
          ' | AI: ' + aiText +
          ' | EPS: ' + epsText +
          ' | QC: ' + qcText +
          liveWarn +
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

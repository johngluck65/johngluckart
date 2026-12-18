/*
 * Shared fabrication helpers for the Voronoi Web Generator and Voronoi Image
 * Web.
 *
 * Only leaf primitives live here: units, the seeded PRNG, polygon math, sheet
 * packing, and a download helper. Each generator keeps its own geometry,
 * preview, and SVG export, because those differ by design:
 *
 *   Voronoi Web Generator  mat-based sheet SVG with softness-driven roundness
 *   Voronoi Image Web      sheet SVG with shared panel edges,
 *                          data-pattern-seeds, per-panel art offsets, and a
 *                          black-preview variant
 *
 * Load this file before the generator's own script.
 */
(function (global) {
  'use strict';

  var MM_PER_INCH = 25.4;
  var GUIDE_HOLE_DIAMETER_IN = 0.125;
  var GUIDE_HOLE_OFFSET_IN = 0.25;

  function mmToPx(mm, ppi) {
    return mm * ppi / MM_PER_INCH;
  }

  // Pixels per inch when a sheet's long edge is drawn at longEdgePx.
  function ppiFor(longEdgePx, longEdgeIn) {
    return longEdgePx / longEdgeIn;
  }

  // Mulberry-style PRNG. Same stream the generators have always used, so
  // patterns stay reproducible from a stored seed.
  function makeSeededRandom(seed) {
    var state = Number(seed) >>> 0;
    return function () {
      state = (state + 0x6D2B79F5) >>> 0;
      var value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }

  function drawPoly(ctx, pts) {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
  }

  function polyToSvgD(pts) {
    var d = 'M' + pts[0][0].toFixed(4) + ',' + pts[0][1].toFixed(4);
    for (var i = 1; i < pts.length; i++) {
      d += 'L' + pts[i][0].toFixed(4) + ',' + pts[i][1].toFixed(4);
    }
    return d + 'Z';
  }

  function polyArea(pts) {
    var a = 0;
    for (var i = 0; i < pts.length; i++) {
      var p1 = pts[i], p2 = pts[(i + 1) % pts.length];
      a += p1[0] * p2[1] - p2[0] * p1[1];
    }
    return Math.abs(a) / 2;
  }

  function shrinkPoly(pts, factor) {
    var cx = 0, cy = 0, i;
    for (i = 0; i < pts.length; i++) { cx += pts[i][0]; cy += pts[i][1]; }
    cx /= pts.length; cy /= pts.length;
    return pts.map(function (p) {
      return [cx + (p[0] - cx) * factor, cy + (p[1] - cy) * factor];
    });
  }

  function angleAt(prev, cur, next) {
    var v1x = prev[0] - cur[0], v1y = prev[1] - cur[1];
    var v2x = next[0] - cur[0], v2y = next[1] - cur[1];
    var dot = v1x * v2x + v1y * v2y;
    var cross = v1x * v2y - v1y * v2x;
    return Math.atan2(Math.abs(cross), dot);
  }

  // Centre as many whole pieces as fit on a stock sheet.
  // Returns {count, positions:[{x,y,rotated}], cols, rows, w, h}.
  function fitForSheet(pieceW, pieceH, stockW, stockH, margin, gap) {
    margin = margin === undefined ? 0.125 : margin;
    gap = gap === undefined ? 0 : gap;
    var usableW = stockW - margin * 2, usableH = stockH - margin * 2;
    var cols = Math.max(0, Math.floor((usableW + gap + 1e-9) / (pieceW + gap)));
    var rows = Math.max(0, Math.floor((usableH + gap + 1e-9) / (pieceH + gap)));
    var count = cols * rows;
    if (count < 1) return { count: 0, positions: [], cols: 0, rows: 0, w: pieceW, h: pieceH, rotated: false };
    var totalW = cols * pieceW + (cols - 1) * gap;
    var totalH = rows * pieceH + (rows - 1) * gap;
    var x0 = (stockW - totalW) / 2, y0 = (stockH - totalH) / 2;
    var positions = [];
    for (var row = 0; row < rows; row++) {
      for (var col = 0; col < cols; col++) {
        positions.push({ x: x0 + col * (pieceW + gap), y: y0 + row * (pieceH + gap), rotated: false });
      }
    }
    return { count: count, positions: positions, cols: cols, rows: rows, w: pieceW, h: pieceH, rotated: false };
  }

  // Four guide-hole centres inside one panel, in panel-local pixels.
  function guideHoleCenters(panelWIn, panelHIn, ppi) {
    var offset = GUIDE_HOLE_OFFSET_IN * ppi;
    return [
      [offset, offset],
      [panelWIn * ppi - offset, offset],
      [offset, panelHIn * ppi - offset],
      [panelWIn * ppi - offset, panelHIn * ppi - offset]
    ];
  }

  function guideHoleRadiusPx(ppi) {
    return (GUIDE_HOLE_DIAMETER_IN / 2) * ppi;
  }

  // Range sliders: clicking a control row selects its slider (so the row's
  // label or value readout works as a click target), and Left/Right arrows
  // step the selected slider. Browsers usually do this natively, but click
  // focus and arrow stepping vary across browsers and embedded webviews, so
  // both are handled explicitly.
  function enableRangeKeyboard(doc) {
    doc = doc || document;
    function rangeFor(node) {
      if (!node) return null;
      if (node.tagName === 'INPUT' && node.type === 'range') return node.disabled ? null : node;
      if (/^(INPUT|SELECT|TEXTAREA|BUTTON|OPTION|A)$/.test(node.tagName)) return null;
      var row = node.closest ? node.closest('.ctrl') : null;
      if (!row) return null;
      var range = row.querySelector('input[type=range]');
      return range && !range.disabled ? range : null;
    }
    doc.addEventListener('mousedown', function (e) {
      var range = rangeFor(e.target);
      if (!range) return;
      // Clicking the label or value readout must not let the browser drop
      // focus back to <body> before the slider takes it.
      if (e.target !== range) e.preventDefault();
      try { range.focus(); } catch (_) {}
    }, true);
    doc.addEventListener('keydown', function (e) {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      var el = doc.activeElement;
      if (!el || el.tagName !== 'INPUT' || el.type !== 'range' || el.disabled) return;
      var forward = e.key === 'ArrowRight' || e.key === 'ArrowUp';
      var back = e.key === 'ArrowLeft' || e.key === 'ArrowDown';
      if (!forward && !back) return;
      e.preventDefault();
      var step = (Number(el.step) || 1) * (e.shiftKey ? 10 : 1);
      var min = el.min === '' ? 0 : Number(el.min);
      var max = el.max === '' ? 100 : Number(el.max);
      var current = Number(el.value);
      var next = Math.max(min, Math.min(max, current + (forward ? step : -step)));
      if (next === current) return;
      el.value = String(next);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, true);
  }

  // Save a Blob through a temporary object URL. The anchor is attached to the
  // document while clicked, which some browsers require to start a download.
  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // Save text (SVG, HTML, ...) through a temporary object URL.
  function downloadTextFile(text, filename, mime) {
    downloadBlob(new Blob([text], { type: mime || 'text/plain' }), filename);
  }

  global.Fab = {
    MM_PER_INCH: MM_PER_INCH,
    GUIDE_HOLE_DIAMETER_IN: GUIDE_HOLE_DIAMETER_IN,
    GUIDE_HOLE_OFFSET_IN: GUIDE_HOLE_OFFSET_IN,
    mmToPx: mmToPx,
    ppiFor: ppiFor,
    makeSeededRandom: makeSeededRandom,
    drawPoly: drawPoly,
    polyToSvgD: polyToSvgD,
    polyArea: polyArea,
    shrinkPoly: shrinkPoly,
    angleAt: angleAt,
    fitForSheet: fitForSheet,
    guideHoleCenters: guideHoleCenters,
    guideHoleRadiusPx: guideHoleRadiusPx,
    enableRangeKeyboard: enableRangeKeyboard,
    downloadBlob: downloadBlob,
    downloadTextFile: downloadTextFile
  };
})(typeof window !== 'undefined' ? window : this);

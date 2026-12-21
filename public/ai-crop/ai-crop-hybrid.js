/**
 * KADAM XEROX — Phase 5 Hybrid Auto Crop Stage 2/3 Engine (Staging)
 * Self-contained local browser AI boundary & overlap arbitrator using
 * DocsaidLab/DocAligner (LCNet100, Apache-2.0) + onnxruntime-web WASM.
 *
 * Strictly lazy-loaded: neither ort.min.js nor lcnet100.onnx (~7.08 MB gzip)
 * is fetched unless Stage 1 triggers an ambiguous/overlapping scene AND the
 * hybrid feature flag is enabled. Includes 8s timeout + Phase 3 CV fallback.
 */
(function (global) {
  'use strict';

  var DEFAULT_TIMEOUT_MS = 8000;
  var DEFAULT_MODEL_URL = '/ai-crop/lcnet100.onnx';
  var DEFAULT_ORT_URL = '/ai-crop/ort/ort.min.js';
  var DEFAULT_WASM_BASE = '/ai-crop/ort/';
  var CACHE_NAME = 'kadam-ai-crop-v1';

  var _ortPromise = null;
  var _session = null;
  var _sessionPromise = null;

  function loadOrtScript(timeoutMs, ortUrl) {
    if (global.ort) return Promise.resolve(global.ort);
    if (_ortPromise) return _ortPromise;
    var url = ortUrl || DEFAULT_ORT_URL;
    var tMs = timeoutMs || DEFAULT_TIMEOUT_MS;
    _ortPromise = new Promise(function (resolve, reject) {
      var settled = false;
      var sc = document.createElement('script');
      sc.src = url;
      sc.async = true;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        _ortPromise = null;
        reject(new Error('ORT_SCRIPT_TIMEOUT_' + tMs + 'MS'));
      }, tMs);
      sc.onload = function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (global.ort) resolve(global.ort);
        else { _ortPromise = null; reject(new Error('ORT_GLOBAL_MISSING')); }
      };
      sc.onerror = function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        _ortPromise = null;
        reject(new Error('ORT_SCRIPT_LOAD_FAILED'));
      };
      (document.head || document.documentElement).appendChild(sc);
    });
    return _ortPromise;
  }

  async function fetchArrayBufferWithTimeout(url, timeoutMs) {
    var tMs = timeoutMs || DEFAULT_TIMEOUT_MS;
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () {
      if (ctrl) ctrl.abort('MODEL_FETCH_TIMEOUT_' + tMs + 'MS');
    }, tMs);
    try {
      var resp = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
      if (!resp.ok) throw new Error('HTTP_' + resp.status);
      return await resp.arrayBuffer();
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadDocAlignerSession(modelUrl, timeoutMs, ortUrl, deadlineTs) {
    if (_session) return _session;
    if (_sessionPromise) return _sessionPromise;
    var url = modelUrl || DEFAULT_MODEL_URL;
    var tMs = timeoutMs || DEFAULT_TIMEOUT_MS;
    var deadline = deadlineTs || (Date.now() + tMs);
    function remMs() { return Math.max(50, deadline - Date.now()); }

    _sessionPromise = (async function () {
      if (Date.now() >= deadline) throw new Error('TIMEOUT_BEFORE_ORT');
      var ort = await loadOrtScript(remMs(), ortUrl);
      ort.env.wasm.wasmPaths = DEFAULT_WASM_BASE;
      ort.env.wasm.numThreads = 1; // Works without COOP/COEP headers (preserves payment popups)
      ort.env.wasm.simd = true;

      if (Date.now() >= deadline) throw new Error('TIMEOUT_BEFORE_MODEL_FETCH');
      var buf = null;
      if (typeof caches !== 'undefined') {
        try {
          var cache = await caches.open(CACHE_NAME);
          var hit = await cache.match(url);
          if (hit) {
            buf = await hit.arrayBuffer();
          } else {
            var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            var curRem = remMs();
            var timer = setTimeout(function () {
              if (ctrl) ctrl.abort('MODEL_FETCH_TIMEOUT_' + tMs + 'MS');
            }, curRem);
            try {
              var netResp = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
              if (!netResp.ok) throw new Error('HTTP_' + netResp.status);
              buf = await netResp.clone().arrayBuffer();
              if (Date.now() >= deadline) throw new Error('TIMEOUT_MODEL_BODY');
              try { await cache.put(url, netResp); } catch (putErr) {}
            } finally {
              clearTimeout(timer);
            }
          }
        } catch (cacheOrFetchErr) {
          var msg = String(cacheOrFetchErr && (cacheOrFetchErr.message || cacheOrFetchErr));
          if (msg.indexOf('HTTP_') === 0 || msg.indexOf('TIMEOUT') !== -1 || msg.indexOf('Abort') !== -1) {
            throw cacheOrFetchErr;
          }
          buf = await fetchArrayBufferWithTimeout(url, remMs());
        }
      } else {
        buf = await fetchArrayBufferWithTimeout(url, remMs());
      }

      if (Date.now() >= deadline) throw new Error('TIMEOUT_BEFORE_SESSION_CREATE');
      var sessTimeoutTimer = null;
      var sessTimeoutPromise = new Promise(function (_, reject) {
        sessTimeoutTimer = setTimeout(function () {
          reject(new Error('SESSION_CREATE_TIMEOUT_' + tMs + 'MS'));
        }, remMs());
      });
      try {
        _session = await Promise.race([
          ort.InferenceSession.create(buf, { executionProviders: ['wasm'] }),
          sessTimeoutPromise
        ]);
      } finally {
        clearTimeout(sessTimeoutTimer);
      }
      return _session;
    })().catch(function (err) {
      _sessionPromise = null;
      throw err;
    });

    return _sessionPromise;
  }

  function resetSessionForTest() {
    _session = null;
    _sessionPromise = null;
  }

  function preprocessBGR(canvas, roi, targetSize) {
    var c = document.createElement('canvas');
    c.width = targetSize;
    c.height = targetSize;
    var ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    var sx = roi ? roi.x : 0;
    var sy = roi ? roi.y : 0;
    var sw = roi ? roi.w : canvas.width;
    var sh = roi ? roi.h : canvas.height;
    ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, targetSize, targetSize);
    var rgba = ctx.getImageData(0, 0, targetSize, targetSize).data;
    var hw = targetSize * targetSize;
    var floatData = new Float32Array(3 * hw);
    for (var i = 0; i < hw; i++) {
      var p = i * 4;
      floatData[i]          = rgba[p + 2] / 255.0; // B
      floatData[hw + i]     = rgba[p + 1] / 255.0; // G
      floatData[2 * hw + i] = rgba[p]     / 255.0; // R
    }
    return { tensor: new global.ort.Tensor('float32', floatData, [1, 3, targetSize, targetSize]), sx: sx, sy: sy, sw: sw, sh: sh };
  }

  function decodeHeatmaps(hmData, channels, hmH, hmW, sx, sy, sw, sh, thr) {
    var corners = [];
    var peaks = [];
    var visited = new Uint8Array(hmH * hmW);
    var queue = new Int32Array(hmH * hmW);
    for (var ch = 0; ch < Math.min(4, channels); ch++) {
      var off = ch * hmH * hmW;
      var maxVal = 0;
      for (var i = 0; i < hmH * hmW; i++) if (hmData[off + i] > maxVal) maxVal = hmData[off + i];
      peaks.push(maxVal);
      if (maxVal < thr) return { corners: null, peaks: peaks };
      visited.fill(0);
      var bestArea = 0, bestCx = 0, bestCy = 0;
      for (var y = 0; y < hmH; y++) {
        for (var x = 0; x < hmW; x++) {
          var idx = y * hmW + x;
          if (visited[idx] || hmData[off + idx] < thr) continue;
          var qh = 0, qt = 0, area = 0, sumW = 0, sumX = 0, sumY = 0;
          queue[qt++] = idx; visited[idx] = 1;
          while (qh < qt) {
            var cur = queue[qh++];
            var cx = cur % hmW, cy = (cur - cx) / hmW;
            var w = hmData[off + cur];
            area++; sumW += w; sumX += cx * w; sumY += cy * w;
            if (cx > 0 && !visited[cur - 1] && hmData[off + cur - 1] >= thr) { visited[cur - 1] = 1; queue[qt++] = cur - 1; }
            if (cx < hmW - 1 && !visited[cur + 1] && hmData[off + cur + 1] >= thr) { visited[cur + 1] = 1; queue[qt++] = cur + 1; }
            if (cy > 0 && !visited[cur - hmW] && hmData[off + cur - hmW] >= thr) { visited[cur - hmW] = 1; queue[qt++] = cur - hmW; }
            if (cy < hmH - 1 && !visited[cur + hmW] && hmData[off + cur + hmW] >= thr) { visited[cur + hmW] = 1; queue[qt++] = cur + hmW; }
          }
          if (area > bestArea) { bestArea = area; bestCx = sumX / (sumW || 1); bestCy = sumY / (sumW || 1); }
        }
      }
      if (bestArea === 0) return { corners: null, peaks: peaks };
      corners.push({
        x: sx + ((bestCx + 0.5) / hmW) * sw,
        y: sy + ((bestCy + 0.5) / hmH) * sh
      });
    }
    return { corners: corners, peaks: peaks };
  }

  function polyArea(pts) {
    var a = 0;
    for (var i = 0; i < 4; i++) {
      var j = (i + 1) % 4;
      a += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
    }
    return Math.abs(a) / 2;
  }

  function isConvexQuad(pts) {
    if (!pts || pts.length !== 4) return false;
    var sign = 0;
    for (var i = 0; i < 4; i++) {
      var a = pts[i], b = pts[(i + 1) % 4], c = pts[(i + 2) % 4];
      var cr = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (cr !== 0) {
        var s = cr > 0 ? 1 : -1;
        if (sign === 0) sign = s;
        else if (s !== sign) return false;
      }
    }
    return true;
  }

  function validateQuadGeom(pts, W, H) {
    if (!isConvexQuad(pts)) return false;
    var area = polyArea(pts) / (W * H);
    if (area < 0.06 || area > 0.98) return false;
    for (var i = 0; i < 4; i++) {
      var p0 = pts[(i + 3) % 4], p1 = pts[i], p2 = pts[(i + 1) % 4];
      var v1x = p0.x - p1.x, v1y = p0.y - p1.y, v2x = p2.x - p1.x, v2y = p2.y - p1.y;
      var m1 = Math.hypot(v1x, v1y), m2 = Math.hypot(v2x, v2y);
      if (m1 < Math.min(W, H) * 0.12 || m2 < Math.min(W, H) * 0.12) return false;
      var ang = Math.acos(Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (m1 * m2)))) * 180 / Math.PI;
      if (Math.abs(ang - 90) > 52) return false;
    }
    return true;
  }

  function addSafePadding(corners, W, H, frac) {
    var cx = corners.reduce(function (s, p) { return s + p.x; }, 0) / 4;
    var cy = corners.reduce(function (s, p) { return s + p.y; }, 0) / 4;
    var padPx = Math.max(2, Math.hypot(corners[2].x - corners[0].x, corners[2].y - corners[0].y) * frac);
    return corners.map(function (p) {
      var dx = p.x - cx, dy = p.y - cy, d = Math.hypot(dx, dy) || 1;
      return {
        x: Math.round(Math.max(0, Math.min(W, p.x + (dx / d) * padPx))),
        y: Math.round(Math.max(0, Math.min(H, p.y + (dy / d) * padPx)))
      };
    });
  }

  function findNestedForegroundDocument(canvas, cvQuad) {
    var W = canvas.width, H = canvas.height;
    var scale = Math.min(1, 260 / Math.max(W, H));
    var pw = Math.round(W * scale), ph = Math.round(H * scale);
    var pc = document.createElement('canvas');
    pc.width = pw; pc.height = ph;
    var pCtx = pc.getContext('2d');
    pCtx.drawImage(canvas, 0, 0, pw, ph);
    var rgba = pCtx.getImageData(0, 0, pw, ph).data;
    var total = pw * ph;

    var lum = new Uint8Array(total);
    var sat = new Uint8Array(total);
    for (var i = 0; i < total; i++) {
      var r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
      lum[i] = (r * 77 + g * 150 + b * 29) >> 8;
      sat[i] = Math.max(r, g, b) - Math.min(r, g, b);
    }

    var qSmall = cvQuad.map(function (p) { return { x: p.x * scale, y: p.y * scale }; });
    var cx = qSmall.reduce(function (s, p) { return s + p.x; }, 0) / 4;
    var cy = qSmall.reduce(function (s, p) { return s + p.y; }, 0) / 4;
    var outerTopAngle = Math.atan2(qSmall[1].y - qSmall[0].y, qSmall[1].x - qSmall[0].x);
    var outerArea = polyArea(qSmall);

    function isInsideShrink(x, y, poly, sFactor) {
      var sp = poly.map(function (p) { return { x: cx + (p.x - cx) * sFactor, y: cy + (p.y - cy) * sFactor }; });
      var inside = false;
      for (var ii = 0, jj = 3; ii < 4; jj = ii++) {
        var xi = sp[ii].x, yi = sp[ii].y, xj = sp[jj].x, yj = sp[jj].y;
        if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi + 1e-6) + xi)) inside = !inside;
      }
      return inside;
    }

    var bandL = 0, bandCnt = 0, cenL = 0, cenCnt = 0;
    for (var y = 4; y < ph - 4; y += 2) {
      for (var x = 4; x < pw - 4; x += 2) {
        var idx = y * pw + x;
        if (!isInsideShrink(x, y, qSmall, 0.94)) continue;
        if (!isInsideShrink(x, y, qSmall, 0.80)) {
          bandL += lum[idx]; bandCnt++;
        } else if (isInsideShrink(x, y, qSmall, 0.45)) {
          cenL += lum[idx]; cenCnt++;
        }
      }
    }
    if (!bandCnt || !cenCnt) return { hasOverlapConflict: false, isBlankCarrier: false };

    var gradX = new Float32Array(total), gradY = new Float32Array(total), gradM = new Float32Array(total);
    for (var gy0 = 2; gy0 < ph - 2; gy0++) {
      for (var gx0 = 2; gx0 < pw - 2; gx0++) {
        if (!isInsideShrink(gx0, gy0, qSmall, 0.93)) continue;
        var ii2 = gy0 * pw + gx0;
        var gx = -lum[ii2 - pw - 1] + lum[ii2 - pw + 1] - 2 * lum[ii2 - 1] + 2 * lum[ii2 + 1] - lum[ii2 + pw - 1] + lum[ii2 + pw + 1];
        var gy = -lum[ii2 - pw - 1] - 2 * lum[ii2 - pw] - lum[ii2 - pw + 1] + lum[ii2 + pw - 1] + 2 * lum[ii2 + pw] + lum[ii2 + pw + 1];
        gradX[ii2] = gx; gradY[ii2] = gy; gradM[ii2] = Math.hypot(gx, gy);
      }
    }

    var avgBandL = bandL / bandCnt;
    var avgCenL = cenL / cenCnt;
    var rotatedEdgeEnergy = 0, totalEdgeEnergy = 0;
    var outerDeg = ((outerTopAngle * 180 / Math.PI) % 90 + 90) % 90;
    for (var ry = 2; ry < ph - 2; ry++) {
      for (var rx = 2; rx < pw - 2; rx++) {
        var gm = gradM[ry * pw + rx];
        if (gm < 26) continue;
        totalEdgeEnergy += gm;
        var edAng = ((Math.atan2(gradY[ry * pw + rx], gradX[ry * pw + rx]) * 180 / Math.PI) % 90 + 90) % 90;
        var diff = Math.abs(edAng - outerDeg);
        if (diff > 45) diff = 90 - diff;
        if (diff > 3.5 && diff < 40) rotatedEdgeEnergy += gm;
      }
    }
    var rotatedRatio = totalEdgeEnergy > 0 ? rotatedEdgeEnergy / totalEdgeEnergy : 0;

    var coreCnt = 0;
    var coreThr = Math.min(253, Math.round(avgBandL + Math.max(4, (avgCenL - avgBandL) * 0.45)));
    if (avgCenL - avgBandL >= 4.5) {
      for (var cy0 = 2; cy0 < ph - 2; cy0++) {
        for (var cx0 = 2; cx0 < pw - 2; cx0++) {
          var idxC = cy0 * pw + cx0;
          if (isInsideShrink(cx0, cy0, qSmall, 0.94) && lum[idxC] >= coreThr) coreCnt++;
        }
      }
    }

    var ringBlank = 0, ringEdge = 0, ringTot = 0, cenEdge = 0, cenTot = 0;
    var bandSat = 0, cenSat = 0;
    for (var by = 3; by < ph - 3; by += 2) {
      for (var bx = 3; bx < pw - 3; bx += 2) {
        var bi = by * pw + bx;
        if (!isInsideShrink(bx, by, qSmall, 0.92)) continue;
        var g2 = Math.abs(lum[bi + 1] - lum[bi - 1]) + Math.abs(lum[bi + pw] - lum[bi - pw]);
        if (!isInsideShrink(bx, by, qSmall, 0.72)) {
          ringTot++; bandSat += sat[bi];
          if (g2 > 22) ringEdge++;
          if (g2 <= 12 && lum[bi] >= 232) ringBlank++;
        } else if (isInsideShrink(bx, by, qSmall, 0.55)) {
          cenTot++; cenSat += sat[bi];
          if (g2 > 22) cenEdge++;
        }
      }
    }
    var meanBandSat = bandSat / bandCnt;
    var meanCenSat = cenSat / cenCnt;
    var ringBlankFrac = ringTot ? ringBlank / ringTot : 0;
    var ringEdgeFrac = ringTot ? ringEdge / ringTot : 1;
    var cenEdgeFrac = cenTot ? cenEdge / cenTot : 0;
    var isBlankCarrier = ringBlankFrac >= 0.90 && ringEdgeFrac <= 0.04 && cenEdgeFrac >= 0.08;

    var xsCV = cvQuad.map(function (p) { return p.x; });
    var ysCV = cvQuad.map(function (p) { return p.y; });
    var minXCV = Math.min.apply(null, xsCV), maxXCV = Math.max.apply(null, xsCV);
    var minYCV = Math.min.apply(null, ysCV), maxYCV = Math.max.apply(null, ysCV);
    var bwCV = maxXCV - minXCV, bhCV = maxYCV - minYCV;
    var roiInset015 = {
      x: Math.max(0, Math.round(minXCV + bwCV * 0.015)),
      y: Math.max(0, Math.round(minYCV + bhCV * 0.015)),
      w: Math.max(60, Math.round(bwCV * 0.97)),
      h: Math.max(60, Math.round(bhCV * 0.97))
    };

    var hasOverlapSignal = isBlankCarrier || rotatedRatio > 0.22 ||
      (avgCenL - avgBandL >= 5 && coreCnt > outerArea * 0.25 && coreCnt < outerArea * 0.85) ||
      (meanCenSat > 16 && meanBandSat < 4.5);

    return {
      hasOverlapConflict: hasOverlapSignal,
      isBlankCarrier: isBlankCarrier,
      ringBlankFrac: +ringBlankFrac.toFixed(3),
      ringEdgeFrac: +ringEdgeFrac.toFixed(3),
      cenEdgeFrac: +cenEdgeFrac.toFixed(3),
      rotatedRatio: +rotatedRatio.toFixed(3),
      bandLumDiff: +(avgCenL - avgBandL).toFixed(1),
      meanBandSat: +meanBandSat.toFixed(1),
      meanCenSat: +meanCenSat.toFixed(1),
      roiInset015: roiInset015,
      qSmallBBox: {
        x: Math.max(0, minXCV + 15),
        y: Math.max(0, minYCV + 15),
        w: Math.max(50, bwCV - 30),
        h: Math.max(50, bhCV - 30)
      }
    };
  }

  // Independent evidence check for Bug B: verify exposed wings between outer cvQuad and inner fgQuad
  // are genuine bright paper (second underlying sheet) rather than dark table/blue desk/shadow.
  function verifyExposedBottomSheet(canvas, cvQuad, fgQuad) {
    if (!cvQuad || !fgQuad) return false;
    var W = canvas.width, H = canvas.height;
    var scale = Math.min(1, 240 / Math.max(W, H));
    var pw = Math.round(W * scale), ph = Math.round(H * scale);
    var pc = document.createElement('canvas'); pc.width = pw; pc.height = ph;
    pc.getContext('2d').drawImage(canvas, 0, 0, pw, ph);
    var d = pc.getContext('2d').getImageData(0, 0, pw, ph).data;
    var qOut = cvQuad.map(function (p) { return { x: p.x * scale, y: p.y * scale }; });
    var qIn = fgQuad.map(function (p) { return { x: p.x * scale, y: p.y * scale }; });
    function ptIn(x, y, poly) {
      var ins = false;
      for (var i = 0, j = 3; i < 4; j = i++) {
        if (((poly[i].y > y) !== (poly[j].y > y)) && (x < (poly[j].x - poly[i].x) * (y - poly[i].y) / (poly[j].y - poly[i].y + 1e-6) + poly[i].x)) ins = !ins;
      }
      return ins;
    }
    var lumSum = 0, brightPaperCnt = 0, wingCnt = 0;
    for (var y = 2; y < ph - 2; y += 2) {
      for (var x = 2; x < pw - 2; x += 2) {
        if (ptIn(x, y, qOut) && !ptIn(x, y, qIn)) {
          var p = (y * pw + x) * 4;
          var r = d[p], g = d[p + 1], b = d[p + 2];
          var lum = (r * 77 + g * 150 + b * 29) >> 8;
          var sat = Math.max(r, g, b) - Math.min(r, g, b);
          wingCnt++;
          lumSum += lum;
          if (lum >= 195 && sat <= 42) brightPaperCnt++;
        }
      }
    }
    if (wingCnt < 40) return false;
    var meanLum = lumSum / wingCnt;
    var brightFrac = brightPaperCnt / wingCnt;
    return meanLum >= 165 && brightFrac >= 0.35;
  }

  // Multi-factor outer boundary, ink-preservation, and geometry evaluator (Bugs A & C)
  function evaluateBoundaryEvidence(canvas, quad) {
    if (!quad || quad.length !== 4) return null;
    var W = canvas.width, H = canvas.height;
    var sc = Math.min(1, 320 / Math.max(W, H));
    var pw = Math.round(W * sc), ph = Math.round(H * sc);
    var c = document.createElement('canvas'); c.width = pw; c.height = ph;
    c.getContext('2d').drawImage(canvas, 0, 0, pw, ph);
    var d = c.getContext('2d').getImageData(0, 0, pw, ph).data;
    var lum = new Uint8Array(pw * ph);
    for (var i = 0; i < pw * ph; i++) lum[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;

    var q = quad.map(function (p) { return { x: p.x * sc, y: p.y * sc }; });
    var areaFrac = polyArea(q) / (pw * ph);
    var cx = q.reduce(function (s, p) { return s + p.x; }, 0) / 4;
    var cy = q.reduce(function (s, p) { return s + p.y; }, 0) / 4;

    function ptIn(x, y, poly) {
      var ins = false;
      for (var ii = 0, jj = 3; ii < 4; jj = ii++) {
        if (((poly[ii].y > y) !== (poly[jj].y > y)) && (x < (poly[jj].x - poly[ii].x) * (y - poly[ii].y) / (poly[jj].y - poly[ii].y + 1e-6) + poly[ii].x)) ins = !ins;
      }
      return ins;
    }

    // 1. Edge contrast support + same-paper continuity across cut borders
    var edgeScores = [];
    var samePaperCuts = 0;
    for (var e = 0; e < 4; e++) {
      var A = q[e], B = q[(e + 1) % 4], dx = B.x - A.x, dy = B.y - A.y, L = Math.hypot(dx, dy) || 1;
      var nx = dy / L, ny = -dx / L;
      if (((A.x + B.x) / 2 - cx) * nx + ((A.y + B.y) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; }
      var hits = 0, tot = 0, samePts = 0, interiorChk = 0;
      for (var k = 0; k < 20; k++) {
        var t = 0.08 + (k / 19) * 0.84;
        var px = A.x + dx * t, py = A.y + dy * t;
        var ix = Math.round(px), iy = Math.round(py);
        if (ix <= 2 || ix >= pw - 3 || iy <= 2 || iy >= ph - 3) {
          tot++; hits += 0.5; continue;
        }
        var xI = Math.max(0, Math.min(pw - 1, Math.round(px - nx * 4)));
        var yI = Math.max(0, Math.min(ph - 1, Math.round(py - ny * 4)));
        var xO = Math.max(0, Math.min(pw - 1, Math.round(px + nx * 4)));
        var yO = Math.max(0, Math.min(ph - 1, Math.round(py + ny * 4)));
        var lIn = lum[yI * pw + xI], lOut = lum[yO * pw + xO], lAt = lum[iy * pw + ix];
        tot++;
        if (Math.abs(lIn - lOut) >= 12 || (lIn - lAt >= 10 && lIn >= 180)) hits++;

        var xI8 = Math.max(0, Math.min(pw - 1, Math.round(px - nx * 8)));
        var yI8 = Math.max(0, Math.min(ph - 1, Math.round(py - ny * 8)));
        var xO8 = Math.max(0, Math.min(pw - 1, Math.round(px + nx * 8)));
        var yO8 = Math.max(0, Math.min(ph - 1, Math.round(py + ny * 8)));
        interiorChk++;
        if (Math.abs(lum[yI8 * pw + xI8] - lum[yO8 * pw + xO8]) <= 18 && lum[yO8 * pw + xO8] >= 150) samePts++;
      }
      edgeScores.push(hits / Math.max(1, tot));
      if (interiorChk >= 10 && samePts / interiorChk >= 0.60) samePaperCuts++;
    }
    var edgeMean = edgeScores.reduce(function (a, b) { return a + b; }, 0) / 4;
    var edgeMin = Math.min.apply(null, edgeScores);

    // 2. Printed ink/text outside crop (bright black-on-white + relative strokes + multi-section white-PDF text)
    var qExp = q.map(function (p) { return { x: cx + (p.x - cx) * 1.035, y: cy + (p.y - cy) * 1.035 }; });
    var outBrightCount = 0, outRelCount = 0, outDense1pxCount = 0, pureWhiteOutCells = 0, totalOutCells = 0;
    var outBrightSide = [0, 0, 0, 0], outRelSide = [0, 0, 0, 0], outSideTot = [0, 0, 0, 0];
    var cell = 8;
    for (var y0 = 2; y0 <= ph - cell - 2; y0 += cell) {
      for (var x0 = 2; x0 <= pw - cell - 2; x0 += cell) {
        var mx = x0 + cell / 2, my = y0 + cell / 2;
        if (ptIn(mx, my, qExp)) continue;
        totalOutCells++;
        var lMin = 255, lMax = 0, hfHits = 0, hf1px = 0;
        for (var yy = y0; yy < y0 + cell; yy++) {
          for (var xx = x0; xx < x0 + cell; xx++) {
            var v = lum[yy * pw + xx];
            if (v < lMin) lMin = v;
            if (v > lMax) lMax = v;
            if (xx > x0 && Math.abs(v - lum[yy * pw + xx - 1]) >= 22) hf1px++;
            if ((yy & 1) === 0 && (xx & 1) === 0 && xx > x0 + 1 && Math.abs(v - lum[yy * pw + xx - 2]) >= 24) hfHits++;
          }
        }
        if (lMax >= 251) pureWhiteOutCells++;
        var isBright = (lMax >= 190 && lMin <= 140 && (lMax - lMin) >= 70);
        var isRel = (lMax >= 115 && (lMax - lMin) >= 34 && hfHits >= 2);
        var isDense1px = (lMax >= 248 && (lMax - lMin) >= 24 && hf1px >= 2) || (lMax >= 250 && lMin <= 220 && (lMax - lMin) >= 30);
        if (isBright) outBrightCount++;
        if (isRel) outRelCount++;
        if (isDense1px) outDense1pxCount++;
        var dxC = mx - cx, dyC = my - cy;
        var side = Math.abs(dyC) / Math.max(1, ph) > Math.abs(dxC) / Math.max(1, pw) ? (dyC < 0 ? 0 : 2) : (dxC > 0 ? 1 : 3);
        outSideTot[side]++;
        if (isBright) outBrightSide[side]++;
        if (isRel) outRelSide[side]++;
      }
    }
    var maxSideBrightFrac = Math.max.apply(null, outBrightSide.map(function (c, s) { return outSideTot[s] > 4 ? c / outSideTot[s] : 0; }));
    var maxSideRelFrac = Math.max.apply(null, outRelSide.map(function (c, s) { return outSideTot[s] > 4 ? c / outSideTot[s] : 0; }));
    var xsQ = q.map(function (p) { return p.x; }), ysQ = q.map(function (p) { return p.y; });
    var widthSpan = (Math.max.apply(null, xsQ) - Math.min.apply(null, xsQ)) / Math.max(1, pw);
    var pureWhiteOutFrac = totalOutCells > 0 ? pureWhiteOutCells / totalOutCells : 0;

    // 3. Rectangularity & opposite-side symmetry
    var wTop = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y);
    var wBot = Math.hypot(q[2].x - q[3].x, q[2].y - q[3].y);
    var hL = Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y);
    var hR = Math.hypot(q[2].x - q[1].x, q[2].y - q[1].y);
    var symScore = (Math.min(wTop, wBot) / Math.max(1, wTop, wBot)) * (Math.min(hL, hR) / Math.max(1, hL, hR));

    return {
      areaFrac: +areaFrac.toFixed(3),
      widthSpan: +widthSpan.toFixed(3),
      pureWhiteOutFrac: +pureWhiteOutFrac.toFixed(3),
      edgeMean: +edgeMean.toFixed(2),
      edgeMin: +edgeMin.toFixed(2),
      symScore: +symScore.toFixed(2),
      samePaperCuts: samePaperCuts,
      outBrightCount: outBrightCount,
      outRelCount: outRelCount,
      outDense1pxCount: outDense1pxCount,
      maxSideBrightFrac: +maxSideBrightFrac.toFixed(3),
      maxSideRelFrac: +maxSideRelFrac.toFixed(3)
    };
  }

  function quadOverlapFrac(innerQ, outerQ, W, H) {
    if (!innerQ || !outerQ) return 0;
    function ptIn(x, y, poly) {
      var ins = false;
      for (var i = 0, j = 3; i < 4; j = i++) {
        if (((poly[i].y > y) !== (poly[j].y > y)) && (x < (poly[j].x - poly[i].x) * (y - poly[i].y) / (poly[j].y - poly[i].y + 1e-6) + poly[i].x)) ins = !ins;
      }
      return ins;
    }
    var sx = W / 36, sy = H / 36, inA = 0, both = 0;
    for (var gy = 0.5; gy < 36; gy++) {
      for (var gx = 0.5; gx < 36; gx++) {
        var x = gx * sx, y = gy * sy;
        if (ptIn(x, y, innerQ)) {
          inA++;
          if (ptIn(x, y, outerQ)) both++;
        }
      }
    }
    return inA > 0 ? both / inA : 0;
  }

  // Bug C Safety Gate: reject suspicious internal-table crops, cut-off forms/headers, or non-doc micro regions
  function isSuspiciousInternalOrFalseCrop(ev, isVerifiedForeground, unanimousFusedDeskDoc) {
    if (!ev || isVerifiedForeground) return false;
    // 1. Micro non-document or tiny internal patch (like R30 portrait collar 0.148 or N30 0.222)
    if (ev.areaFrac < 0.23) return true;
    // 6. Full-width multi-section pure-white PDF where a lower ID card was cropped leaving letter text above (e.g. R05)
    if (ev.areaFrac < 0.55 && ev.widthSpan >= 0.85 && ev.pureWhiteOutFrac >= 0.80 && ev.outDense1pxCount >= 3) return true;
    // If two orthogonal engines (CV conf>=0.95 & DocAligner peak>=0.85) unanimously fused on a framed doc over a patterned surface:
    if (unanimousFusedDeskDoc) return false;
    // 2. Crisp high-contrast document ink left outside one or more sides (R04, R08, R14, R16, R18, N13, N18, N38, N44, N52)
    if (ev.outBrightCount >= 18 && ev.maxSideBrightFrac >= 0.14) {
      // Exempt crisp isolated card sitting on a contrasting textured desk/mat (high edgeMean on all 4 sides, zero same-paper cuts)
      var isolatedCardOnDesk = ev.edgeMean >= 0.80 && ev.edgeMin >= 0.65 && ev.samePaperCuts === 0 && ev.areaFrac >= 0.35;
      if (!isolatedCardOnDesk) return true;
    }
    // 3. Same-paper continuation cut with relative text strokes outside (catches green/tinted certs & shadowed halves: R07, R37, N23, N55)
    if (ev.samePaperCuts >= 1 && ev.outRelCount >= 40 && ev.maxSideRelFrac >= 0.20) return true;
    // 4. Small/partial crop with weak outer boundary & heavy relative outer text (R14, R18, N38, N44, N52)
    if (ev.areaFrac < 0.68 && ev.edgeMean < 0.56 && ev.outRelCount >= 35 && ev.maxSideRelFrac >= 0.20) return true;
    // 5. Cut across top/bottom header/footer band with strong relative outer strokes (R07 green header cut 0.667, R04, N55)
    if (ev.areaFrac < 0.72 && ev.outRelCount >= 100 && ev.maxSideRelFrac >= 0.35) return true;
    return false;
  }

  function detectInnerForegroundQuad(canvas, cvQuad) {
    var W = canvas.width, H = canvas.height;
    var scale = Math.min(1, 280 / Math.max(W, H));
    var pw = Math.round(W * scale), ph = Math.round(H * scale);
    var pc = document.createElement('canvas'); pc.width = pw; pc.height = ph;
    var ctx = pc.getContext('2d'); ctx.drawImage(canvas, 0, 0, pw, ph);
    var rgba = ctx.getImageData(0, 0, pw, ph).data;
    var qSmall = cvQuad.map(function (p) { return { x: p.x * scale, y: p.y * scale }; });
    var cx = qSmall.reduce(function (s, p) { return s + p.x; }, 0) / 4;
    var cy = qSmall.reduce(function (s, p) { return s + p.y; }, 0) / 4;
    function inPoly(x, y, poly, sf) {
      var sp = poly.map(function (p) { return { x: cx + (p.x - cx) * sf, y: cy + (p.y - cy) * sf }; });
      var inside = false;
      for (var i = 0, j = 3; i < 4; j = i++) {
        if (((sp[i].y > y) !== (sp[j].y > y)) && (x < (sp[j].x - sp[i].x) * (y - sp[i].y) / (sp[j].y - sp[i].y + 1e-6) + sp[i].x)) inside = !inside;
      }
      return inside;
    }

    var total = pw * ph;
    var gxArr = new Float32Array(total), gyArr = new Float32Array(total), gmArr = new Float32Array(total);
    for (var y = 2; y < ph - 2; y++) {
      for (var x = 2; x < pw - 2; x++) {
        if (!inPoly(x, y, qSmall, 0.90)) continue;
        var bestM = 0, bx = 0, by = 0;
        for (var ch = 0; ch < 3; ch++) {
          var idx = y * pw + x;
          var p00 = rgba[(idx - pw - 1) * 4 + ch], p02 = rgba[(idx - pw + 1) * 4 + ch];
          var p10 = rgba[(idx - 1) * 4 + ch],      p12 = rgba[(idx + 1) * 4 + ch];
          var p20 = rgba[(idx + pw - 1) * 4 + ch], p22 = rgba[(idx + pw + 1) * 4 + ch];
          var gx = -p00 + p02 - 2 * p10 + 2 * p12 - p20 + p22;
          var gy = -p00 - 2 * rgba[(idx - pw) * 4 + ch] - p02 + p20 + 2 * rgba[(idx + pw) * 4 + ch] + p22;
          var m = Math.hypot(gx, gy);
          if (m > bestM) { bestM = m; bx = gx; by = gy; }
        }
        gxArr[y * pw + x] = bx; gyArr[y * pw + x] = by; gmArr[y * pw + x] = bestM;
      }
    }

    var diag = Math.ceil(Math.hypot(pw, ph));
    var rhoBins = diag * 2 + 1;
    var acc = new Float32Array(180 * rhoBins);
    var d2r = Math.PI / 180;
    var cosT = new Float32Array(180), sinT = new Float32Array(180);
    for (var t = 0; t < 180; t++) { cosT[t] = Math.cos(t * d2r); sinT[t] = Math.sin(t * d2r); }

    for (var hy = 3; hy < ph - 3; hy++) {
      for (var hx = 3; hx < pw - 3; hx++) {
        var gm = gmArr[hy * pw + hx];
        if (gm < 28) continue;
        var thC = ((Math.round(Math.atan2(gyArr[hy * pw + hx], gxArr[hy * pw + hx]) / d2r) % 180) + 180) % 180;
        var wt = Math.min(gm, 110);
        for (var dt = -6; dt <= 6; dt += 2) {
          var tb = (thC + dt + 180) % 180;
          var rho = Math.round(hx * cosT[tb] + hy * sinT[tb]) + diag;
          if (rho >= 0 && rho < rhoBins) acc[tb * rhoBins + rho] += wt * (1 - Math.abs(dt) * 0.07);
        }
      }
    }
    var rawPeaks = [];
    for (var tt = 0; tt < 180; tt++) {
      for (var r = 2; r < rhoBins - 2; r++) {
        var v = acc[tt * rhoBins + r];
        if (v >= 360 && v >= acc[tt * rhoBins + r - 1] && v >= acc[tt * rhoBins + r + 1]) {
          rawPeaks.push({ theta: tt, rho: r - diag, score: v });
        }
      }
    }
    rawPeaks.sort(function (a, b) { return b.score - a.score; });
    var peaks = [];
    for (var k = 0; k < rawPeaks.length && peaks.length < 20; k++) {
      var p = rawPeaks[k];
      if (!peaks.some(function (q) {
        var da = Math.abs(p.theta - q.theta); if (da > 90) da = 180 - da;
        return da < 10 && Math.abs(Math.abs(p.rho) - Math.abs(q.rho)) < Math.min(pw, ph) * 0.035;
      })) peaks.push(p);
    }
    if (peaks.length < 4) return null;

    function inter(p1, p2) {
      var a1 = cosT[p1.theta], b1 = sinT[p1.theta], c1 = -p1.rho;
      var a2 = cosT[p2.theta], b2 = sinT[p2.theta], c2 = -p2.rho;
      var d = a1 * b2 - a2 * b1;
      if (Math.abs(d) < 1e-4) return null;
      return { x: (b1 * c2 - b2 * c1) / d, y: (a2 * c1 - a1 * c2) / d };
    }
    function orderCW(pts) {
      var mx = pts.reduce(function (s, q) { return s + q.x; }, 0) / 4;
      var my = pts.reduce(function (s, q) { return s + q.y; }, 0) / 4;
      var s = pts.slice().sort(function (a, b) { return Math.atan2(a.y - my, a.x - mx) - Math.atan2(b.y - my, b.x - mx); });
      var minS = Infinity, idx = 0;
      for (var ii = 0; ii < 4; ii++) if (s[ii].x + s[ii].y < minS) { minS = s[ii].x + s[ii].y; idx = ii; }
      return [s[idx], s[(idx + 1) % 4], s[(idx + 2) % 4], s[(idx + 3) % 4]];
    }

    var bestQ = null, bestS = -1;
    var outerArea = polyArea(qSmall);
    for (var i1 = 0; i1 < peaks.length; i1++) {
      for (var i2 = i1 + 1; i2 < peaks.length; i2++) {
        var da1 = Math.abs(peaks[i1].theta - peaks[i2].theta); if (da1 > 90) da1 = 180 - da1;
        if (da1 > 12 || Math.abs(peaks[i1].rho - peaks[i2].rho) < Math.min(pw, ph) * 0.22) continue;
        for (var j1 = 0; j1 < peaks.length; j1++) {
          if (j1 === i1 || j1 === i2) continue;
          var od = Math.abs(peaks[i1].theta - peaks[j1].theta); if (od > 90) od = 180 - od;
          if (od < 72 || od > 108) continue;
          for (var j2 = j1 + 1; j2 < peaks.length; j2++) {
            if (j2 === i1 || j2 === i2) continue;
            var da2 = Math.abs(peaks[j1].theta - peaks[j2].theta); if (da2 > 90) da2 = 180 - da2;
            if (da2 > 12 || Math.abs(peaks[j1].rho - peaks[j2].rho) < Math.min(pw, ph) * 0.22) continue;
            var c0 = inter(peaks[i1], peaks[j1]), c1 = inter(peaks[i1], peaks[j2]), c2 = inter(peaks[i2], peaks[j2]), c3 = inter(peaks[i2], peaks[j1]);
            if (!c0 || !c1 || !c2 || !c3) continue;
            var quad = orderCW([c0, c1, c2, c3]);
            if (!validateQuadGeom(quad, pw, ph)) continue;
            var qa = polyArea(quad);
            if (qa < outerArea * 0.25 || qa > outerArea * 0.90) continue;
            var qmx = quad.reduce(function (s, q) { return s + q.x; }, 0) / 4;
            var qmy = quad.reduce(function (s, q) { return s + q.y; }, 0) / 4;
            if (Math.hypot(qmx - cx, qmy - cy) > Math.min(pw, ph) * 0.18) continue;
            var basePeakScore = (peaks[i1].score + peaks[i2].score + peaks[j1].score + peaks[j2].score) / 4;
            var sc = (qa / outerArea) * 0.55 + Math.min(1, basePeakScore / 3000) * 0.45;
            if (sc > bestS) { bestS = sc; bestQ = quad; }
          }
        }
      }
    }
    if (!bestQ) return null;
    return bestQ.map(function (p) { return { x: Math.round(p.x / scale), y: Math.round(p.y / scale) }; });
  }

  function quadAxisDeg(pts) {
    var a1 = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x) * 180 / Math.PI;
    var a2 = Math.atan2(pts[2].y - pts[3].y, pts[2].x - pts[3].x) * 180 / Math.PI;
    return (((a1 + a2) / 2) % 90 + 90) % 90;
  }

  function angleDiff90(a, b) {
    var d = Math.abs(a - b) % 90;
    return d > 45 ? 90 - d : d;
  }

  function iouQuick(pA, pB, W, H) {
    var inter = 0, uni = 0;
    function ptIn(x, y, poly) {
      var inside = false;
      for (var i = 0, j = 3; i < 4; j = i++) {
        if (((poly[i].y > y) !== (poly[j].y > y)) && (x < (poly[j].x - poly[i].x) * (y - poly[i].y) / (poly[j].y - poly[i].y + 1e-6) + poly[i].x)) inside = !inside;
      }
      return inside;
    }
    var sx = W / 40, sy = H / 40;
    for (var gy = 0.5; gy < 40; gy++) {
      for (var gx = 0.5; gx < 40; gx++) {
        var x = gx * sx, y = gy * sy;
        var a = ptIn(x, y, pA), b = ptIn(x, y, pB);
        if (a && b) inter++;
        if (a || b) uni++;
      }
    }
    return uni > 0 ? inter / uni : 0;
  }

  function refineTiltedOverlapForeground(canvas, quad, peaks) {
    var W = canvas.width, H = canvas.height;
    var rgba = canvas.getContext('2d').getImageData(0, 0, W, H).data;
    function getPx(x, y) {
      var ix = Math.max(0, Math.min(W - 1, Math.round(x)));
      var iy = Math.max(0, Math.min(H - 1, Math.round(y)));
      var p = (iy * W + ix) * 4;
      return { r: rgba[p], g: rgba[p + 1], b: rgba[p + 2], lum: (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8 };
    }
    function intersectLines(l1, l2) {
      var d = l1.a * l2.b - l2.a * l1.b;
      if (Math.abs(d) < 1e-5) return null;
      return { x: (l1.b * l2.c - l2.b * l1.c) / d, y: (l2.a * l1.c - l1.a * l2.c) / d };
    }
    function lineFromPtsAndShift(A, B, nx, ny, shift) {
      var pAx = A.x + nx * shift, pAy = A.y + ny * shift;
      var pBx = B.x + nx * shift, pBy = B.y + ny * shift;
      var a = pAy - pBy, b = pBx - pAx;
      return { a: a, b: b, c: -(a * pAx + b * pAy) };
    }

    var cx = quad.reduce(function (s, p) { return s + p.x; }, 0) / 4;
    var cy = quad.reduce(function (s, p) { return s + p.y; }, 0) / 4;

    var lines = [];
    for (var e = 0; e < 4; e++) {
      var A = quad[e], B = quad[(e + 1) % 4];
      var dx = B.x - A.x, dy = B.y - A.y, L = Math.hypot(dx, dy) || 1;
      var nx = dy / L, ny = -dx / L;
      var mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2;
      if ((mx - cx) * nx + (my - cy) * ny < 0) { nx = -nx; ny = -ny; }

      var dists = [];
      for (var k = 0; k < 13; k++) {
        var t = 0.16 + (k / 12) * 0.68;
        var bx = A.x + dx * t, by = A.y + dy * t;
        var minStrokeL = 255;
        for (var s = -4; s <= 4; s++) {
          var pxs = getPx(bx + nx * s, by + ny * s);
          if (pxs.lum < minStrokeL) minStrokeL = pxs.lum;
        }
        var rimBase = getPx(bx + nx * 6, by + ny * 6);
        if (minStrokeL > 228 || rimBase.lum < 244) continue;
        var foundD = -1;
        for (var d = 9; d <= 42; d++) {
          var px = getPx(bx + nx * d, by + ny * d);
          var colorDiff = Math.abs(px.r - rimBase.r) + Math.abs(px.g - rimBase.g) + Math.abs(px.b - rimBase.b);
          var lumDrop = rimBase.lum - px.lum;
          if (lumDrop >= 8 || colorDiff >= 16) { foundD = d; break; }
        }
        if (foundD >= 12 && foundD <= 38) dists.push(foundD);
      }

      var bestShift = 0;
      if (dists.length >= 7) {
        dists.sort(function (a, b) { return a - b; });
        var q25 = dists[Math.floor(dists.length * 0.25)];
        var q75 = dists[Math.floor(dists.length * 0.75)];
        var med = dists[Math.floor(dists.length * 0.5)];
        if (q75 - q25 <= 8) bestShift = med;
      }
      lines.push({ line: lineFromPtsAndShift(A, B, nx, ny, bestShift) });
    }

    var out = [];
    for (var ei = 0; ei < 4; ei++) {
      var inter = intersectLines(lines[(ei + 3) % 4].line, lines[ei].line);
      out.push(inter ? { x: Math.max(0, Math.min(W, inter.x)), y: Math.max(0, Math.min(H, inter.y)) } : quad[ei]);
    }

    var wTop = Math.hypot(out[1].x - out[0].x, out[1].y - out[0].y);
    var wBot = Math.hypot(out[2].x - out[3].x, out[2].y - out[3].y);
    var topAng = Math.atan2(out[1].y - out[0].y, out[1].x - out[0].x);
    var botAng = Math.atan2(out[2].y - out[3].y, out[2].x - out[3].x);
    var angSkewDeg = Math.abs(topAng - botAng) * 180 / Math.PI;
    var lowBotPeak = peaks && (peaks[2] < 0.65 || peaks[3] < 0.65);

    if (wTop > 80 && (wBot / wTop > 1.06 || angSkewDeg > 3.0 || lowBotPeak)) {
      var ux = Math.cos(topAng), uy = Math.sin(topAng);
      var vx = -uy, vy = ux;
      var hEst = Math.max(Math.hypot(out[3].x - out[0].x, out[3].y - out[0].y), Math.hypot(out[2].x - out[1].x, out[2].y - out[1].y));
      var vHits = [];
      for (var rk = 0; rk < 15; rk++) {
        var sU = (0.14 + (rk / 14) * 0.72) * wTop;
        var bestV = -1;
        for (var sV = Math.round(hEst * 0.74); sV <= Math.round(Math.min(H - out[0].y - 18, hEst * 1.04)); sV++) {
          var inSum = 0, outSum = 0, minStep = 255, maxAfter = 0;
          for (var sd = 3; sd <= 8; sd++) inSum += getPx(out[0].x + ux * sU + vx * (sV - sd), out[0].y + uy * sU + vy * (sV - sd)).lum;
          for (var sd2 = 0; sd2 <= 3; sd2++) {
            var l2 = getPx(out[0].x + ux * sU + vx * (sV + sd2), out[0].y + uy * sU + vy * (sV + sd2)).lum;
            if (l2 < minStep) minStep = l2;
          }
          for (var sd3 = 4; sd3 <= 16; sd3++) {
            var l3 = getPx(out[0].x + ux * sU + vx * (sV + sd3), out[0].y + uy * sU + vy * (sV + sd3)).lum;
            outSum += l3;
            if (l3 > maxAfter) maxAfter = l3;
          }
          var inMean = inSum / 6, outMean = outSum / 13;
          if (inMean >= 247 && (inMean - minStep) >= 8 && outMean <= 245 && maxAfter <= 247) {
            bestV = sV; break;
          }
        }
        if (bestV > 0) vHits.push(bestV);
      }
      if (vHits.length >= 6) {
        vHits.sort(function (a, b) { return a - b; });
        var medV = vHits[Math.floor(vHits.length * 0.5)];
        var blCand = { x: Math.round(out[0].x + vx * medV), y: Math.round(out[0].y + vy * medV) };
        var brCand = { x: Math.round(out[1].x + vx * medV), y: Math.round(out[1].y + vy * medV) };
        if (validateQuadGeom([out[0], out[1], brCand, blCand], W, H)) {
          out = [out[0], out[1], brCand, blCand];
        }
      }
    }
    return out.map(function (p) { return { x: Math.round(p.x), y: Math.round(p.y) }; });
  }

  async function detectWithHybrid(canvas, cvRes, opts) {
    opts = opts || {};
    var W = canvas.width, H = canvas.height;
    var tStart = performance.now();
    var timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
    var deadlineTs = opts.deadline || (Date.now() + timeoutMs);

    var cvValid = Boolean(cvRes && cvRes.status !== 'low_confidence' && cvRes.corners && validateQuadGeom(cvRes.corners, W, H));
    var cvEv = cvValid ? evaluateBoundaryEvidence(canvas, cvRes.corners) : null;
    var overlapDiag = cvValid ? findNestedForegroundDocument(canvas, cvRes.corners) : { hasOverlapConflict: false };

    var innerFgCorners = null;
    if (overlapDiag.hasOverlapConflict && !overlapDiag.isBlankCarrier) {
      innerFgCorners = detectInnerForegroundQuad(canvas, cvRes.corners);
    }
    var innerAreaRatio = (innerFgCorners && cvValid) ? (polyArea(innerFgCorners) / Math.max(1, polyArea(cvRes.corners))) : 1;
    var innerTiltDiff = (innerFgCorners && cvValid) ? angleDiff90(quadAxisDeg(cvRes.corners), quadAxisDeg(innerFgCorners)) : 0;
    var isBlankCarrierOverlap = Boolean(overlapDiag.isBlankCarrier);
    // Bug B Fix: Require independent exposed bright-paper wing evidence + stronger tilt before treating as tilted overlapping papers!
    var hasBottomSheetEvidence = Boolean(innerFgCorners && innerTiltDiff >= 3.2 && innerAreaRatio >= 0.44 && innerAreaRatio <= 0.88 &&
      verifyExposedBottomSheet(canvas, cvRes.corners, innerFgCorners));
    var isTiltedOverlapSheets = hasBottomSheetEvidence;
    var realOverlapSignal = isBlankCarrierOverlap || isTiltedOverlapSheets;

    // Fast-path guard: check whether a high-confidence CV crop (<0.85 area) actually cut content or grabbed a micro box before skipping AI!
    var cvFastSuspicious = Boolean(cvValid && cvEv && cvEv.areaFrac < 0.85 && isSuspiciousInternalOrFalseCrop(cvEv, isBlankCarrierOverlap));
    var needsAI = !cvValid || realOverlapSignal || cvFastSuspicious || (cvRes && cvRes.confidence < 0.92) || (cvRes && cvRes.partial) || Boolean(opts.forceAI);
    var aiCorners = null, aiMinPeak = 0, aiRoiCorners = null, aiRoiPeaks = null, aiRoiMinPeak = 0, aiInferMs = 0, aiFailed = false, aiTimedOut = false;

    if (needsAI && !opts.simulateOfflineFailure) {
      try {
        var s = await loadDocAlignerSession(opts.modelUrl, timeoutMs, opts.ortUrl, deadlineTs);
        var tAi = performance.now();

        var prepFull = preprocessBGR(canvas, null, 256);
        var outFull = null, hmFull = null;
        try {
          outFull = await s.run({ [s.inputNames[0]]: prepFull.tensor });
          hmFull = outFull[s.outputNames[0]];
          var decFull = decodeHeatmaps(hmFull.data, hmFull.dims[1], hmFull.dims[2], hmFull.dims[3], 0, 0, W, H, 0.3);
          if (decFull.corners && validateQuadGeom(decFull.corners, W, H)) {
            aiCorners = decFull.corners;
            aiMinPeak = Math.min.apply(null, decFull.peaks);
          }
        } finally {
          if (prepFull && prepFull.tensor && prepFull.tensor.dispose) prepFull.tensor.dispose();
          if (hmFull && hmFull.dispose) hmFull.dispose();
        }

        var cvAiIou = (aiCorners && cvValid) ? iouQuick(cvRes.corners, aiCorners, W, H) : 1;
        if (cvValid && (realOverlapSignal || cvAiIou < 0.86 || (!aiCorners && overlapDiag.roiInset015))) {
          var roiBox = realOverlapSignal ? overlapDiag.roiInset015 : (overlapDiag.qSmallBBox || overlapDiag.roiInset015);
          var prepRoi = preprocessBGR(canvas, roiBox, 256);
          var outRoi = null, hmRoi = null;
          try {
            outRoi = await s.run({ [s.inputNames[0]]: prepRoi.tensor });
            hmRoi = outRoi[s.outputNames[0]];
            var decRoi = decodeHeatmaps(hmRoi.data, hmRoi.dims[1], hmRoi.dims[2], hmRoi.dims[3],
              roiBox.x, roiBox.y, roiBox.w, roiBox.h, 0.3);
            if (decRoi.corners && validateQuadGeom(decRoi.corners, W, H)) {
              aiRoiCorners = decRoi.corners;
              aiRoiPeaks = decRoi.peaks;
              aiRoiMinPeak = Math.min.apply(null, decRoi.peaks);
            }
          } finally {
            if (prepRoi && prepRoi.tensor && prepRoi.tensor.dispose) prepRoi.tensor.dispose();
            if (hmRoi && hmRoi.dispose) hmRoi.dispose();
          }
        }
        aiInferMs = Math.round(performance.now() - tAi);
      } catch (e) {
        aiFailed = true;
        var emsg = String(e && (e.message || e));
        if (emsg.indexOf('TIMEOUT') !== -1 || emsg.indexOf('Abort') !== -1) aiTimedOut = true;
      }
    }

    var chosenCorners = null;
    var strategy = 'phase3_cv_fast';
    var confScore = cvValid ? cvRes.confidence : 0;
    var confTier = 'low';
    var statusOut = (cvRes && cvRes.status) || 'detected';
    var verifiedOverlapWinner = false;

    if (!cvValid && !aiCorners) {
      chosenCorners = [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }];
      strategy = aiFailed ? (aiTimedOut ? 'fallback_timeout_low' : 'fallback_offline_low') : 'fallback_manual_low';
      confScore = 0; confTier = 'low'; statusOut = 'low_confidence';
    } else if (cvRes && cvRes.partial && cvValid && !aiCorners) {
      chosenCorners = cvRes.corners;
      strategy = 'phase3_partial_safe';
      confScore = 0.68; confTier = 'medium'; statusOut = 'partial';
    } else if (realOverlapSignal) {
      var minThreshold = isTiltedOverlapSheets ? 0.50 : 0.68;
      if (aiRoiCorners && aiRoiMinPeak >= minThreshold) {
        var refined = isTiltedOverlapSheets ? refineTiltedOverlapForeground(canvas, aiRoiCorners, aiRoiPeaks) : aiRoiCorners;
        chosenCorners = addSafePadding(refined, W, H, isBlankCarrierOverlap ? 0.003 : 0.006);
        strategy = isBlankCarrierOverlap ? 'hybrid_ai_roi_carrier_fg' : 'hybrid_ai_roi_foreground';
        confScore = Math.min(0.95, 0.68 + aiRoiMinPeak * 0.25);
        confTier = isBlankCarrierOverlap ? (confScore >= 0.80 ? 'high' : 'medium') : 'medium';
        statusOut = 'detected';
        verifiedOverlapWinner = true;
      } else if (aiCorners && aiMinPeak >= 0.72 && polyArea(aiCorners) < polyArea(cvRes.corners) * 0.90) {
        var refinedFull = isTiltedOverlapSheets ? refineTiltedOverlapForeground(canvas, aiCorners, null) : aiCorners;
        chosenCorners = addSafePadding(refinedFull, W, H, 0.006);
        strategy = 'hybrid_ai_foreground';
        confScore = 0.76; confTier = 'medium'; statusOut = 'detected';
        verifiedOverlapWinner = true;
      } else {
        // Bug B Fix: never allow unverified CV inner-box alone to override a strong outer document!
        chosenCorners = cvRes.corners;
        strategy = aiTimedOut ? 'cv_timeout_fallback' : (aiFailed ? 'cv_offline_fallback' : 'hybrid_cv_preserved');
        confScore = cvRes.confidence;
        confTier = confScore >= 0.80 ? 'high' : 'medium';
        statusOut = cvRes.status || 'detected';
      }
    } else if (aiCorners && cvValid) {
      var iouCvAi = iouQuick(cvRes.corners, aiCorners, W, H);
      var aiArea = polyArea(aiCorners), cvArea = polyArea(cvRes.corners);
      var aiEv = evaluateBoundaryEvidence(canvas, aiCorners);
      if (iouCvAi >= 0.90 && aiMinPeak >= 0.82 && aiArea >= cvArea * 0.94) {
        chosenCorners = addSafePadding(aiCorners, W, H, 0.007);
        strategy = 'hybrid_cv_ai_fused';
        confScore = Math.min(1, 0.90 + aiMinPeak * 0.10);
        confTier = 'high'; statusOut = 'detected';
      } else if (aiArea > cvArea * 1.06 && aiEv && (
        // Bug A Fix: AI found a valid LARGER outer document while CV clipped content or was partial/weak-edged!
        ((cvEv && (cvEv.outBrightCount >= 8 || cvEv.outRelCount >= 40)) && (aiEv.outBrightCount <= cvEv.outBrightCount * 0.45 || aiEv.outRelCount <= cvEv.outRelCount * 0.45) && aiMinPeak >= 0.52) ||
        ((cvRes.partial || (cvEv && cvEv.edgeMean < 0.52)) && aiMinPeak >= 0.74 && aiEv.outBrightCount <= 8)
      )) {
        chosenCorners = addSafePadding(aiCorners, W, H, 0.007);
        strategy = 'hybrid_ai_outer_rescue';
        confScore = Math.min(0.95, 0.70 + aiMinPeak * 0.25);
        confTier = confScore >= 0.80 ? 'high' : 'medium';
        statusOut = 'detected';
      } else if (iouCvAi < 0.86 && aiRoiCorners && aiRoiMinPeak >= 0.80 && polyArea(aiRoiCorners) < cvArea * 0.88) {
        // Check distinct card on contrasting desk vs internal certificate box (e.g. N61 vs 10/26)
        var roiEv = evaluateBoundaryEvidence(canvas, aiRoiCorners);
        var distinctRoiCard = roiEv && roiEv.edgeMean >= 0.78 && roiEv.edgeMin >= 0.60 && roiEv.samePaperCuts === 0 && aiRoiMinPeak >= 0.82;
        if (distinctRoiCard) {
          chosenCorners = addSafePadding(aiRoiCorners, W, H, 0.008);
          strategy = 'hybrid_ai_conflict_resolved';
          confScore = 0.82; confTier = 'high'; statusOut = 'detected';
          verifiedOverlapWinner = true;
        } else {
          chosenCorners = cvRes.corners;
          strategy = 'hybrid_cv_preserved';
          confScore = cvRes.confidence;
          confTier = confScore >= 0.80 ? 'high' : 'medium';
          statusOut = 'detected';
        }
      } else {
        // Legitimate double-border certificates (e.g. 10, 26, R06, N02, N40): AI sat strictly inside CV's clean outer border
        var aiContainedInCv = aiArea < cvArea * 0.94 && quadOverlapFrac(aiCorners, cvRes.corners, W, H) >= 0.88;
        if (!aiContainedInCv && aiMinPeak >= 0.85 && aiEv && cvEv && aiEv.edgeMean > cvEv.edgeMean + 0.15 && aiEv.outBrightCount <= cvEv.outBrightCount) {
          chosenCorners = addSafePadding(aiCorners, W, H, 0.007);
          strategy = 'hybrid_ai_preferred';
          confScore = Math.min(0.95, 0.72 + aiMinPeak * 0.22);
          confTier = confScore >= 0.80 ? 'high' : 'medium';
          statusOut = 'detected';
        } else {
          chosenCorners = cvRes.corners;
          strategy = 'hybrid_cv_preserved';
          confScore = cvRes.confidence;
          confTier = confScore >= 0.80 ? 'high' : 'medium';
          statusOut = 'detected';
        }
      }
    } else if (cvValid) {
      chosenCorners = cvRes.corners;
      strategy = aiTimedOut ? 'cv_timeout_fallback' : (aiFailed ? 'cv_offline_fallback' : (needsAI ? 'phase3_cv_fallback' : 'phase3_cv_fast'));
      confScore = cvRes.confidence;
      confTier = confScore >= 0.80 ? 'high' : 'medium';
      statusOut = cvRes.status || 'detected';
    } else if (aiCorners && aiMinPeak >= 0.70) {
      chosenCorners = addSafePadding(aiCorners, W, H, 0.007);
      strategy = 'ai_rescue';
      confScore = aiMinPeak;
      confTier = confScore >= 0.80 ? 'high' : 'medium';
      statusOut = 'detected';
    } else {
      chosenCorners = [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }];
      strategy = 'fallback_manual_low';
      confScore = 0; confTier = 'low'; statusOut = 'low_confidence';
    }

    // Bug C Safety Validation: NEVER silently force an internal table / partial cut-off / non-doc polygon!
    if (statusOut !== 'low_confidence' && chosenCorners) {
      var finalEv = evaluateBoundaryEvidence(canvas, chosenCorners);
      var unanimousFusedDeskDoc = Boolean(strategy === 'hybrid_cv_ai_fused' && aiMinPeak >= 0.85 && cvRes && cvRes.confidence >= 0.95 &&
        finalEv && finalEv.areaFrac >= 0.35 && finalEv.widthSpan < 0.85 && finalEv.samePaperCuts === 0);
      if (isSuspiciousInternalOrFalseCrop(finalEv, verifiedOverlapWinner, unanimousFusedDeskDoc)) {
        chosenCorners = [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }];
        strategy = 'safety_rejected_to_manual';
        confScore = 0;
        confTier = 'low';
        statusOut = 'low_confidence';
      }
    }

    return {
      corners: chosenCorners,
      confidence: +confScore.toFixed(2),
      confTier: confTier,
      status: statusOut,
      partial: Boolean(cvRes && cvRes.partial && strategy === 'phase3_partial_safe'),
      strategy: strategy,
      needsAI: needsAI,
      aiRan: needsAI && !aiFailed && !opts.simulateOfflineFailure,
      aiFailed: aiFailed,
      aiTimedOut: aiTimedOut,
      aiMinPeak: +aiMinPeak.toFixed(3),
      totalMs: Math.round(performance.now() - tStart),
      aiInferMs: aiInferMs,
      timeMs: Math.round(performance.now() - tStart)
    };
  }

  global.KADAM_AI_CROP = {
    DEFAULT_TIMEOUT_MS: DEFAULT_TIMEOUT_MS,
    DEFAULT_MODEL_URL: DEFAULT_MODEL_URL,
    loadDocAlignerSession: loadDocAlignerSession,
    resetSessionForTest: resetSessionForTest,
    detectWithHybrid: detectWithHybrid
  };
})(typeof window !== 'undefined' ? window : globalThis);

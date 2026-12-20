var OCV_CROP = (function() {

var ocvReady = false;
var ocvLoading = false;
var ocvQueue = [];

// ---------- OpenCV.js loader ----------
function loadOpenCV(callback) {
  if (ocvReady) { callback(); return; }
  ocvQueue.push(callback);
  if (ocvLoading) return;
  ocvLoading = true;
  var s = document.createElement('script');
  s.async = true;
  s.src = 'https://docs.opencv.org/4.9.0/opencv.js';
  s.onload = function() {
    var check = function() {
      if (typeof cv !== 'undefined' && cv.Mat && cv.imread) {
        ocvReady = true;
        ocvQueue.forEach(function(f) { f(); });
        ocvQueue = [];
      } else {
        setTimeout(check, 200);
      }
    };
    setTimeout(check, 1000);
  };
  s.onerror = function() {
    ocvLoading = false;
    ocvQueue.forEach(function(f) { f(new Error('OpenCV failed to load')); });
    ocvQueue = [];
  };
  document.head.appendChild(s);
}

// ---------- Fallback detection (pure JS when OpenCV fails) ----------
function detectEdgesPure(data, w, h) {
  var gray = new Float32Array(w * h);
  for (var i = 0; i < w * h; i++) {
    gray[i] = data[i*4] * 0.299 + data[i*4+1] * 0.587 + data[i*4+2] * 0.114;
  }
  var blurred = new Float32Array(w * h);
  for (var y = 1; y < h-1; y++) {
    for (var x = 1; x < w-1; x++) {
      blurred[y*w+x] = (gray[(y-1)*w+x-1] + gray[(y-1)*w+x] + gray[(y-1)*w+x+1] +
                        gray[y*w+x-1] + gray[y*w+x] + gray[y*w+x+1] +
                        gray[(y+1)*w+x-1] + gray[(y+1)*w+x] + gray[(y+1)*w+x+1]) / 9;
    }
  }
  var edges = new Float32Array(w * h);
  var maxEdge = 0;
  for (var y = 1; y < h-1; y++) {
    for (var x = 1; x < w-1; x++) {
      var gx = -blurred[(y-1)*w+x-1] + blurred[(y-1)*w+x+1] - 2*blurred[y*w+x-1] + 2*blurred[y*w+x+1] - blurred[(y+1)*w+x-1] + blurred[(y+1)*w+x+1];
      var gy = -blurred[(y-1)*w+x-1] - 2*blurred[(y-1)*w+x] - blurred[(y-1)*w+x+1] + blurred[(y+1)*w+x-1] + 2*blurred[(y+1)*w+x] + blurred[(y+1)*w+x+1];
      edges[y*w+x] = Math.sqrt(gx*gx + gy*gy);
      if (edges[y*w+x] > maxEdge) maxEdge = edges[y*w+x];
    }
  }
  return { edges: edges, maxEdge: maxEdge };
}

function findQuadCornersPure(data, w, h) {
  var e = detectEdgesPure(data, w, h);
  var edges = e.edges, maxEdge = e.maxEdge;
  var threshold = maxEdge * 0.15;
  var margin = Math.round(Math.min(w, h) * 0.05);
  var searchEndX = w - margin, searchEndY = h - margin;

  // Find edge points along 4 boundaries using line scanning
  var topPts = [], bottomPts = [], leftPts = [], rightPts = [];

  for (var x = margin; x < searchEndX; x += 2) {
    for (var y = margin; y < searchEndY; y++) {
      if (edges[y*w+x] > threshold) { topPts.push({x:x,y:y}); break; }
    }
    for (var y = searchEndY-1; y >= margin; y--) {
      if (edges[y*w+x] > threshold) { bottomPts.push({x:x,y:y}); break; }
    }
  }
  for (var y = margin; y < searchEndY; y += 2) {
    for (var x = margin; x < searchEndX; x++) {
      if (edges[y*w+x] > threshold) { leftPts.push({x:x,y:y}); break; }
    }
    for (var x = searchEndX-1; x >= margin; x--) {
      if (edges[y*w+x] > threshold) { rightPts.push({x:x,y:y}); break; }
    }
  }

  if (topPts.length < 10 || bottomPts.length < 10 || leftPts.length < 10 || rightPts.length < 10) {
    return null;
  }

  // Fit lines to edge points using RANSAC-like averaging
  function fitLine(pts, axis) {
    var weights = new Array(pts.length);
    for (var iter = 0; iter < 3; iter++) {
      var sumW = 0, sumX = 0, sumY = 0, sumXX = 0, sumXY = 0;
      for (var i = 0; i < pts.length; i++) {
        var wgt = weights[i] !== undefined ? weights[i] : 1;
        sumW += wgt; sumX += pts[i].x * wgt; sumY += pts[i].y * wgt;
        sumXX += pts[i].x * pts[i].x * wgt; sumXY += pts[i].x * pts[i].y * wgt;
      }
      var slope = (sumW * sumXY - sumX * sumY) / (sumW * sumXX - sumX * sumX);
      var intercept = (sumY - slope * sumX) / sumW;
      // Recalculate weights
      var medianDist = 0;
      var dists = [];
      for (var i = 0; i < pts.length; i++) {
        var pred = axis === 'x' ? slope * pts[i].x + intercept : slope * pts[i].x + intercept;
        var dist = Math.abs(axis === 'x' ? (pts[i].y - pred) : (pts[i].y - pred));
        dists.push(dist);
      }
      dists.sort(function(a,b) { return a-b; });
      medianDist = dists[Math.floor(dists.length/2)] || 1;
      for (var i = 0; i < pts.length; i++) {
        var pred = axis === 'x' ? slope * pts[i].x + intercept : slope * pts[i].x + intercept;
        var dist = Math.abs(axis === 'x' ? (pts[i].y - pred) : (pts[i].y - pred));
        weights[i] = dist < medianDist * 3 ? 1 : 0;
      }
    }
    return { slope: slope, intercept: intercept };
  }

  // For horizontal lines (top/bottom): y = slope * x + intercept
  // For vertical lines (left/right): x = slope * y + intercept
  var topLine = fitLine(topPts, 'x');
  var bottomLine = fitLine(bottomPts, 'x');
  // For vertical lines, swap x and y
  var leftLineData = leftPts.map(function(p) { return {x: p.y, y: p.x}; });
  var rightLineData = rightPts.map(function(p) { return {x: p.y, y: p.x}; });
  var leftLine = fitLine(leftLineData, 'x');
  var rightLine = fitLine(rightLineData, 'x');

  // Intersection of horizontal (y = m1*x + b1) and vertical (x = m2*y + b2) lines
  function intersectHV(hLine, vLine) {
    var m1 = hLine.slope, b1 = hLine.intercept;
    var m2 = vLine.slope, b2 = vLine.intercept;
    var denom = 1 - m1 * m2;
    if (Math.abs(denom) < 0.001) denom = denom < 0 ? -0.001 : 0.001;
    var ix = (b1 * m2 + b2) / denom;
    var iy = m1 * ix + b1;
    return { x: ix, y: iy };
  }

  var tl = intersectHV(topLine, leftLine);
  var tr = intersectHV(topLine, rightLine);
  var bl = intersectHV(bottomLine, leftLine);
  var br = intersectHV(bottomLine, rightLine);

  // Validate corners are within image bounds
  function clampCorner(c) {
    return { x: Math.max(0, Math.min(w-1, c.x)), y: Math.max(0, Math.min(h-1, c.y)) };
  }

  var rawCorners = [clampCorner(tl), clampCorner(tr), clampCorner(br), clampCorner(bl)];

  // Order corners properly and check convexity
  rawCorners = orderCorners(rawCorners);
  if (!isConvex(rawCorners)) return null;

  // Check if detected area is reasonable
  var area = Math.abs((rawCorners[1].x - rawCorners[0].x) * (rawCorners[2].y - rawCorners[0].y) -
                      (rawCorners[2].x - rawCorners[0].x) * (rawCorners[1].y - rawCorners[0].y));
  var totalArea = w * h;
  if (area < totalArea * 0.03) return null;

  return rawCorners;
}

// ---------- OpenCV-based Multi-Stage Document Detection Pipeline ----------
// Inspired by Adobe Scan / CamScanner / Microsoft Lens / Google Drive Scanner algorithms

function detectCornersOpenCV(canvas) {
  var origW = canvas.width, origH = canvas.height;
  if (origW < 10 || origH < 10) return null;

  // Downscale image to target working size (max dim 600px) for fast, robust multi-pass analysis
  var scale = Math.min(1.0, 600 / Math.max(origW, origH));
  var procW = Math.round(origW * scale);
  var procH = Math.round(origH * scale);

  var procCanvas = document.createElement('canvas');
  procCanvas.width = procW;
  procCanvas.height = procH;
  var pCtx = procCanvas.getContext('2d');
  pCtx.drawImage(canvas, 0, 0, procW, procH);

  var matsToDelete = [];
  function m(v) { if (v) matsToDelete.push(v); return v; }

  try {
    var src = m(cv.imread(procCanvas));
    var gray = m(new cv.Mat());
    var blurred = m(new cv.Mat());

    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);

    // Bilateral filter preserves sharp document edges while smoothing paper texture and noise
    try {
      cv.bilateralFilter(gray, blurred, 5, 40, 40);
    } catch(e) {
      cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0);
    }

    var candidates = [];

    // --- STAGE 0: Paper Sheet Color-Saliency Mask (White/Light Document Sheet) ---
    try {
      var hsv = m(new cv.Mat());
      var rgbMat = m(new cv.Mat());
      cv.cvtColor(src, rgbMat, cv.COLOR_RGBA2RGB);
      cv.cvtColor(rgbMat, hsv, cv.COLOR_RGB2HSV);

      var hsvPlanes = m(new cv.MatVector());
      cv.split(hsv, hsvPlanes);
      var satMat = hsvPlanes.get(1);
      var valMat = hsvPlanes.get(2);

      var valThresh = m(new cv.Mat());
      var satThresh = m(new cv.Mat());
      var paperMask = m(new cv.Mat());

      cv.threshold(valMat, valThresh, 115, 255, cv.THRESH_BINARY);
      cv.threshold(satMat, satThresh, 75, 255, cv.THRESH_BINARY_INV);
      cv.bitwise_and(valThresh, satThresh, paperMask);

      var kernel9 = m(cv.Mat.ones(9, 9, cv.CV_8U));
      cv.morphologyEx(paperMask, paperMask, cv.MORPH_CLOSE, kernel9);
      extractContourCandidates(paperMask, candidates, procW, procH);
    } catch(e) {}

    // --- STAGE 1: Multi-Scale Adaptive Canny Edge Detection & Morphological Page Merging ---
    var meanVal = cv.mean(blurred)[0] || 128;
    var cannyConfigs = [
      { low: Math.max(10, meanVal * 0.35), high: Math.min(230, meanVal * 1.1) },
      { low: 25, high: 95 },
      { low: 45, high: 150 }
    ];

    var kernel3 = m(cv.Mat.ones(3, 3, cv.CV_8U));
    var kernel7 = m(cv.Mat.ones(7, 7, cv.CV_8U));
    var kernel11 = m(cv.Mat.ones(11, 11, cv.CV_8U));

    for (var cIdx = 0; cIdx < cannyConfigs.length; cIdx++) {
      var cfg = cannyConfigs[cIdx];
      var edges = m(new cv.Mat());
      var morphed = m(new cv.Mat());

      cv.Canny(blurred, edges, cfg.low, cfg.high);

      // Morphological Closing with larger kernels merges inner table cells/text into full outer page mask
      cv.morphologyEx(edges, morphed, cv.MORPH_CLOSE, kernel7);
      cv.dilate(morphed, morphed, kernel3);

      extractContourCandidates(morphed, candidates, procW, procH);

      // Heavy morphological closing pass specifically to isolate outer document boundary
      var heavyMorphed = m(new cv.Mat());
      cv.morphologyEx(edges, heavyMorphed, cv.MORPH_CLOSE, kernel11);
      extractContourCandidates(heavyMorphed, candidates, procW, procH);
    }

    // --- STAGE 2: Multi-Threshold Binarization (Otsu & Adaptive Gaussian) ---
    var threshOtsu = m(new cv.Mat());
    cv.threshold(blurred, threshOtsu, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    extractContourCandidates(threshOtsu, candidates, procW, procH);

    var threshInv = m(new cv.Mat());
    cv.bitwise_not(threshOtsu, threshInv);
    extractContourCandidates(threshInv, candidates, procW, procH);

    var threshAdap = m(new cv.Mat());
    cv.adaptiveThreshold(blurred, threshAdap, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, 21, 4);
    extractContourCandidates(threshAdap, candidates, procW, procH);

    // --- STAGE 3: Hough Line Intersection Assembly (Handles shadowed/clipped edges) ---
    try {
      var houghEdges = m(new cv.Mat());
      cv.Canny(blurred, houghEdges, 35, 110);
      var houghQuads = extractHoughLineQuads(houghEdges, procW, procH);
      for (var hq = 0; hq < houghQuads.length; hq++) {
        candidates.push(houghQuads[hq]);
      }
    } catch(e) {}

    if (candidates.length === 0) return null;

    // Deduplicate candidates
    candidates = deduplicateCandidates(candidates, procW, procH);

    // --- STAGE 4: Edge Gradient Saliency Map & Multi-Factor Confidence Scoring Engine ---
    var gradX = m(new cv.Mat());
    var gradY = m(new cv.Mat());
    var gradMag = m(new cv.Mat());
    cv.Sobel(gray, gradX, cv.CV_32F, 1, 0, 3);
    cv.Sobel(gray, gradY, cv.CV_32F, 0, 1, 3);
    cv.magnitude(gradX, gradY, gradMag);

    var bestQuad = null;
    var bestScore = -1;

    for (var i = 0; i < candidates.length; i++) {
      var quad = candidates[i];
      var score = scoreCandidateQuad(quad, procW, procH, gradMag, gray, candidates);
      if (score > bestScore) {
        bestScore = score;
        bestQuad = quad;
      }
    }

    // High-confidence match (score >= 0.35)
    if (bestQuad && bestScore >= 0.35) {
      // Upscale corners back to original image space
      return bestQuad.map(function(pt) {
        return {
          x: Math.round(Math.max(0, Math.min(origW, pt.x / scale))),
          y: Math.round(Math.max(0, Math.min(origH, pt.y / scale)))
        };
      });
    }

    return null;

  } finally {
    for (var i = 0; i < matsToDelete.length; i++) {
      try { matsToDelete[i].delete(); } catch(e) {}
    }
  }
}

// Extract quad candidates from contour matrices
function extractContourCandidates(mat, candidateList, imgW, imgH) {
  var contours = new cv.MatVector();
  var hierarchy = new cv.Mat();
  try {
    cv.findContours(mat, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    var totalArea = imgW * imgH;

    for (var i = 0; i < contours.size(); i++) {
      var cnt = contours.get(i);
      var area = cv.contourArea(cnt);
      if (area < totalArea * 0.04) continue;

      var peri = cv.arcLength(cnt, true);
      var epsilons = [0.01 * peri, 0.02 * peri, 0.035 * peri, 0.05 * peri];

      for (var epIdx = 0; epIdx < epsilons.length; epIdx++) {
        var approx = new cv.Mat();
        cv.approxPolyDP(cnt, approx, Math.max(epsilons[epIdx], 5), true);

        var pts = [];
        if (approx.rows === 4) {
          for (var j = 0; j < 4; j++) {
            pts.push({ x: approx.data32S[j * 2], y: approx.data32S[j * 2 + 1] });
          }
        } else if (approx.rows > 4 && approx.rows <= 16) {
          // Extract 4-extremal bounding quad for rounded/complex corners
          var rawPts = [];
          for (var k = 0; k < approx.rows; k++) {
            rawPts.push({ x: approx.data32S[k * 2], y: approx.data32S[k * 2 + 1] });
          }
          pts = extract4ExtremalCorners(rawPts);
        }
        approx.delete();

        if (pts.length === 4) {
          pts = orderCorners(pts);
          if (isConvex(pts)) {
            candidateList.push(pts);
          }
        }
      }
    }
  } catch(e) {
  } finally {
    try { contours.delete(); } catch(e) {}
    try { hierarchy.delete(); } catch(e) {}
  }
}

// Extract 4 extremal corners from a multi-vertex polygon
function extract4ExtremalCorners(pts) {
  if (pts.length < 4) return [];
  var tl = pts[0], tr = pts[0], br = pts[0], bl = pts[0];
  var minTL = Infinity, maxTR = -Infinity, maxBR = -Infinity, minBL = Infinity;

  for (var i = 0; i < pts.length; i++) {
    var p = pts[i];
    var sumSum = p.x + p.y;
    var sumDiff = p.x - p.y;

    if (sumSum < minTL) { minTL = sumSum; tl = p; }
    if (sumDiff > maxTR) { maxTR = sumDiff; tr = p; }
    if (sumSum > maxBR) { maxBR = sumSum; br = p; }
    if (sumDiff < minBL) { minBL = sumDiff; bl = p; }
  }

  return [tl, tr, br, bl];
}

// Hough Line intersection assembly for partially visible/obscured edges
function extractHoughLineQuads(edgesMat, imgW, imgH) {
  var quads = [];
  var linesMat = new cv.Mat();
  try {
    cv.HoughLinesP(edgesMat, linesMat, 1, Math.PI / 180, 35, Math.min(imgW, imgH) * 0.15, 15);
    if (linesMat.rows < 4) return quads;

    var horizLines = [];
    var vertLines = [];

    for (var i = 0; i < linesMat.rows; i++) {
      var x1 = linesMat.data32S[i * 4];
      var y1 = linesMat.data32S[i * 4 + 1];
      var x2 = linesMat.data32S[i * 4 + 2];
      var y2 = linesMat.data32S[i * 4 + 3];

      var angle = Math.abs(Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI);
      if (angle < 35 || angle > 145) {
        horizLines.push({ x1: x1, y1: y1, x2: x2, y2: y2, avgY: (y1 + y2) / 2 });
      } else if (angle > 55 && angle < 125) {
        vertLines.push({ x1: x1, y1: y1, x2: x2, y2: y2, avgX: (x1 + x2) / 2 });
      }
    }

    if (horizLines.length < 2 || vertLines.length < 2) return quads;

    horizLines.sort(function(a, b) { return a.avgY - b.avgY; });
    vertLines.sort(function(a, b) { return a.avgX - b.avgX; });

    var topL = horizLines[0];
    var botL = horizLines[horizLines.length - 1];
    var leftL = vertLines[0];
    var rightL = vertLines[vertLines.length - 1];

    function lineIntersect(l1, l2) {
      var A1 = l1.y2 - l1.y1, B1 = l1.x1 - l1.x2, C1 = A1 * l1.x1 + B1 * l1.y1;
      var A2 = l2.y2 - l2.y1, B2 = l2.x1 - l2.x2, C2 = A2 * l2.x1 + B2 * l2.y1;
      var det = A1 * B2 - A2 * B1;
      if (Math.abs(det) < 1e-5) return null;
      return { x: (B2 * C1 - B1 * C2) / det, y: (A1 * C2 - A2 * C1) / det };
    }

    var pTL = lineIntersect(topL, leftL);
    var pTR = lineIntersect(topL, rightL);
    var pBR = lineIntersect(botL, rightL);
    var pBL = lineIntersect(botL, leftL);

    if (pTL && pTR && pBR && pBL) {
      var quad = orderCorners([pTL, pTR, pBR, pBL]);
      var margin = 20;
      var valid = quad.every(function(pt) {
        return pt.x >= -margin && pt.x <= imgW + margin && pt.y >= -margin && pt.y <= imgH + margin;
      });
      if (valid && isConvex(quad)) quads.push(quad);
    }
  } catch(e) {
  } finally {
    try { linesMat.delete(); } catch(e) {}
  }
  return quads;
}

// Deduplicate nearly identical candidate quads
function deduplicateCandidates(candidates, imgW, imgH) {
  var unique = [];
  var threshold = Math.min(imgW, imgH) * 0.05;

  for (var i = 0; i < candidates.length; i++) {
    var c = candidates[i];
    var isDup = false;
    for (var u = 0; u < unique.length; u++) {
      var prev = unique[u];
      var distSum = distance(c[0], prev[0]) + distance(c[1], prev[1]) +
                    distance(c[2], prev[2]) + distance(c[3], prev[3]);
      if (distSum / 4 < threshold) {
        isDup = true;
        break;
      }
    }
    if (!isDup) unique.push(c);
  }
  return unique;
}

// Multi-Factor Confidence Scoring Engine (prioritizes OUTER paper boundaries)
function scoreCandidateQuad(quad, imgW, imgH, gradMag, grayMat, allCandidates) {
  // Reject camera frame boundaries (if 2 or more points hit the canvas margin within 8px)
  var frameTouchCount = 0;
  for (var ptIdx = 0; ptIdx < 4; ptIdx++) {
    var p = quad[ptIdx];
    if (p.x <= 8 || p.x >= imgW - 8 || p.y <= 8 || p.y >= imgH - 8) {
      frameTouchCount++;
    }
  }
  if (frameTouchCount >= 2) return 0.05;

  // 1. Area Ratio Score (ideal: 25% to 90% of total camera frame area)
  var area = calculateQuadArea(quad);
  var totalArea = imgW * imgH;
  var areaRatio = area / totalArea;

  if (areaRatio < 0.05 || areaRatio > 0.98) return 0;

  var sArea = 1.0;
  if (areaRatio < 0.25) sArea = areaRatio / 0.25;
  else if (areaRatio > 0.90) sArea = (0.98 - areaRatio) / 0.08;

  // 2. Angle Regularity Score (ideal interior angle = 90 deg)
  var angles = [
    calculateAngle(quad[3], quad[0], quad[1]),
    calculateAngle(quad[0], quad[1], quad[2]),
    calculateAngle(quad[1], quad[2], quad[3]),
    calculateAngle(quad[2], quad[3], quad[0])
  ];

  var angleDevSum = 0;
  for (var a = 0; a < 4; a++) {
    var dev = Math.abs(angles[a] - 90);
    if (dev > 50) return 0;
    angleDevSum += dev;
  }
  var sAngle = Math.max(0, 1.0 - (angleDevSum / 4) / 45.0);

  // 3. Parallelism & Edge Symmetry Score
  var topW = distance(quad[0], quad[1]);
  var botW = distance(quad[3], quad[2]);
  var leftH = distance(quad[0], quad[3]);
  var rightH = distance(quad[1], quad[2]);

  var wRatio = Math.min(topW, botW) / Math.max(topW, botW, 1e-5);
  var hRatio = Math.min(leftH, rightH) / Math.max(leftH, rightH, 1e-5);
  var sParallel = (wRatio + hRatio) / 2.0;

  // 4. Aspect Ratio Score (standard documents range from 1.1 to 2.2)
  var meanW = (topW + botW) / 2.0;
  var meanH = (leftH + rightH) / 2.0;
  var aspect = Math.max(meanW / Math.max(meanH, 1e-5), meanH / Math.max(meanW, 1e-5));
  var sAspect = 1.0;
  if (aspect < 1.1) sAspect = aspect / 1.1;
  else if (aspect > 2.5) sAspect = Math.max(0, (4.0 - aspect) / 1.5);

  // 5. Paper-to-Background Luminance Step (Differentiates outer white paper border from inner black table lines)
  var sContrastStep = sampleBorderContrastStep(quad, imgW, imgH, grayMat);

  // 6. Boundary Edge Gradient Score
  var sGradient = sampleEdgeGradient(quad, imgW, imgH, gradMag);

  // 7. Outer Enclosing Quad Preference (boost outer quads that enclose smaller inner candidate quads)
  var sEnclosing = 0;
  if (allCandidates && allCandidates.length > 1) {
    var enclosesCount = 0;
    for (var cIdx = 0; cIdx < allCandidates.length; cIdx++) {
      var other = allCandidates[cIdx];
      var otherArea = calculateQuadArea(other);
      if (otherArea < area * 0.85) {
        // Check if other quad centroid is inside this quad
        var oCx = (other[0].x + other[1].x + other[2].x + other[3].x) / 4;
        var oCy = (other[0].y + other[1].y + other[2].y + other[3].y) / 4;
        if (isPointInsideQuad({ x: oCx, y: oCy }, quad)) {
          enclosesCount++;
        }
      }
    }
    if (enclosesCount > 0) sEnclosing = Math.min(1.0, enclosesCount * 0.25);
  }

  // Composite Weighted Score (Heavy weight on sContrastStep and sEnclosing to lock onto OUTER paper boundary)
  var compositeScore = (0.30 * sContrastStep) + (0.20 * sEnclosing) + (0.20 * sGradient) + (0.15 * sAngle) + (0.10 * sArea) + (0.05 * sParallel);
  return compositeScore;
}

function sampleBorderContrastStep(quad, imgW, imgH, grayMat) {
  if (!grayMat || !grayMat.data) return 0.5;
  var data = grayMat.data;
  var insideSum = 0, outsideSum = 0, count = 0;

  var cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4;
  var cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4;

  for (var side = 0; side < 4; side++) {
    var p1 = quad[side];
    var p2 = quad[(side + 1) % 4];
    var steps = 12;
    for (var k = 1; k < steps; k++) {
      var t = k / steps;
      var mx = p1.x + t * (p2.x - p1.x);
      var my = p1.y + t * (p2.y - p1.y);

      var dx = cx - mx;
      var dy = cy - my;
      var dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < 1e-3) continue;
      var nx = (dx / dist) * 7; // 7px inset/outset test
      var ny = (dy / dist) * 7;

      var inX = Math.round(mx + nx);
      var inY = Math.round(my + ny);
      var outX = Math.round(mx - nx);
      var outY = Math.round(my - ny);

      if (inX >= 0 && inX < imgW && inY >= 0 && inY < imgH &&
          outX >= 0 && outX < imgW && outY >= 0 && outY < imgH) {
        var valIn = data[inY * imgW + inX];
        var valOut = data[outY * imgW + outX];
        insideSum += valIn;
        outsideSum += valOut;
        count++;
      }
    }
  }

  if (count === 0) return 0.5;
  var avgIn = insideSum / count;
  var avgOut = outsideSum / count;
  var diff = Math.abs(avgIn - avgOut);
  return Math.min(1.0, diff / 70.0);
}

function isPointInsideQuad(pt, quad) {
  var inside = false;
  for (var i = 0, j = 3; i < 4; j = i++) {
    var xi = quad[i].x, yi = quad[i].y;
    var xj = quad[j].x, yj = quad[j].y;
    var intersect = ((yi > pt.y) !== (yj > pt.y)) && (pt.x < (xj - xi) * (pt.y - yi) / (yj - yi + 1e-5) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function calculateQuadArea(pts) {
  var a = 0;
  for (var i = 0; i < 4; i++) {
    var j = (i + 1) % 4;
    a += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
  }
  return Math.abs(a) / 2.0;
}

function calculateAngle(p1, vertex, p2) {
  var v1x = p1.x - vertex.x, v1y = p1.y - vertex.y;
  var v2x = p2.x - vertex.x, v2y = p2.y - vertex.y;
  var dot = v1x * v2x + v1y * v2y;
  var mag1 = Math.sqrt(v1x * v1x + v1y * v1y);
  var mag2 = Math.sqrt(v2x * v2x + v2y * v2y);
  if (mag1 < 1e-5 || mag2 < 1e-5) return 90;
  var cos = Math.max(-1.0, Math.min(1.0, dot / (mag1 * mag2)));
  return Math.acos(cos) * 180.0 / Math.PI;
}

function sampleEdgeGradient(quad, imgW, imgH, gradMag) {
  if (!gradMag || !gradMag.data32F) return 0.5;
  var totalSum = 0;
  var count = 0;

  for (var side = 0; side < 4; side++) {
    var p1 = quad[side];
    var p2 = quad[(side + 1) % 4];
    var steps = 15;
    for (var k = 0; k <= steps; k++) {
      var t = k / steps;
      var x = Math.round(p1.x + t * (p2.x - p1.x));
      var y = Math.round(p1.y + t * (p2.y - p1.y));
      if (x >= 0 && x < imgW && y >= 0 && y < imgH) {
        var val = gradMag.data32F[y * imgW + x];
        totalSum += val;
        count++;
      }
    }
  }

  if (count === 0) return 0.5;
  var avgGrad = totalSum / count;
  return Math.min(1.0, avgGrad / 120.0);
}

// Order 4 points as TL, TR, BR, BL using centroid angle
function orderCorners(pts) {
  if (pts.length !== 4) return pts;
  var cx = 0, cy = 0;
  for (var i = 0; i < 4; i++) { cx += pts[i].x; cy += pts[i].y; }
  cx /= 4; cy /= 4;

  pts.sort(function(a, b) {
    return Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx);
  });

  var minSum = Infinity, tlIdx = 0;
  for (var i = 0; i < 4; i++) {
    var s = pts[i].x + pts[i].y;
    if (s < minSum) { minSum = s; tlIdx = i; }
  }

  var ordered = [];
  for (var i = 0; i < 4; i++) {
    ordered.push(pts[(tlIdx + i) % 4]);
  }

  // Ensure clockwise order: TL, TR, BR, BL
  var sa = 0;
  for (var i = 0; i < 4; i++) {
    var j = (i + 1) % 4;
    sa += (ordered[i].x * ordered[j].y - ordered[j].x * ordered[i].y);
  }
  if (sa < 0) {
    var temp = ordered[1];
    ordered[1] = ordered[3];
    ordered[3] = temp;
  }
  return ordered;
}

// Check if a polygon is convex
function isConvex(pts) {
  if (pts.length < 3) return false;
  var sign = 0;
  for (var i = 0; i < pts.length; i++) {
    var j = (i + 1) % pts.length;
    var k = (i + 2) % pts.length;
    var cross = (pts[j].x - pts[i].x) * (pts[k].y - pts[j].y) -
                (pts[j].y - pts[i].y) * (pts[k].x - pts[j].x);
    if (cross !== 0) {
      if (sign === 0) sign = cross > 0 ? 1 : -1;
      else if ((cross > 0 ? 1 : -1) !== sign) return false;
    }
  }
  return true;
}

// ---------- Fast Pure-JS Card & Document Auto-Snap Detector (~15ms, zero external dependency) ----------
function findDocumentQuadFast(srcCanvas) {
  var origW = srcCanvas.width, origH = srcCanvas.height;
  if (origW < 20 || origH < 20) return null;

  var targetMax = 260;
  var scale = Math.min(1, targetMax / Math.max(origW, origH));
  var pw = Math.max(20, Math.round(origW * scale));
  var ph = Math.max(20, Math.round(origH * scale));

  var pc = document.createElement('canvas');
  pc.width = pw;
  pc.height = ph;
  var pCtx = pc.getContext('2d');
  pCtx.drawImage(srcCanvas, 0, 0, pw, ph);
  var imgData = pCtx.getImageData(0, 0, pw, ph).data;
  var total = pw * ph;

  var lumMap = new Uint8Array(total);
  var whiteMap = new Uint8Array(total);
  for (var i = 0; i < total; i++) {
    var r = imgData[i * 4], g = imgData[i * 4 + 1], b = imgData[i * 4 + 2];
    var lum = (r * 77 + g * 150 + b * 29) >> 8;
    var maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    var minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    var sat = maxC - minC;
    var ws = lum - Math.round(sat * 0.35);
    lumMap[i] = lum;
    whiteMap[i] = ws < 0 ? 0 : (ws > 255 ? 255 : ws);
  }

  function otsuThreshold(map) {
    var hist = new Int32Array(256);
    for (var idx = 0; idx < total; idx++) hist[map[idx]]++;
    var sum = 0;
    for (var k = 0; k < 256; k++) sum += k * hist[k];
    var sumB = 0, wB = 0, maxVar = -1, bestT = 128;
    for (var t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      var wF = total - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      var mB = sumB / wB;
      var mF = (sum - sumB) / wF;
      var v = wB * wF * (mB - mF) * (mB - mF);
      if (v > maxVar) { maxVar = v; bestT = t; }
    }
    return bestT;
  }

  function morphClose3(mask) {
    var dil = new Uint8Array(total);
    var ero = new Uint8Array(total);
    for (var y = 0; y < ph; y++) {
      var y0 = y > 0 ? y - 1 : 0, y1 = y < ph - 1 ? y + 1 : ph - 1;
      for (var x = 0; x < pw; x++) {
        var x0 = x > 0 ? x - 1 : 0, x1 = x < pw - 1 ? x + 1 : pw - 1;
        var found = 0;
        for (var yy = y0; yy <= y1 && !found; yy++) {
          for (var xx = x0; xx <= x1; xx++) {
            if (mask[yy * pw + xx]) { found = 1; break; }
          }
        }
        dil[y * pw + x] = found;
      }
    }
    for (var y2 = 0; y2 < ph; y2++) {
      var yy0 = y2 > 0 ? y2 - 1 : 0, yy1 = y2 < ph - 1 ? y2 + 1 : ph - 1;
      for (var x2 = 0; x2 < pw; x2++) {
        var xx0 = x2 > 0 ? x2 - 1 : 0, xx1 = x2 < pw - 1 ? x2 + 1 : pw - 1;
        var all1 = 1;
        for (var ry = yy0; ry <= yy1 && all1; ry++) {
          for (var rx = xx0; rx <= xx1; rx++) {
            if (!dil[ry * pw + rx]) { all1 = 0; break; }
          }
        }
        ero[y2 * pw + x2] = all1;
      }
    }
    return ero;
  }

  function fitLineRobust(pts, mode) {
    if (!pts || pts.length < 6) return null;
    var wts = new Float32Array(pts.length);
    for (var i = 0; i < pts.length; i++) wts[i] = 1;
    var m = 0, b = 0;
    for (var iter = 0; iter < 3; iter++) {
      var sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (var j = 0; j < pts.length; j++) {
        var w = wts[j];
        if (w <= 0) continue;
        var xv = mode === 'u' ? pts[j].u : pts[j].v;
        var yv = mode === 'u' ? pts[j].v : pts[j].u;
        sw += w; sx += xv * w; sy += yv * w; sxx += xv * xv * w; sxy += xv * yv * w;
      }
      if (sw < 4) return null;
      var denom = sw * sxx - sx * sx;
      m = Math.abs(denom) < 1e-4 ? 0 : (sw * sxy - sx * sy) / denom;
      b = (sy - m * sx) / sw;
      if (Math.abs(m) > 0.65) m = m > 0 ? 0.65 : -0.65;
      var dists = [];
      for (var j2 = 0; j2 < pts.length; j2++) {
        var xv2 = mode === 'u' ? pts[j2].u : pts[j2].v;
        var yv2 = mode === 'u' ? pts[j2].v : pts[j2].u;
        dists.push(Math.abs(yv2 - (m * xv2 + b)));
      }
      var sorted = dists.slice().sort(function(a, c) { return a - c; });
      var med = sorted[Math.floor(sorted.length / 2)] || 0.8;
      var cut = Math.max(1.2, med * 1.8);
      for (var j3 = 0; j3 < pts.length; j3++) {
        wts[j3] = dists[j3] <= cut ? 1 : 0;
      }
    }
    return { m: m, b: b };
  }

  function intersectUV(hL, vL) {
    // hL: v = m1*u + b1 ; vL: u = m2*v + b2
    var denom = 1 - hL.m * vL.m;
    if (Math.abs(denom) < 1e-3) denom = denom < 0 ? -1e-3 : 1e-3;
    var u = (vL.m * hL.b + vL.b) / denom;
    var v = hL.m * u + hL.b;
    return { u: u, v: v };
  }

  var visited = new Uint8Array(total);
  var queue = new Int32Array(total);
  var bestScore = -1;
  var bestQuad = null;

  var mapsToTry = [whiteMap, lumMap];
  for (var mIdx = 0; mIdx < mapsToTry.length; mIdx++) {
    var map = mapsToTry[mIdx];
    var otsu = otsuThreshold(map);
    var rawThresholds = [
      Math.max(70, Math.min(205, otsu)),
      Math.max(70, Math.min(205, Math.round(otsu * 0.86))),
      Math.max(80, Math.min(215, otsu + 22)),
      148,
      172
    ];
    var threshList = [];
    for (var ti = 0; ti < rawThresholds.length; ti++) {
      if (threshList.indexOf(rawThresholds[ti]) === -1) threshList.push(rawThresholds[ti]);
    }

    for (var tIdx = 0; tIdx < threshList.length; tIdx++) {
      var thr = threshList[tIdx];
      var rawMask = new Uint8Array(total);
      for (var i = 0; i < total; i++) rawMask[i] = map[i] >= thr ? 1 : 0;
      var mask = morphClose3(rawMask);
      visited.fill(0);

      for (var y = 2; y < ph - 2; y++) {
        for (var x = 2; x < pw - 2; x++) {
          var startIdx = y * pw + x;
          if (!mask[startIdx] || visited[startIdx]) continue;

          var qHead = 0, qTail = 0;
          queue[qTail++] = startIdx;
          visited[startIdx] = 1;
          var compPixels = [];
          var sumX = 0, sumY = 0;
          var minBx = pw, maxBx = 0, minBy = ph, maxBy = 0;

          while (qHead < qTail) {
            var cur = queue[qHead++];
            var cx = cur % pw;
            var cy = (cur - cx) / pw;
            compPixels.push(cur);
            sumX += cx; sumY += cy;
            if (cx < minBx) minBx = cx; if (cx > maxBx) maxBx = cx;
            if (cy < minBy) minBy = cy; if (cy > maxBy) maxBy = cy;

            if (cx > 0 && mask[cur - 1] && !visited[cur - 1]) { visited[cur - 1] = 1; queue[qTail++] = cur - 1; }
            if (cx < pw - 1 && mask[cur + 1] && !visited[cur + 1]) { visited[cur + 1] = 1; queue[qTail++] = cur + 1; }
            if (cy > 0 && mask[cur - pw] && !visited[cur - pw]) { visited[cur - pw] = 1; queue[qTail++] = cur - pw; }
            if (cy < ph - 1 && mask[cur + pw] && !visited[cur + pw]) { visited[cur + pw] = 1; queue[qTail++] = cur + pw; }
          }

          var areaRatio = compPixels.length / total;
          if (areaRatio < 0.08 || areaRatio > 0.90) continue;

          // Reject bright frame edges touching >= 3 borders
          var touchEdges = (minBx <= 2 ? 1 : 0) + (maxBx >= pw - 3 ? 1 : 0) + (minBy <= 2 ? 1 : 0) + (maxBy >= ph - 3 ? 1 : 0);
          if (touchEdges >= 3) continue;

          var mx = sumX / compPixels.length;
          var my = sumY / compPixels.length;
          var cxx = 0, cyy = 0, cxy = 0;
          for (var p = 0; p < compPixels.length; p++) {
            var pIdx = compPixels[p];
            var px = pIdx % pw, py = (pIdx - px) / pw;
            var dx = px - mx, dy = py - my;
            cxx += dx * dx; cyy += dy * dy; cxy += dx * dy;
          }
          var theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
          var ux = Math.cos(theta), uy = Math.sin(theta);
          var vx = -uy, vy = ux;

          var uMin = 1e9, uMax = -1e9, vMin = 1e9, vMax = -1e9;
          for (var p2 = 0; p2 < compPixels.length; p2++) {
            var pIdx2 = compPixels[p2];
            var px2 = (pIdx2 % pw) - mx, py2 = ((pIdx2 - (pIdx2 % pw)) / pw) - my;
            var uVal = px2 * ux + py2 * uy;
            var vVal = px2 * vx + py2 * vy;
            if (uVal < uMin) uMin = uVal; if (uVal > uMax) uMax = uVal;
            if (vVal < vMin) vMin = vVal; if (vVal > vMax) vMax = vVal;
          }

          var spanU = uMax - uMin, spanV = vMax - vMin;
          if (spanU < 20 || spanV < 20) continue;
          var rectFill = compPixels.length / (spanU * spanV);
          if (rectFill < 0.54) continue;

          var aspect = Math.max(spanU / spanV, spanV / spanU);
          if (aspect > 2.45) continue;

          // Extract exact boundary points along 4 middle side zones (avoiding rounded corners & sleeve flares)
          var topPts = [], botPts = [], leftPts = [], rightPts = [];
          var uLo = uMin + spanU * 0.18, uHi = uMax - spanU * 0.18;
          var vLo = vMin + spanV * 0.18, vHi = vMax - spanV * 0.18;
          var bandU = spanU * 0.10, bandV = spanV * 0.10;

          for (var p3 = 0; p3 < compPixels.length; p3++) {
            var pIdx3 = compPixels[p3];
            var bx = pIdx3 % pw, by = (pIdx3 - bx) / pw;
            var isBorder = (bx <= 0 || bx >= pw - 1 || by <= 0 || by >= ph - 1 ||
              !mask[pIdx3 - 1] || !mask[pIdx3 + 1] || !mask[pIdx3 - pw] || !mask[pIdx3 + pw]);
            if (!isBorder) continue;
            var dx3 = bx - mx, dy3 = by - my;
            var uu = dx3 * ux + dy3 * uy;
            var vv = dx3 * vx + dy3 * vy;
            if (uu >= uLo && uu <= uHi) {
              if (vv <= vMin + bandV) topPts.push({ u: uu, v: vv });
              if (vv >= vMax - bandV) botPts.push({ u: uu, v: vv });
            }
            if (vv >= vLo && vv <= vHi) {
              if (uu <= uMin + bandU) leftPts.push({ u: uu, v: vv });
              if (uu >= uMax - bandU) rightPts.push({ u: uu, v: vv });
            }
          }

          var tlLine = fitLineRobust(topPts, 'u');
          var blLine = fitLineRobust(botPts, 'u');
          var lLine = fitLineRobust(leftPts, 'v');
          var rLine = fitLineRobust(rightPts, 'v');

          var cTL, cTR, cBR, cBL;
          if (tlLine && blLine && lLine && rLine) {
            cTL = intersectUV(tlLine, lLine);
            cTR = intersectUV(tlLine, rLine);
            cBR = intersectUV(blLine, rLine);
            cBL = intersectUV(blLine, lLine);
          } else {
            cTL = { u: uMin, v: vMin };
            cTR = { u: uMax, v: vMin };
            cBR = { u: uMax, v: vMax };
            cBL = { u: uMin, v: vMax };
          }

          var quadProc = [cTL, cTR, cBR, cBL].map(function(pt) {
            var gx = mx + pt.u * ux + pt.v * vx;
            var gy = my + pt.u * uy + pt.v * vy;
            return {
              x: Math.max(0, Math.min(pw - 1, gx)),
              y: Math.max(0, Math.min(ph - 1, gy))
            };
          });
          quadProc = orderCorners(quadProc);
          if (!isConvex(quadProc)) continue;

          // Score edge luminance contrast step inside vs outside quad boundary
          var inSum = 0, outSum = 0, sCount = 0;
          for (var sd = 0; sd < 4; sd++) {
            var aPt = quadProc[sd], bPt = quadProc[(sd + 1) % 4];
            for (var sp = 1; sp <= 8; sp++) {
              var frac = sp / 9;
              var ex = aPt.x + frac * (bPt.x - aPt.x);
              var ey = aPt.y + frac * (bPt.y - aPt.y);
              var vxN = mx - ex, vyN = my - ey;
              var vd = Math.sqrt(vxN * vxN + vyN * vyN) || 1;
              var ix = Math.round(ex + (vxN / vd) * 5), iy = Math.round(ey + (vyN / vd) * 5);
              var ox = Math.round(ex - (vxN / vd) * 5), oy = Math.round(ey - (vyN / vd) * 5);
              if (ix >= 0 && ix < pw && iy >= 0 && iy < ph && ox >= 0 && ox < pw && oy >= 0 && oy < ph) {
                inSum += lumMap[iy * pw + ix];
                outSum += lumMap[oy * pw + ox];
                sCount++;
              }
            }
          }
          if (sCount < 10) continue;
          var contrastStep = (inSum - outSum) / sCount;
          if (contrastStep < 14) continue;

          // Ideal score rewards strong white-vs-dark border contrast + rectangularity + balanced size
          var qScore = (Math.min(180, contrastStep) / 80) * 0.55 + Math.min(1, rectFill) * 0.25 + (1 - Math.abs(areaRatio - 0.42)) * 0.20;
          if (qScore > bestScore) {
            bestScore = qScore;
            bestQuad = quadProc.map(function(pt) {
              return {
                x: Math.round(Math.max(0, Math.min(origW, pt.x / scale))),
                y: Math.round(Math.max(0, Math.min(origH, pt.y / scale)))
              };
            });
          }
        }
      }
    }
  }

  if (bestQuad) return bestQuad;

  // Gradient boundary fallback (fixed for all 4 lines)
  try {
    var pureQuad = findQuadCornersPure(imgData, pw, ph);
    if (pureQuad && pureQuad.length === 4) {
      return pureQuad.map(function(pt) {
        return {
          x: Math.round(Math.max(0, Math.min(origW, pt.x / scale))),
          y: Math.round(Math.max(0, Math.min(origH, pt.y / scale)))
        };
      });
    }
  } catch (e) {}

  return null;
}

// ---------- Main detection entry point ----------
// Runs instant Pure-JS detection (~15ms) with OpenCV enhancement when loaded
function detectCorners(callback) {
  if (!sourceImage) { callback(null); return; }
  var iw = sourceImage.width, ih = sourceImage.height;
  if (iw < 10 || ih < 10) { callback(null); return; }

  // Create temp canvas at original image resolution for accurate detection
  var tempCanvas = document.createElement('canvas');
  tempCanvas.width = iw;
  tempCanvas.height = ih;
  var tempCtx = tempCanvas.getContext('2d');
  tempCtx.drawImage(sourceImage, 0, 0);

  // 1. Instant Pure-JS Card/Document Quad Snap (~15ms, never freezes waiting on CDN)
  var fastDetected = null;
  try {
    fastDetected = findDocumentQuadFast(tempCanvas);
  } catch (e) {}

  if (fastDetected && fastDetected.length === 4) {
    if (!ocvReady) loadOpenCV(function() {});
    callback(fastDetected.map(function(c) { return imageToCanvas(c.x, c.y); }));
    return;
  }

  if (ocvReady && typeof cv !== 'undefined' && cv.Mat) {
    var ocvDetected = null;
    try {
      ocvDetected = detectCornersOpenCV(tempCanvas);
    } catch (e) {}
    if (ocvDetected && ocvDetected.length === 4) {
      callback(ocvDetected.map(function(c) { return imageToCanvas(c.x, c.y); }));
      return;
    }
  }

  // Wait briefly (max 2.5s) if neither fast pass nor ready OpenCV matched yet
  var hasCalledBack = false;
  function safeCallback(c) {
    if (hasCalledBack) return;
    hasCalledBack = true;
    callback(c);
  }
  var timer = setTimeout(function() {
    safeCallback([
      imageToCanvas(0, 0),
      imageToCanvas(iw, 0),
      imageToCanvas(iw, ih),
      imageToCanvas(0, ih)
    ]);
  }, 2500);

  loadOpenCV(function(err) {
    clearTimeout(timer);
    var detected = null;
    if (!err && ocvReady && typeof cv !== 'undefined' && cv.Mat) {
      try { detected = detectCornersOpenCV(tempCanvas); } catch (e) {}
    }
    if (!detected || detected.length !== 4) {
      detected = [
        { x: 0, y: 0 },
        { x: iw, y: 0 },
        { x: iw, y: ih },
        { x: 0, y: ih }
      ];
    }
    safeCallback(detected.map(function(c) { return imageToCanvas(c.x, c.y); }));
  });
}

// ---------- Perspective transformation (pure JS) ----------
function applyPerspective(srcData, srcW, srcH, corners, dstW, dstH) {
  var dst = new Uint8ClampedArray(dstW * dstH * 4);
  var tl = corners[0], tr = corners[1], br = corners[2], bl = corners[3];

  // Destination corners
  var dstCorners = [
    {x: 0, y: 0},
    {x: dstW - 1, y: 0},
    {x: dstW - 1, y: dstH - 1},
    {x: 0, y: dstH - 1}
  ];

  // Calculate perspective transform matrix
  // Using direct mapping (simplified - for production, use proper homography)
  // For each output pixel, find corresponding input pixel using bilinear interpolation
  for (var dy = 0; dy < dstH; dy++) {
    for (var dx = 0; dx < dstW; dx++) {
      // Normalize position in output
      var u = dx / (dstW - 1);
      var v = dy / (dstH - 1);

      // Bilinear interpolation between corners
      var topX = tl.x + (tr.x - tl.x) * u;
      var topY = tl.y + (tr.y - tl.y) * u;
      var botX = bl.x + (br.x - bl.x) * u;
      var botY = bl.y + (br.y - bl.y) * u;

      var sx = topX + (botX - topX) * v;
      var sy = topY + (botY - topY) * v;

      // Bilinear sampling from source
      var ix = Math.floor(sx), iy = Math.floor(sy);
      var fx = sx - ix, fy = sy - iy;

      ix = Math.max(0, Math.min(srcW - 2, ix));
      iy = Math.max(0, Math.min(srcH - 2, iy));

      var idx00 = (iy * srcW + ix) * 4;
      var idx10 = (iy * srcW + ix + 1) * 4;
      var idx01 = ((iy + 1) * srcW + ix) * 4;
      var idx11 = ((iy + 1) * srcW + ix + 1) * 4;

      for (var c = 0; c < 4; c++) {
        var v00 = srcData[idx00 + c];
        var v10 = srcData[idx10 + c];
        var v01 = srcData[idx01 + c];
        var v11 = srcData[idx11 + c];
        dst[(dy * dstW + dx) * 4 + c] =
          v00 * (1-fx) * (1-fy) + v10 * fx * (1-fy) +
          v01 * (1-fx) * fy + v11 * fx * fy;
      }
    }
  }
  return dst;
}

function magicSmoothstep(edge0, edge1, x) {
  var t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function pickHistPercentile(hist, targetCount) {
  var acc = 0;
  for (var v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc > targetCount) return v;
  }
  return 255;
}

function sepTileFilter(src, gw, gh, r, op) {
  var tmp = new Float32Array(gw * gh);
  for (var y = 0; y < gh; y++) {
    var rowBase = y * gw;
    for (var x = 0; x < gw; x++) {
      var x0 = Math.max(0, x - r), x1 = Math.min(gw - 1, x + r);
      var val = op === 'min' ? 1e9 : (op === 'max' ? -1e9 : 0);
      var cnt = 0;
      for (var xx = x0; xx <= x1; xx++) {
        var v = src[rowBase + xx];
        if (op === 'min') { if (v < val) val = v; }
        else if (op === 'max') { if (v > val) val = v; }
        else { val += v; cnt++; }
      }
      tmp[rowBase + x] = (op === 'mean') ? (val / (cnt || 1)) : val;
    }
  }
  var out = new Float32Array(gw * gh);
  for (var x = 0; x < gw; x++) {
    for (var y = 0; y < gh; y++) {
      var y0 = Math.max(0, y - r), y1 = Math.min(gh - 1, y + r);
      var val = op === 'min' ? 1e9 : (op === 'max' ? -1e9 : 0);
      var cnt = 0;
      for (var yy = y0; yy <= y1; yy++) {
        var v = tmp[yy * gw + x];
        if (op === 'min') { if (v < val) val = v; }
        else if (op === 'max') { if (v > val) val = v; }
        else { val += v; cnt++; }
      }
      out[y * gw + x] = (op === 'mean') ? (val / (cnt || 1)) : val;
    }
  }
  return out;
}

function buildClosedChannelMap(src, gw, gh, closeR) {
  var m = sepTileFilter(src, gw, gh, closeR, 'max');
  m = sepTileFilter(m, gw, gh, closeR, 'min');
  m = sepTileFilter(m, gw, gh, 1, 'mean');
  return sepTileFilter(m, gw, gh, 1, 'mean');
}

var _magicTextLut = null;
var _magicColorLut = null;
function ensureMagicLuts() {
  if (_magicTextLut) return;
  _magicTextLut = new Float32Array(1024);
  _magicColorLut = new Float32Array(1024);
  var blackPt = 22, whitePt = 244, span = whitePt - blackPt;
  for (var i = 0; i < 1024; i++) {
    var lum = (i / 1023) * 255;
    var u = Math.min(1, Math.max(0, (lum - blackPt) / span));
    var tu = (u < 0.78)
      ? Math.pow(u / 0.78, 1.45) * 0.78
      : (0.78 + Math.pow((u - 0.78) / 0.22, 0.78) * 0.22);
    _magicTextLut[i] = tu * 255;
    _magicColorLut[i] = Math.pow(u, 0.95) * 255;
  }
}

/**
 * OKEN-matched Magic Color v2: morphological closing bright-paper surface prevents
 * passport photo burnout while preserving blue/red stamps, faint watermarks, and
 * turning shadows or tinted yellow register pages uniformly pure white.
 */
function applyMagicColorV2Data(d, w, h) {
  ensureMagicLuts();
  var cell = Math.max(14, Math.round(Math.min(w, h) / 48));
  var gw = Math.ceil(w / cell);
  var gh = Math.ceil(h / cell);
  var tileCount = gw * gh;

  var tileR = new Float32Array(tileCount);
  var tileG = new Float32Array(tileCount);
  var tileB = new Float32Array(tileCount);
  var histR = new Int32Array(256);
  var histG = new Int32Array(256);
  var histB = new Int32Array(256);

  for (var gy = 0; gy < gh; gy++) {
    var y0 = gy * cell, y1 = Math.min(h, (gy + 1) * cell);
    for (var gx = 0; gx < gw; gx++) {
      var x0 = gx * cell, x1 = Math.min(w, (gx + 1) * cell);
      histR.fill(0); histG.fill(0); histB.fill(0);
      var cnt = 0;
      for (var y = y0; y < y1; y++) {
        var rowOff = y * w;
        for (var x = x0; x < x1; x++) {
          var p = (rowOff + x) * 4;
          histR[d[p]]++;
          histG[d[p + 1]]++;
          histB[d[p + 2]]++;
          cnt++;
        }
      }
      var kIdx = Math.floor(0.78 * (cnt - 1));
      var tIdx = gy * gw + gx;
      tileR[tIdx] = pickHistPercentile(histR, kIdx);
      tileG[tIdx] = pickHistPercentile(histG, kIdx);
      tileB[tIdx] = pickHistPercentile(histB, kIdx);
    }
  }

  var closeR = Math.max(3, Math.round(Math.min(gh, gw) * 0.08));
  var bgR = buildClosedChannelMap(tileR, gw, gh, closeR);
  var bgG = buildClosedChannelMap(tileG, gw, gh, closeR);
  var bgB = buildClosedChannelMap(tileB, gw, gh, closeR);

  var targetPaper = 254;
  var stage3 = new Uint8Array(w * h * 3);

  for (var y = 0; y < h; y++) {
    var gyf = Math.min(gh - 1, Math.max(0, ((y + 0.5) / h) * gh - 0.5));
    var gy0 = Math.floor(gyf), gy1 = Math.min(gh - 1, gy0 + 1);
    var wy = gyf - gy0, wyInv = 1 - wy;
    var rowA = gy0 * gw, rowB = gy1 * gw;

    for (var x = 0; x < w; x++) {
      var gxf = Math.min(gw - 1, Math.max(0, ((x + 0.5) / w) * gw - 0.5));
      var gx0 = Math.floor(gxf), gx1 = Math.min(gw - 1, gx0 + 1);
      var wx = gxf - gx0, wxInv = 1 - wx;

      var w00 = wyInv * wxInv, w01 = wyInv * wx, w10 = wy * wxInv, w11 = wy * wx;
      var i00 = rowA + gx0, i01 = rowA + gx1, i10 = rowB + gx0, i11 = rowB + gx1;

      var bR = Math.max(28, bgR[i00]*w00 + bgR[i01]*w01 + bgR[i10]*w10 + bgR[i11]*w11);
      var bG = Math.max(28, bgG[i00]*w00 + bgG[i01]*w01 + bgG[i10]*w10 + bgG[i11]*w11);
      var bB = Math.max(28, bgB[i00]*w00 + bgB[i01]*w01 + bgB[i10]*w10 + bgB[i11]*w11);

      var gR = Math.min(4.6, targetPaper / bR);
      var gG = Math.min(4.6, targetPaper / bG);
      var gB = Math.min(4.6, targetPaper / bB);

      var idx = (y * w + x) * 4;
      var nR = Math.min(255, Math.max(0, d[idx]     * gR));
      var nG = Math.min(255, Math.max(0, d[idx + 1] * gG));
      var nB = Math.min(255, Math.max(0, d[idx + 2] * gB));

      var maxC = nR > nG ? (nR > nB ? nR : nB) : (nG > nB ? nG : nB);
      var minC = nR < nG ? (nR < nB ? nR : nB) : (nG < nB ? nG : nB);
      var chroma = maxC - minC;
      var nLum = nR * 0.299 + nG * 0.587 + nB * 0.114;

      var colorW = magicSmoothstep(18, 42, chroma);
      var paperW = magicSmoothstep(224, 244, nLum) * (1 - magicSmoothstep(26, 46, chroma));

      var lutIdx = Math.min(1023, Math.max(0, Math.round((nLum / 255) * 1023)));
      var tNeutral = _magicTextLut[lutIdx];
      var tColor = _magicColorLut[lutIdx];
      var targetLum = tNeutral * (1 - colorW * 0.85) + tColor * (colorW * 0.85);
      var lumScale = Math.min(2.2, targetLum / Math.max(1, nLum));

      var oR = nR * lumScale, oG = nG * lumScale, oB = nB * lumScale;
      var avgOut = (oR + oG + oB) / 3;
      var satBoost = 1 + colorW * 0.34;
      oR = avgOut + (oR - avgOut) * satBoost;
      oG = avgOut + (oG - avgOut) * satBoost;
      oB = avgOut + (oB - avgOut) * satBoost;

      if (paperW > 0) {
        var invP = 1 - paperW, addP = 255 * paperW;
        oR = oR * invP + addP;
        oG = oG * invP + addP;
        oB = oB * invP + addP;
      }

      var sIdx = (y * w + x) * 3;
      var cr = Math.min(255, Math.max(0, Math.round(oR)));
      var cg = Math.min(255, Math.max(0, Math.round(oG)));
      var cb = Math.min(255, Math.max(0, Math.round(oB)));
      stage3[sIdx] = cr; stage3[sIdx + 1] = cg; stage3[sIdx + 2] = cb;
      d[idx] = cr; d[idx + 1] = cg; d[idx + 2] = cb;
    }
  }

  // Edge-thresholded crisp sharpening
  for (var y = 1; y < h - 1; y++) {
    var rowPrev = (y - 1) * w, rowCurr = y * w, rowNext = (y + 1) * w;
    for (var x = 1; x < w - 1; x++) {
      var c0 = rowCurr + x;
      var sIdx = c0 * 3;
      var cR = stage3[sIdx], cG = stage3[sIdx + 1], cB = stage3[sIdx + 2];
      var outLum = cR * 0.299 + cG * 0.587 + cB * 0.114;
      if (outLum >= 251) continue;

      var shMask = 1 - magicSmoothstep(232, 251, outLum);
      var iTL = (rowPrev + x - 1) * 3, iTC = (rowPrev + x) * 3, iTR = (rowPrev + x + 1) * 3;
      var iML = (rowCurr + x - 1) * 3,                          iMR = (rowCurr + x + 1) * 3;
      var iBL = (rowNext + x - 1) * 3, iBC = (rowNext + x) * 3, iBR = (rowNext + x + 1) * 3;

      var avgR = (stage3[iTL]   + stage3[iTC]   + stage3[iTR]   + stage3[iML]   + cR + stage3[iMR]   + stage3[iBL]   + stage3[iBC]   + stage3[iBR])   / 9;
      var avgG = (stage3[iTL+1] + stage3[iTC+1] + stage3[iTR+1] + stage3[iML+1] + cG + stage3[iMR+1] + stage3[iBL+1] + stage3[iBC+1] + stage3[iBR+1]) / 9;
      var avgB = (stage3[iTL+2] + stage3[iTC+2] + stage3[iTR+2] + stage3[iML+2] + cB + stage3[iMR+2] + stage3[iBL+2] + stage3[iBC+2] + stage3[iBR+2]) / 9;

      var dR = cR - avgR, dG = cG - avgG, dB = cB - avgB;
      var pIdx = c0 * 4;
      d[pIdx]     = Math.min(255, Math.max(0, Math.round(cR + dR * 1.10 * shMask * magicSmoothstep(1.5, 7.0, Math.abs(dR)))));
      d[pIdx + 1] = Math.min(255, Math.max(0, Math.round(cG + dG * 1.10 * shMask * magicSmoothstep(1.5, 7.0, Math.abs(dG)))));
      d[pIdx + 2] = Math.min(255, Math.max(0, Math.round(cB + dB * 1.10 * shMask * magicSmoothstep(1.5, 7.0, Math.abs(dB)))));
    }
  }
}

window.applyMagicColorPipeline = function(ctx, w, h) {
  var imageData = ctx.getImageData(0, 0, w, h);
  applyMagicColorV2Data(imageData.data, w, h);
  ctx.putImageData(imageData, 0, 0);
};

// ---------- Enhancement filters (applied to canvas) ----------
function applyFilter(ctx, w, h, mode) {
  var imageData = ctx.getImageData(0, 0, w, h);
  var d = imageData.data;
  var len = w * h * 4;

  switch (mode) {
    case 'original':
      break;

    case 'grayscale':
      for (var i = 0; i < len; i += 4) {
        var g = d[i] * 0.299 + d[i+1] * 0.587 + d[i+2] * 0.114;
        d[i] = g; d[i+1] = g; d[i+2] = g;
      }
      break;

    case 'bw': {
      var hist = new Int32Array(256);
      var grayArr = new Uint8Array(w * h);
      for (var i = 0; i < len; i += 4) {
        var g = Math.round(d[i] * 0.299 + d[i+1] * 0.587 + d[i+2] * 0.114);
        grayArr[i >> 2] = g;
        hist[g]++;
      }
      var total = w * h;
      var sumAll = 0;
      for (var t = 0; t < 256; t++) sumAll += t * hist[t];
      var sumB = 0, wB = 0, maxVar = 0, threshold = 128;
      for (var t = 0; t < 256; t++) {
        wB += hist[t];
        if (wB === 0) continue;
        var wF = total - wB;
        if (wF === 0) break;
        sumB += t * hist[t];
        var mB = sumB / wB;
        var mF = (sumAll - sumB) / wF;
        var varBetween = wB * wF * (mB - mF) * (mB - mF);
        if (varBetween > maxVar) { maxVar = varBetween; threshold = t; }
      }
      for (var i = 0; i < len; i += 4) {
        var val = grayArr[i >> 2] > threshold ? 255 : 0;
        d[i] = val; d[i+1] = val; d[i+2] = val;
      }
      break;
    }

    case 'magic': {
      applyMagicColorV2Data(d, w, h);
      break;
    }

    case 'enhance': {
      var blurKs = Math.max(3, Math.round(Math.min(w, h) * 0.015));
      if (blurKs % 2 === 0) blurKs++;
      var blurHalf = Math.floor(blurKs / 2);
      var blurR = new Float32Array(w * h);
      var blurG = new Float32Array(w * h);
      var blurB = new Float32Array(w * h);
      var tmpR2 = new Float32Array(w * h);
      var tmpG2 = new Float32Array(w * h);
      var tmpB2 = new Float32Array(w * h);
      for (var y = 0; y < h; y++) {
        var sR = 0, sG = 0, sB = 0, cnt = 0;
        for (var x = 0; x < Math.min(blurHalf, w); x++) {
          var bi = (y * w + x) * 4;
          sR += d[bi]; sG += d[bi+1]; sB += d[bi+2]; cnt++;
        }
        for (var x = 0; x < w; x++) {
          var addX = x + blurHalf;
          if (addX < w) { var ai = (y * w + addX) * 4; sR += d[ai]; sG += d[ai+1]; sB += d[ai+2]; cnt++; }
          tmpR2[y*w+x] = sR / cnt; tmpG2[y*w+x] = sG / cnt; tmpB2[y*w+x] = sB / cnt;
          var remX = x - blurHalf;
          if (remX >= 0) { var ri = (y * w + remX) * 4; sR -= d[ri]; sG -= d[ri+1]; sB -= d[ri+2]; cnt--; }
        }
      }
      for (var x = 0; x < w; x++) {
        var sR = 0, sG = 0, sB = 0, cnt = 0;
        for (var y = 0; y < Math.min(blurHalf, h); y++) {
          sR += tmpR2[y*w+x]; sG += tmpG2[y*w+x]; sB += tmpB2[y*w+x]; cnt++;
        }
        for (var y = 0; y < h; y++) {
          var addY = y + blurHalf;
          if (addY < h) { sR += tmpR2[addY*w+x]; sG += tmpG2[addY*w+x]; sB += tmpB2[addY*w+x]; cnt++; }
          blurR[y*w+x] = sR / cnt; blurG[y*w+x] = sG / cnt; blurB[y*w+x] = sB / cnt;
          var remY = y - blurHalf;
          if (remY >= 0) { sR -= tmpR2[remY*w+x]; sG -= tmpG2[remY*w+x]; sB -= tmpB2[remY*w+x]; cnt--; }
        }
      }
      var amount = 1.2;
      var rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0;
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var idx = (y * w + x) * 4;
          var nR = Math.min(255, Math.max(0, d[idx] + (d[idx] - blurR[y * w + x]) * amount));
          var nG = Math.min(255, Math.max(0, d[idx+1] + (d[idx+1] - blurG[y * w + x]) * amount));
          var nB = Math.min(255, Math.max(0, d[idx+2] + (d[idx+2] - blurB[y * w + x]) * amount));
          d[idx] = nR; d[idx+1] = nG; d[idx+2] = nB;
          if (nR < rMin) rMin = nR; if (nR > rMax) rMax = nR;
          if (nG < gMin) gMin = nG; if (nG > gMax) gMax = nG;
          if (nB < bMin) bMin = nB; if (nB > bMax) bMax = nB;
        }
      }
      var rRange = (rMax - rMin) || 1;
      var gRange = (gMax - gMin) || 1;
      var bRange = (bMax - bMin) || 1;
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var idx = (y * w + x) * 4;
          d[idx] = Math.min(255, Math.max(0, (d[idx] - rMin) / rRange * 255));
          d[idx+1] = Math.min(255, Math.max(0, (d[idx+1] - gMin) / gRange * 255));
          d[idx+2] = Math.min(255, Math.max(0, (d[idx+2] - bMin) / bRange * 255));
        }
      }
      break;
    }
  }

  ctx.putImageData(imageData, 0, 0);
}

// ---------- Crop state manager ----------
var currentCrop = null;
var currentCallback = null;
var isIdCopyMode = false;
var hasRotated = false;
var selectedFilter = 'magic';
var filteredCanvas = null; // cached filtered image
var filteredFilter = null; // which filter is cached
var _originalFileRef = null;
var zoomLevel = 1;
var panX = 0, panY = 0;
var isDraggingCorner = false;
var isPanning = false;
var isPinching = false;
var dragCornerIndex = -1;
var dragStartX = 0, dragStartY = 0;
var corners = []; // [{x, y}, ...] TL, TR, BR, BL
var cornerHistory = [];
var initialDetectedCorners = null;
var activeCropTool = 'auto';
var detectToken = 0;
var canvasEl = null;
var modalEl = null;
var previewCanvas = null;
var sourceImage = null;
var containerEl = null;
var lastPinchDist = 0;
var snapEnabled = true;

// Display parameters for object-fit:contain rendering
var displayScale = 1;
var displayOffsetX = 0;
var displayOffsetY = 0;
var displayW = 0;
var displayH = 0;

function distance(a, b) {
  return Math.sqrt((a.x-b.x)*(a.x-b.x) + (a.y-b.y)*(a.y-b.y));
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

// Compute display parameters for object-fit:contain
function computeDisplayParams() {
  var cw = canvasEl.width, ch = canvasEl.height;
  var iw = (sourceImage.naturalWidth || sourceImage.width || 800);
  var ih = (sourceImage.naturalHeight || sourceImage.height || 600);
  if (cw <= 0 || ch <= 0 || iw <= 0 || ih <= 0) {
    displayScale = 1; displayW = cw || 400; displayH = ch || 300;
    displayOffsetX = 0; displayOffsetY = 0;
    return;
  }
  var pad = (canvasEl && canvasEl._handlePad) ? canvasEl._handlePad : 0;
  var innerW = Math.max(40, cw - pad * 2);
  var innerH = Math.max(40, ch - pad * 2);
  var scaleX = innerW / iw, scaleY = innerH / ih;
  displayScale = Math.min(scaleX, scaleY);
  displayW = iw * displayScale;
  displayH = ih * displayScale;
  displayOffsetX = (cw - displayW) / 2;
  displayOffsetY = (ch - displayH) / 2;
}

// Convert original image coordinates to canvas display space
function imageToCanvas(ox, oy) {
  return { x: displayOffsetX + ox * displayScale, y: displayOffsetY + oy * displayScale };
}

// Convert canvas display coordinates to original image space
function canvasToImage(cx, cy) {
  return { x: (cx - displayOffsetX) / displayScale, y: (cy - displayOffsetY) / displayScale };
}

// Snap corner to nearest strong edge
function snapToEdge(corner, edgeData, w, h, radius) {
  if (!snapEnabled) return corner;
  radius = radius || Math.round(Math.min(w, h) * 0.03);
  var bestDist = radius;
  var bestX = corner.x, bestY = corner.y;

  for (var dy = -radius; dy <= radius; dy++) {
    for (var dx = -radius; dx <= radius; dx++) {
      var sx = Math.round(corner.x + dx);
      var sy = Math.round(corner.y + dy);
      if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue;
      var edgeVal = edgeData[sy * w + sx];
      if (edgeVal > 0) {
        var d = Math.sqrt(dx*dx + dy*dy);
        if (d < bestDist) {
          bestDist = d;
          bestX = sx;
          bestY = sy;
        }
      }
    }
  }
  return { x: bestX, y: bestY };
}

function getEdgeData(canvas) {
  var ctx = canvas.getContext('2d');
  var w = canvas.width, h = canvas.height;
  var imageData = ctx.getImageData(0, 0, w, h);
  var d = imageData.data;
  var gray = new Float32Array(w * h);
  for (var i = 0; i < w * h; i++) {
    gray[i] = d[i*4] * 0.299 + d[i*4+1] * 0.587 + d[i*4+2] * 0.114;
  }
  var edges = new Float32Array(w * h);
  var maxE = 0;
  for (var y = 1; y < h-1; y++) {
    for (var x = 1; x < w-1; x++) {
      var gx = -gray[(y-1)*w+x-1] + gray[(y-1)*w+x+1] - 2*gray[y*w+x-1] + 2*gray[y*w+x+1] - gray[(y+1)*w+x-1] + gray[(y+1)*w+x+1];
      var gy = -gray[(y-1)*w+x-1] - 2*gray[(y-1)*w+x] - gray[(y-1)*w+x+1] + gray[(y+1)*w+x-1] + 2*gray[(y+1)*w+x] + gray[(y+1)*w+x+1];
      edges[y*w+x] = Math.sqrt(gx*gx + gy*gy);
      if (edges[y*w+x] > maxE) maxE = edges[y*w+x];
    }
  }
  // Normalize
  var threshold = maxE * 0.2;
  for (var i = 0; i < w * h; i++) {
    edges[i] = edges[i] > threshold ? 1 : 0;
  }
  return edges;
}

// ---------- Build filtered image cache ----------
function getFilteredImage() {
  if (!sourceImage) return null;
  if (filteredFilter === selectedFilter && filteredCanvas) return filteredCanvas;

  if (selectedFilter === 'original') {
    filteredCanvas = null;
    filteredFilter = 'original';
    return null;
  }

  var c = document.createElement('canvas');
  c.width = sourceImage.width;
  c.height = sourceImage.height;
  var ctx = c.getContext('2d');
  ctx.drawImage(sourceImage, 0, 0);
  applyFilter(ctx, c.width, c.height, selectedFilter);
  filteredCanvas = c;
  filteredFilter = selectedFilter;
  return c;
}

// ---------- Main render function ----------
function renderCrop() {
  if (!canvasEl || !sourceImage) return;
  var ctx = canvasEl.getContext('2d');
  var cw = canvasEl.width, ch = canvasEl.height;

  ctx.clearRect(0, 0, cw, ch);
  ctx.save();

  computeDisplayParams();
  ctx.translate(panX, panY);
  ctx.scale(zoomLevel, zoomLevel);

  var dprScale = (canvasEl.clientWidth && cw) ? (cw / canvasEl.clientWidth) : (window.devicePixelRatio || 1);

  // Draw crisp shadow card behind document image inside the handle gutter
  ctx.save();
  ctx.shadowColor = 'rgba(15, 23, 42, 0.18)';
  ctx.shadowBlur = 10 * dprScale;
  ctx.shadowOffsetY = 3 * dprScale;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(displayOffsetX, displayOffsetY, displayW, displayH);
  ctx.restore();

  // Always draw clean natural source image inside cropper (apply HD filter cleanly AFTER perspective crop)
  var drawImg = sourceImage;
  ctx.drawImage(drawImg, displayOffsetX, displayOffsetY, displayW, displayH);

  // Dim only the document region outside selected quad cleanly
  ctx.beginPath();
  ctx.rect(displayOffsetX, displayOffsetY, displayW, displayH);
  ctx.moveTo(corners[0].x, corners[0].y);
  ctx.lineTo(corners[1].x, corners[1].y);
  ctx.lineTo(corners[2].x, corners[2].y);
  ctx.lineTo(corners[3].x, corners[3].y);
  ctx.closePath();
  ctx.fillStyle = 'rgba(15,23,42,0.42)';
  ctx.fill('evenodd');

  // Crisp Blue crop border (matching reference UI)
  ctx.save();
  ctx.shadowColor = 'rgba(37, 99, 235, 0.45)';
  ctx.shadowBlur = 5 * dprScale;
  ctx.strokeStyle = '#2563eb';
  ctx.lineWidth = (2.6 * dprScale) / zoomLevel;
  ctx.beginPath();
  ctx.moveTo(corners[0].x, corners[0].y);
  ctx.lineTo(corners[1].x, corners[1].y);
  ctx.lineTo(corners[2].x, corners[2].y);
  ctx.lineTo(corners[3].x, corners[3].y);
  ctx.closePath();
  ctx.stroke();
  ctx.restore();

  // Subtle crisp inner highlight line
  ctx.strokeStyle = 'rgba(191, 219, 254, 0.85)';
  ctx.lineWidth = (0.9 * dprScale) / zoomLevel;
  ctx.stroke();

  // 8 handles: 4 large touch-friendly blue-ringed white corner handles + 4 edge midpoint dots (scaled consistently across 1x/2x/3x DPR screens)
  var isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  var cornerR = Math.max((isTouch ? 11.5 : 9.5) * dprScale, (11.5 * dprScale) / zoomLevel);
  var midR = Math.max((isTouch ? 5.2 : 4.2) * dprScale, (5.2 * dprScale) / zoomLevel);

  // Corner handles (bright white center + crisp #2563eb blue ring)
  for (var i = 0; i < 4; i++) {
    var hx = corners[i].x, hy = corners[i].y;
    ctx.save();
    ctx.shadowColor = 'rgba(15, 23, 42, 0.35)';
    ctx.shadowBlur = 5 * dprScale;
    ctx.beginPath();
    ctx.arc(hx, hy, cornerR, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = (3 * dprScale) / zoomLevel;
    ctx.strokeStyle = '#2563eb';
    ctx.stroke();
    ctx.restore();
  }

  // Midpoint handles along sides for quick straight-edge tweaks
  for (var i = 0; i < 4; i++) {
    var j = (i + 1) % 4;
    var mx = (corners[i].x + corners[j].x) / 2;
    var my = (corners[i].y + corners[j].y) / 2;
    ctx.beginPath();
    ctx.arc(mx, my, midR, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = (2 * dprScale) / zoomLevel;
    ctx.stroke();
  }

  ctx.restore();
}

// Get midpoint positions from corners
function getMidpoints() {
  var mids = [];
  for (var i = 0; i < 4; i++) {
    var j = (i + 1) % 4;
    mids.push({ x: (corners[i].x + corners[j].x) / 2, y: (corners[i].y + corners[j].y) / 2 });
  }
  return mids;
}

// ---------- Get canvas coordinates from mouse/touch event ----------
function getCanvasPos(e) {
  var rect = canvasEl.getBoundingClientRect();
  var clientX = e.touches ? e.touches[0].clientX : e.clientX;
  var clientY = e.touches ? e.touches[0].clientY : e.clientY;
  var dpr = canvasEl.width / rect.width;
  var x = (clientX - rect.left) * dpr;
  var y = (clientY - rect.top) * dpr;
  // Account for zoom/pan
  x = (x - panX) / zoomLevel;
  y = (y - panY) / zoomLevel;
  return { x: x, y: y };
}

function getTouchPos(e, index) {
  index = index || 0;
  var rect = canvasEl.getBoundingClientRect();
  var clientX = e.touches[index].clientX;
  var clientY = e.touches[index].clientY;
  var dpr = canvasEl.width / rect.width;
  var x = (clientX - rect.left) * dpr;
  var y = (clientY - rect.top) * dpr;
  x = (x - panX) / zoomLevel;
  y = (y - panY) / zoomLevel;
  return { x: x, y: y };
}

// Find which handle is near a point — returns {type:'corner'|'mid', index:number} or null
function getHandleAt(pos) {
  var isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  var dprScale = (canvasEl && canvasEl.clientWidth && canvasEl.width) ? (canvasEl.width / canvasEl.clientWidth) : (window.devicePixelRatio || 1);
  var threshold = ((isTouch ? 24 : 16) * dprScale) / Math.max(1, zoomLevel);

  // Check corners first
  for (var i = 0; i < corners.length; i++) {
    if (distance(pos, corners[i]) < threshold) return { type: 'corner', index: i };
  }

  // Check midpoints
  var mids = getMidpoints();
  for (var i = 0; i < mids.length; i++) {
    if (distance(pos, mids[i]) < threshold) return { type: 'mid', index: i };
  }

  // Proximity grab for touch: grab closest corner if reasonably close
  if (isTouch && corners.length === 4) {
    var proxMax = (36 * dprScale) / Math.max(1, zoomLevel);
    var minDist = Infinity, bestIdx = -1;
    for (var j = 0; j < 4; j++) {
      var d = distance(pos, corners[j]);
      if (d < minDist) { minDist = d; bestIdx = j; }
    }
    if (bestIdx !== -1 && minDist < proxMax) {
      return { type: 'corner', index: bestIdx };
    }
  }

  return null;
}

// Legacy wrapper for backward compat
function getCornerHandle(pos, threshold) {
  var h = getHandleAt(pos);
  return h && h.type === 'corner' ? h.index : -1;
}

// Check if point is inside quadrilateral
function isInsideQuad(pos) {
  function cross(o, a, b) {
    return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  }
  var inside = false;
  for (var i = 0, j = 3; i < 4; j = i++) {
    if ((corners[i].y > pos.y) !== (corners[j].y > pos.y) &&
        pos.x < (corners[j].x - corners[i].x) * (pos.y - corners[i].y) / (corners[j].y - corners[i].y) + corners[i].x) {
      inside = !inside;
    }
  }
  return inside;
}

// ---------- Show preview ----------
// Uses original full-resolution image data for highest quality
function showPreview() {
  if (!previewCanvas || !sourceImage || corners.length !== 4) return;

  var imgW = sourceImage.width, imgH = sourceImage.height;

  // Convert canvas-space corners to original image space
  var origCorners = corners.map(function(c) {
    return canvasToImage(c.x, c.y);
  });

  // Calculate output dimensions in original image space
  var cw = Math.max(distance(origCorners[0], origCorners[1]), distance(origCorners[3], origCorners[2]));
  var ch = Math.max(distance(origCorners[0], origCorners[3]), distance(origCorners[1], origCorners[2]));
  if (cw < 10 || ch < 10) return;

  var outW = Math.round(cw), outH = Math.round(ch);
  if (isIdCopyMode) {
    if (cw >= ch) {
      outW = 2031;
      outH = 1275;
    } else {
      outW = 1275;
      outH = 2031;
    }
  }

  // Limit preview resolution for performance
  var previewW = outW, previewH = outH;
  var maxPreviewPx = 1500000;
  if (previewW * previewH > maxPreviewPx) {
    var scale = Math.sqrt(maxPreviewPx / (previewW * previewH));
    previewW = Math.round(previewW * scale);
    previewH = Math.round(previewH * scale);
  }

  // Get ORIGINAL image pixel data
  var tempCanvas = document.createElement('canvas');
  tempCanvas.width = imgW;
  tempCanvas.height = imgH;
  var tempCtx = tempCanvas.getContext('2d');
  tempCtx.drawImage(sourceImage, 0, 0);
  var srcData = tempCtx.getImageData(0, 0, imgW, imgH).data;

  // Apply perspective correction using original data and original-space corners
  var correctedData = applyPerspective(srcData, imgW, imgH, origCorners, previewW, previewH);

  // Store full-resolution info for commit
  previewCanvas._fullW = outW;
  previewCanvas._fullH = outH;
  previewCanvas._srcData = srcData;
  previewCanvas._imgW = imgW;
  previewCanvas._imgH = imgH;
  previewCanvas._origCorners = origCorners;
  if (!previewCanvas._savedCorners) {
    previewCanvas._savedCorners = origCorners.map(function(c) { return {x: c.x, y: c.y}; });
    previewCanvas._originalFile = _originalFileRef;
  }

  previewCanvas.width = previewW;
  previewCanvas.height = previewH;
  var pCtx = previewCanvas.getContext('2d');
  pCtx.imageSmoothingQuality = 'high';

  var imageData = pCtx.createImageData(previewW, previewH);
  imageData.data.set(correctedData);
  pCtx.putImageData(imageData, 0, 0);

  // Store unfiltered corrected data before applying filter
  previewCanvas._unfilteredData = new Uint8ClampedArray(correctedData);

  // Auto-force default to Magic Color (HD Quality)
  selectedFilter = 'magic';

  // Apply selected filter to preview
  applyFilter(pCtx, previewW, previewH, selectedFilter);

  // Show magic color popup in normal mode only; in ID Copy mode bypass directly to commit
  if (isIdCopyMode) {
    commitCropResult();
  } else {
    showMagicPromptModal();
  }
}

function showMagicPromptModal() {
  var cropM = document.getElementById('ocvCropModal');
  if (cropM) cropM.style.display = 'none';

  var magicM = document.getElementById('ocvMagicModal');
  if (!magicM) {
    createMagicPromptHTML();
    magicM = document.getElementById('ocvMagicModal');
  }
  if (magicM) {
    magicM.style.display = 'flex';
  } else {
    showPreviewModal();
  }
}

function createMagicPromptHTML() {
  var div = document.createElement('div');
  div.id = 'ocvMagicModal';
  div.style.cssText = 'display:none;position:fixed;top:0;left:0;right:0;bottom:0;z-index:9999999;align-items:center;justify-content:center;background:rgba(15,23,42,0.72);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);font-family:Inter,Outfit,Roboto,sans-serif;padding:16px;box-sizing:border-box;';
  div.innerHTML =
    '<div class="animate-bounce-in" style="background:#ffffff;border-radius:28px;max-width:390px;width:100%;padding:28px 20px 24px;box-shadow:0 24px 60px rgba(0,0,0,0.35);position:relative;box-sizing:border-box;border:1px solid rgba(255,255,255,0.8);">' +
      // Top Close Button
      '<button id="ocvCloseMagicPromptBtn" style="position:absolute;top:16px;right:16px;background:#f1f5f9;border:none;width:32px;height:32px;border-radius:50%;font-size:1rem;cursor:pointer;color:#64748b;display:flex;align-items:center;justify-content:center;transition:background 0.2s;">✕</button>' +
      
      // Header with sparkles
      '<div style="text-align:center;margin-bottom:14px;">' +
        '<div style="display:inline-flex;align-items:center;justify-content:center;gap:6px;">' +
          '<span style="font-size:1.6rem;line-height:1;">✨</span>' +
          '<h2 style="font-size:1.55rem;font-weight:900;color:#0f172a;margin:0;letter-spacing:-0.02em;">Choose <span style="background:linear-gradient(135deg,#9333ea,#a855f7);-webkit-background-clip:text;-webkit-text-fill-color:transparent;">HD QUALITY</span></h2>' +
        '</div>' +
        '<div style="font-size:1.1rem;font-weight:800;color:#1e293b;margin-top:2px;">for Best Print!</div>' +
        '<div style="width:36px;height:4px;background:linear-gradient(90deg,#9333ea,#c084fc);border-radius:2px;margin:8px auto 0;"></div>' +
      '</div>' +

      // Card 1: B&W -> HD QUALITY
      '<div style="background:#faf5ff;border:1.5px solid #f3e8ff;border-radius:20px;padding:14px 16px;margin-bottom:12px;display:flex;align-items:center;gap:12px;box-shadow:0 2px 8px rgba(147,51,234,0.04);">' +
        '<div style="width:46px;height:46px;border-radius:14px;background:#ffffff;border:1px solid #e9d5ff;display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:0 2px 6px rgba(147,51,234,0.08);">' +
          '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#9333ea" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="8" y2="9"/></svg>' +
        '</div>' +
        '<div style="flex:1;min-width:0;text-align:left;">' +
          '<div style="font-size:0.96rem;font-weight:900;color:#0f172a;">B&amp;W <span style="color:#94a3b8;font-weight:600;margin:0 2px;">→</span> <span style="color:#7e22ce;font-weight:900;">HD QUALITY</span></div>' +
          '<div style="font-size:0.76rem;color:#475569;font-weight:500;margin-top:2px;line-height:1.35;">Removes dark background<br>&amp; makes text sharper.</div>' +
        '</div>' +
        '<div style="width:34px;height:34px;border-radius:50%;background:#ede9fe;color:#7e22ce;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:1.15rem;flex-shrink:0;">' +
          '✓' +
        '</div>' +
      '</div>' +

      // Card 2: Color -> Original
      '<div style="background:#f0f9ff;border:1.5px solid #e0f2fe;border-radius:20px;padding:14px 16px;margin-bottom:20px;display:flex;align-items:center;gap:12px;box-shadow:0 2px 8px rgba(37,99,235,0.04);">' +
        '<div style="width:46px;height:46px;border-radius:14px;background:#ffffff;border:1px solid #bae6fd;display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:0 2px 6px rgba(37,99,235,0.08);">' +
          '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#0284c7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>' +
        '</div>' +
        '<div style="flex:1;min-width:0;text-align:left;">' +
          '<div style="font-size:0.96rem;font-weight:900;color:#0f172a;">Color <span style="color:#94a3b8;font-weight:600;margin:0 2px;">→</span> <span style="color:#0284c7;font-weight:900;">Original</span></div>' +
          '<div style="font-size:0.76rem;color:#475569;font-weight:500;margin-top:2px;line-height:1.35;">Keeps original colors<br>natural &amp; vibrant.</div>' +
        '</div>' +
        '<div style="width:34px;height:34px;border-radius:50%;background:#e0f2fe;display:flex;align-items:center;justify-content:center;font-size:1.15rem;flex-shrink:0;">' +
          '🎨' +
        '</div>' +
      '</div>' +

      // OK -> Button
      '<button id="ocvOkBtn" style="background:linear-gradient(90deg,#7c3aed 0%,#9333ea 50%,#a855f7 100%);color:#ffffff;border:none;padding:15px 20px;border-radius:18px;font-size:1.1rem;font-weight:900;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:10px;width:100%;box-shadow:0 8px 24px rgba(124,58,237,0.35);letter-spacing:0.5px;transition:all 0.2s;">' +
        '<span>OK ➔</span>' +
      '</button>' +
    '</div>';

  document.body.appendChild(div);

  document.getElementById('ocvOkBtn').onclick = function() {
    document.getElementById('ocvMagicModal').style.display = 'none';
    showPreviewModal();
  };

  document.getElementById('ocvCloseMagicPromptBtn').onclick = function() {
    document.getElementById('ocvMagicModal').style.display = 'none';
    showPreviewModal();
  };
}
function openZoomModal() {
  var zoomContainer = document.getElementById('ocvPreviewZoomContainer');
  if (zoomContainer && previewCanvas) {
    zoomContainer.innerHTML = '';
    var zoomCanvas = document.createElement('canvas');
    zoomCanvas.width = previewCanvas.width;
    zoomCanvas.height = previewCanvas.height;
    zoomCanvas.style.cssText = 'max-width:95vw;max-height:88vh;display:block;border-radius:8px;box-shadow:0 10px 40px rgba(0,0,0,0.8);';
    var zCtx = zoomCanvas.getContext('2d');
    zCtx.drawImage(previewCanvas, 0, 0);
    zoomContainer.appendChild(zoomCanvas);
  }
  var m = document.getElementById('ocvPreviewZoomModal');
  if (m) m.style.display = 'flex';
}

function showPreviewModal() {
  var cropM = document.getElementById('ocvCropModal');
  if (cropM) cropM.style.display = 'none';
  var magicM = document.getElementById('ocvMagicModal');
  if (magicM) magicM.style.display = 'none';

  var existing = document.getElementById('ocvPreviewModal');
  if (!existing) {
    var div = document.createElement('div');
    div.id = 'ocvPreviewModal';
    div.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(15,23,42,0.85);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);z-index:9999999;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;padding:12px 10px 24px;box-sizing:border-box;font-family:Inter,Roboto,sans-serif;overflow-y:auto;';
    div.innerHTML =
      '<div class="flow-card" style="max-width:390px;width:100%;margin:auto 0;box-sizing:border-box;text-align:center;background:#ffffff;border-radius:24px;padding:18px 16px;box-shadow:0 24px 48px rgba(0,0,0,0.3);">' +
        '<h2 class="screen-header-title" style="font-size:1.25rem;font-weight:900;color:#0f172a;margin:0 0 2px;letter-spacing:-0.3px;">👀 File Received</h2>' +
        '<div class="screen-header-sub" style="font-size:0.8rem;color:#64748b;font-weight:600;margin-bottom:10px;">1 page — ek nazar dekh lo</div>' +

        // Clean Document Preview (no black box surrounding)
        '<div style="display:flex;justify-content:center;align-items:center;margin:4px 0 10px;">' +
          '<div id="ocvPreviewContainer" style="width:100%;max-width:240px;max-height:38vh;background:#ffffff;border-radius:12px;box-shadow:0 6px 20px rgba(0,0,0,0.08);border:1px solid #e2e8f0;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:4px;">' +
          '</div>' +
        '</div>' +

        // Two Filter Buttons (Original vs Magic Color)
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px;">' +
          '<button type="button" id="ocvBtnOriginal" class="which-page-tab" style="padding:10px 8px;font-size:0.85rem;font-weight:800;border-radius:12px;border:1.5px solid #e2e8f0;background:#fff;color:#334155;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;transition:all 0.2s;">' +
            '<span>Original</span>' +
          '</button>' +
          '<button type="button" id="ocvBtnMagic" class="which-page-tab active" style="padding:10px 8px;font-size:0.85rem;font-weight:800;border-radius:12px;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;transition:all 0.2s;">' +
            '<span>HD QUALITY</span>' +
          '</button>' +
        '</div>' +

        // All Good Continue (Green button)
        '<button type="button" class="btn-action-green" id="ocvPreviewConfirm" style="width:100%;padding:12px 14px;border:none;border-radius:14px;font-size:0.95rem;font-weight:800;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;margin-bottom:2px;">' +
          '<span>✅ All Good — Continue</span>' +
        '</button>' +
        '<div class="btn-sub-caption" style="font-size:0.72rem;color:#64748b;font-weight:600;margin-bottom:8px;">File prints exactly as it is — cleanest and fastest</div>' +

        // Re-crop (White button)
        '<button type="button" class="btn-action-white" id="ocvPreviewBack" style="width:100%;padding:10px;background:#fff;border:1.5px solid #e2e8f0;border-radius:12px;font-size:0.88rem;font-weight:800;color:#334155;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;margin-bottom:2px;">' +
          '<span>✏️ Re-crop</span>' +
        '</button>' +
        '<div class="btn-sub-caption" style="font-size:0.72rem;color:#64748b;font-weight:600;">To rotate, crop, adjust brightness or document corners</div>' +
      '</div>';

    document.body.appendChild(div);

    document.getElementById('ocvPreviewBack').onclick = function() {
      document.getElementById('ocvPreviewModal').style.display = 'none';
      var cropM = document.getElementById('ocvCropModal');
      if (cropM) cropM.style.display = 'flex';
    };

    document.getElementById('ocvPreviewConfirm').onclick = function() {
      document.getElementById('ocvPreviewModal').style.display = 'none';
      commitCropResult();
    };

    document.getElementById('ocvBtnOriginal').onclick = function() {
      selectPreviewFilter('original');
    };

    document.getElementById('ocvBtnMagic').onclick = function() {
      selectPreviewFilter('magic');
    };

    existing = div;
  }

  var cropM = document.getElementById('ocvCropModal');
  if (cropM) cropM.style.display = 'none';

  existing.style.display = 'flex';
  existing.scrollTop = 0;

  var container = document.getElementById('ocvPreviewContainer');
  if (container) {
    container.innerHTML = '';
    previewCanvas.style.cssText = 'max-width:100%;max-height:100%;display:block;border-radius:6px;object-fit:contain;';
    container.appendChild(previewCanvas);
  }
  if (!selectedFilter) selectedFilter = 'magic';
  updatePreviewFilterSelection();
}

function selectPreviewFilter(filterId) {
  selectedFilter = filterId;
  updatePreviewFilterSelection();
  if (previewCanvas && previewCanvas._unfilteredData) {
    var pCtx = previewCanvas.getContext('2d');
    var imageData = pCtx.createImageData(previewCanvas.width, previewCanvas.height);
    imageData.data.set(previewCanvas._unfilteredData);
    pCtx.putImageData(imageData, 0, 0);
    applyFilter(pCtx, previewCanvas.width, previewCanvas.height, selectedFilter);
  }
}

function updatePreviewFilterSelection() {
  var btnOrig = document.getElementById('ocvBtnOriginal');
  var btnMagic = document.getElementById('ocvBtnMagic');
  if (!btnOrig || !btnMagic) return;

  if (selectedFilter === 'magic') {
    btnMagic.classList.add('active');
    btnOrig.classList.remove('active');
  } else {
    btnOrig.classList.add('active');
    btnMagic.classList.remove('active');
  }
}

// ---------- Commit crop result ----------
// Exports at original full resolution with no quality loss
function commitCropResult() {
  if (!currentCallback) return;

  var fullW = previewCanvas._fullW || previewCanvas.width;
  var fullH = previewCanvas._fullH || previewCanvas.height;
  var srcData = previewCanvas._srcData;
  var origCorners = previewCanvas._origCorners;
  var imgW = previewCanvas._imgW || (sourceImage ? sourceImage.width : 0);
  var imgH = previewCanvas._imgH || (sourceImage ? sourceImage.height : 0);
  
  // Check if corners cover the FULL image (near all 4 boundaries) — only then skip crop
  // Do NOT use savedCorners comparison: auto-detected crop corners would incorrectly appear "unmoved"
  var coversFullImage = false;
  if (!isIdCopyMode && !hasRotated && origCorners && origCorners.length === 4 && imgW > 0 && imgH > 0 && selectedFilter === 'original') {
    var edgeThresh = Math.max(imgW, imgH) * 0.03; // 3% of image
    // Corners should be close to (0,0), (W,0), (W,H), (0,H)
    var fullPts = [{x:0,y:0},{x:imgW,y:0},{x:imgW,y:imgH},{x:0,y:imgH}];
    coversFullImage = origCorners.every(function(c, i) {
      return Math.abs(c.x - fullPts[i].x) <= edgeThresh && Math.abs(c.y - fullPts[i].y) <= edgeThresh;
    });
  }

  if (coversFullImage && previewCanvas._originalFile && !hasRotated && !isIdCopyMode) {
    currentCallback(previewCanvas._originalFile, 'original');
    closeModal();
    return;
  }

  // Generate full-resolution output
  var finalCanvas = document.createElement('canvas');
  finalCanvas.width = fullW;
  finalCanvas.height = fullH;
  var fCtx = finalCanvas.getContext('2d');
  fCtx.imageSmoothingQuality = 'high';
  fCtx.imageSmoothingEnabled = true;

  if (origCorners && origCorners.length === 4 && imgW > 0 && imgH > 0) {
    var srcPixels = srcData;
    if (!srcPixels || srcPixels.length === 0) {
      var tc = document.createElement('canvas');
      tc.width = imgW;
      tc.height = imgH;
      var tctx = tc.getContext('2d');
      tctx.imageSmoothingEnabled = true;
      tctx.imageSmoothingQuality = 'high';
      tctx.drawImage(sourceImage, 0, 0);
      srcPixels = tctx.getImageData(0, 0, imgW, imgH).data;
    }
    var fullData = applyPerspective(srcPixels, imgW, imgH, origCorners, fullW, fullH);
    var imageData = fCtx.createImageData(fullW, fullH);
    imageData.data.set(fullData);
    fCtx.putImageData(imageData, 0, 0);
  } else if (sourceImage) {
    fCtx.imageSmoothingEnabled = true;
    fCtx.drawImage(sourceImage, 0, 0, fullW, fullH);
  }

  // In ID copy mode, if a filter is chosen, apply it directly to full-resolution canvas
  // For standard document mode, we export the pristine clean crop so both Original & Magic versions exist!
  if (isIdCopyMode && selectedFilter && selectedFilter !== 'original') {
    applyFilter(fCtx, fullW, fullH, selectedFilter);
  }

  // Always export as PNG for maximum print quality
  fCtx.canvas.toBlob(function(blob) {
    if (!blob) return;
    // Derive filename from original file reference (same as cropDirect)
    var ext = '.png';
    var outType = 'image/png';
    var baseName = 'cropped_' + Date.now();
    if (_originalFileRef && _originalFileRef.name) {
      var lastDot = _originalFileRef.name.lastIndexOf('.');
      if (lastDot !== -1) {
        baseName = _originalFileRef.name.substring(0, lastDot);
      } else {
        baseName = _originalFileRef.name;
      }
    }
    var fileName = baseName + ext;
    var file = new File([blob], fileName, { type: outType });
    currentCallback(file, selectedFilter);
    closeModal();
  }, 'image/png');
}

// ---------- Close modal ----------
function closeModal() {
  hideLoupe();
  if (modalEl) {
    modalEl.classList.add('hidden');
    modalEl.style.display = 'none';
  }
  var mm = document.getElementById('ocvMagicModal');
  if (mm) {
    mm.classList.add('hidden');
    mm.style.display = 'none';
  }
  var pm = document.getElementById('ocvPreviewModal');
  if (pm) {
    pm.classList.add('hidden');
    pm.style.display = 'none';
  }
  if (previewCanvas) {
    previewCanvas.width = 0;
    previewCanvas.height = 0;
  }
  currentCrop = null;
}

// ---------- Open crop modal ----------
function openModal(image, idCopy, callback, originalFile) {
  if (!image) {
    console.error('[OCV] openModal called with empty image');
    return;
  }

  var fileRef = originalFile || (image instanceof File ? image : null);

  function doInitModal(validImg) {
    try {
      var iw0 = (validImg && (validImg.naturalWidth || validImg.width)) || 800;
      var ih0 = (validImg && (validImg.naturalHeight || validImg.height)) || 600;
      var offC = document.createElement('canvas');
      offC.width = iw0;
      offC.height = ih0;
      var offCtx = offC.getContext('2d');
      offCtx.imageSmoothingEnabled = true;
      offCtx.imageSmoothingQuality = 'high';
      offCtx.drawImage(validImg, 0, 0, iw0, ih0);
      sourceImage = offC;
    } catch (e) {
      console.warn('[OCV] offscreen canvas drawImage fallback:', e);
      sourceImage = validImg;
    }
    isIdCopyMode = idCopy || false;
    hasRotated = false;
    currentCallback = callback;
    _originalFileRef = fileRef || originalFile || null;
    selectedFilter = 'magic';
    filteredCanvas = null;
    filteredFilter = null;
    zoomLevel = 1;
    panX = 0;
    panY = 0;
    corners = [];
    cornerHistory = [];
    initialDetectedCorners = null;

    modalEl = document.getElementById('ocvCropModal');
    if (!modalEl) {
      createModalHTML();
      modalEl = document.getElementById('ocvCropModal');
    }

    setCropToolUI('auto');
    updateUndoBtnUI();
    var lEl = document.getElementById('ocvLoading');
    if (lEl) lEl.classList.remove('detecting');
    var lTxt = document.getElementById('ocvLoadingText');
    if (lTxt) lTxt.textContent = 'Auto Detected';

    canvasEl = document.getElementById('ocvCropCanvas');
    containerEl = document.getElementById('ocvCropContainer');
    previewCanvas = document.getElementById('ocvPreviewResult');
    if (previewCanvas) {
      previewCanvas._savedCorners = null;
      previewCanvas._originalFile = null;
    }

    // Size the canvas to maximize document preview height cleanly inside mobile & desktop screens
    var isMobileView = (window.innerWidth || 400) < 600;
    var handlePad = 18; // CSS px gutter all around image so Original/edge corner dots are never clipped
    var cardWidth = isMobileView ? (window.innerWidth || 400) : Math.min(540, (window.innerWidth || 600) * 0.94);
    var availW = Math.max(200, cardWidth - (isMobileView ? 36 : 56) - handlePad * 2);
    var uiChromeH = isMobileView ? 268 : 316;
    var availH = Math.max(180, (window.innerHeight || 700) - uiChromeH - handlePad * 2);
    var maxW = Math.min(availW, 460);
    var maxH = Math.min(availH, (window.innerHeight || 700) * (isMobileView ? 0.68 : 0.62) - handlePad * 2);
    var iw = (sourceImage && (sourceImage.naturalWidth || sourceImage.width)) || (validImg && (validImg.naturalWidth || validImg.width)) || 800;
    var ih = (sourceImage && (sourceImage.naturalHeight || sourceImage.height)) || (validImg && (validImg.naturalHeight || validImg.height)) || 600;
    var dispW = iw, dispH = ih;
    if (dispW > maxW) { dispH = dispH * maxW / dispW; dispW = maxW; }
    if (dispH > maxH) { dispW = dispW * maxH / dispH; dispH = maxH; }
    dispW = Math.max(160, Math.round(dispW));
    dispH = Math.max(130, Math.round(dispH));
    var dpr = window.devicePixelRatio || 1;
    var canvasCssW = dispW + handlePad * 2;
    var canvasCssH = dispH + handlePad * 2;
    if (canvasEl) {
      canvasEl._handlePad = handlePad * dpr;
      canvasEl.width = Math.round(canvasCssW * dpr);
      canvasEl.height = Math.round(canvasCssH * dpr);
      canvasEl.style.width = canvasCssW + 'px';
      canvasEl.style.height = canvasCssH + 'px';
    }

    if (containerEl) {
      containerEl.style.display = 'flex';
      containerEl.style.alignItems = 'center';
      containerEl.style.justifyContent = 'center';
      containerEl.style.width = canvasCssW + 'px';
      containerEl.style.height = canvasCssH + 'px';
      containerEl.style.background = 'transparent';
    }

    computeDisplayParams();

    var origInset = 0;
    corners = [
      imageToCanvas(origInset, origInset),
      imageToCanvas(iw - origInset, origInset),
      imageToCanvas(iw - origInset, ih - origInset),
      imageToCanvas(origInset, ih - origInset)
    ];

    if (modalEl) {
      modalEl.classList.remove('hidden');
      modalEl.style.display = 'flex';
      modalEl.style.visibility = 'visible';
      modalEl.style.opacity = '1';
      modalEl.style.zIndex = '999999';
    }

    try {
      renderCrop();
    } catch(e) {
      console.error('[OCV] renderCrop failed:', e);
    }

    var filterBar = document.getElementById('ocvFilterBar');
    if (filterBar) filterBar.style.display = isIdCopyMode ? 'none' : 'flex';

    var recBanner = document.getElementById('ocvMagicRecBanner');
    if (recBanner) recBanner.style.display = isIdCopyMode ? 'none' : 'flex';

    var cropBtn = document.getElementById('ocvCropBtn');
    if (cropBtn) {
      cropBtn.disabled = false;
      cropBtn.style.background = '';
      cropBtn.innerHTML = '✓ Crop &amp; Done';
    }

    var filterBtns = document.querySelectorAll('.ocv-filter-btn');
    filterBtns.forEach(function(b) {
      b.classList.remove('active');
      if (b.getAttribute('data-filter') === selectedFilter) b.classList.add('active');
    });

    setTimeout(function() {
      if (!isIdCopyMode) {
        renderFilterThumbnails();
      }
      OCV_CROP.autoDetect(true);
    }, 60);
  }

  // 1. If image is a File or Blob
  if ((typeof File !== 'undefined' && image instanceof File) || (typeof Blob !== 'undefined' && image instanceof Blob)) {
    var bUrl = URL.createObjectURL(image);
    var im = new Image();
    im.onload = function() {
      doInitModal(im);
    };
    im.onerror = function(e) {
      console.error('[OCV] Failed to load image from Blob/File', e);
    };
    im.src = bUrl;
    if (im.complete && im.naturalWidth > 0) {
      doInitModal(im);
    }
    return;
  }

  // 2. If image is a string (data URL or blob URL)
  if (typeof image === 'string') {
    var sImg = new Image();
    sImg.onload = function() {
      doInitModal(sImg);
    };
    sImg.onerror = function(e) {
      console.error('[OCV] Failed to load image from URL string', e);
    };
    sImg.src = image;
    if (sImg.complete && sImg.naturalWidth > 0) {
      doInitModal(sImg);
    }
    return;
  }

  // 3. If image is an HTMLImageElement
  if (image instanceof HTMLImageElement) {
    if (image.complete && image.naturalWidth > 0) {
      doInitModal(image);
      return;
    }
    var checkCount = 0;
    var waitTimer = setInterval(function() {
      checkCount++;
      if ((image.naturalWidth && image.naturalWidth > 0) || (image.complete && image.naturalWidth > 0)) {
        clearInterval(waitTimer);
        doInitModal(image);
      } else if (checkCount >= 25) {
        clearInterval(waitTimer);
        doInitModal(image);
      }
    }, 40);

    var prevOnload = image.onload;
    image.onload = function() {
      clearInterval(waitTimer);
      if (typeof prevOnload === 'function') {
        try { prevOnload.apply(this, arguments); } catch (e) {}
      }
      doInitModal(image);
    };
    image.onerror = function(e) {
      clearInterval(waitTimer);
      console.error('[OCV] image.onerror fired in openModal', e);
      doInitModal(image);
    };
    return;
  }

  // 4. If image is an HTMLCanvasElement or other valid drawable
  doInitModal(image);
}

// ---------- Inject responsive crop UI styles & create modal HTML ----------
function ensureCropStyles() {
  if (document.getElementById('ocvRedesignStyles')) return;
  var st = document.createElement('style');
  st.id = 'ocvRedesignStyles';
  st.textContent =
    '#ocvCropModal { display:none; position:fixed; inset:0; z-index:999999; background:#ffffff; align-items:stretch; justify-content:center; overscroll-behavior:none; overflow:hidden; font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }' +
    '#ocvCropSheet { position:relative; width:100%; height:100dvh; max-height:100dvh; background:#ffffff; display:flex; flex-direction:column; justify-content:space-between; padding:max(10px, env(safe-area-inset-top)) 12px max(16px, env(safe-area-inset-bottom)); box-sizing:border-box; overflow:hidden; }' +
    '.ocv-wave-bg { position:absolute; left:0; right:0; bottom:0; width:100%; height:28px; display:block; pointer-events:none; z-index:0; opacity:0.95; }' +
    '.ocv-header { position:relative; z-index:2; display:flex; align-items:center; justify-content:space-between; gap:6px; padding:2px 0 6px; flex-shrink:0; }' +
    '.ocv-header-left { display:flex; align-items:center; gap:7px; min-width:0; flex:1; }' +
    '.ocv-back-btn { width:36px; height:36px; border-radius:50%; border:1px solid #dbe4f3; background:#eef4ff; color:#0f172a; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0; box-shadow:0 2px 6px rgba(15,23,42,0.07); padding:0; }' +
    '.ocv-title-wrap { min-width:0; }' +
    '.ocv-title { margin:0; font-size:1.06rem; font-weight:800; color:#0f172a; line-height:1.15; letter-spacing:-0.02em; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }' +
    '.ocv-subtitle { margin:1px 0 0; font-size:0.60rem; font-weight:600; color:#475569; letter-spacing:-0.015em; line-height:1.2; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }' +
    '.ocv-status-pill { display:inline-flex; align-items:center; gap:4px; padding:5px 9px; border-radius:999px; background:linear-gradient(135deg,#16a34a,#22c55e); color:#ffffff; font-size:0.68rem; font-weight:800; white-space:nowrap; flex-shrink:0; box-shadow:0 3px 10px rgba(22,163,74,0.28); }' +
    '.ocv-status-pill.detecting { background:linear-gradient(135deg,#f59e0b,#facc15); color:#0f172a; box-shadow:0 3px 10px rgba(245,158,11,0.25); }' +
    '.ocv-tools-row { position:relative; z-index:2; display:grid; grid-template-columns:1fr 1.15fr 1fr; gap:8px; padding:2px 0 8px; flex-shrink:0; }' +
    '.ocv-tool-pill { border:1.5px solid transparent; border-radius:999px; padding:9px 8px; font-size:0.82rem; font-weight:800; display:inline-flex; align-items:center; justify-content:center; gap:6px; cursor:pointer; white-space:nowrap; transition:transform 0.12s ease, box-shadow 0.15s ease, background 0.15s ease; }' +
    '.ocv-tool-pill:active { transform:scale(0.97); }' +
    '.ocv-tool-rotate { background:#f3e8ff; color:#6d28d9; border-color:#ddd6fe; box-shadow:0 2px 8px rgba(124,58,237,0.12); }' +
    '.ocv-tool-rotate.active, .ocv-tool-rotate:hover { background:linear-gradient(135deg,#8b5cf6,#7c3aed); color:#ffffff; border-color:#7c3aed; box-shadow:0 4px 12px rgba(124,58,237,0.32); }' +
    '.ocv-tool-auto { background:#eff6ff; color:#1d4ed8; border-color:#bfdbfe; }' +
    '.ocv-tool-auto.active { background:linear-gradient(135deg,#2563eb,#1d4ed8); color:#ffffff; border-color:#1d4ed8; box-shadow:0 4px 14px rgba(37,99,235,0.34); }' +
    '.ocv-tool-orig { background:#f1f5f9; color:#334155; border-color:#dbe4f3; }' +
    '.ocv-tool-orig.active { background:linear-gradient(135deg,#1e40af,#2563eb); color:#ffffff; border-color:#1e40af; box-shadow:0 4px 12px rgba(30,64,175,0.28); }' +
    '.ocv-preview-stage { position:relative; z-index:2; flex:1; min-height:0; display:flex; align-items:center; justify-content:center; background:#f1f5f9; border:1.5px solid #cbd5e1; border-radius:16px; padding:6px; overflow:hidden; box-shadow:inset 0 2px 8px rgba(15,23,42,0.06), 0 4px 16px rgba(15,23,42,0.06); }' +
    '.ocv-edit-row { position:relative; z-index:2; display:grid; grid-template-columns:repeat(3,1fr); gap:8px; padding:8px 0 6px; flex-shrink:0; }' +
    '.ocv-edit-pill { border:1px solid #dbe4f3; background:#f8fafc; color:#1e293b; border-radius:999px; padding:8px 6px; font-size:0.78rem; font-weight:700; display:inline-flex; align-items:center; justify-content:center; gap:5px; cursor:pointer; box-shadow:0 2px 6px rgba(15,23,42,0.06); white-space:nowrap; transition:all 0.14s ease; }' +
    '.ocv-edit-pill:active { transform:scale(0.97); }' +
    '.ocv-edit-pill:disabled { opacity:0.45; cursor:not-allowed; }' +
    '.ocv-bottom-row { position:relative; z-index:2; display:grid; grid-template-columns:0.82fr 1.28fr; gap:10px; padding:2px 0 4px; flex-shrink:0; }' +
    '.ocv-btn-cancel { border:1.5px solid #dbe4f3; background:#eef2f7; color:#0f172a; border-radius:999px; padding:12px 14px; font-size:0.95rem; font-weight:800; display:inline-flex; align-items:center; justify-content:center; gap:6px; cursor:pointer; box-shadow:0 2px 8px rgba(15,23,42,0.08); }' +
    '.ocv-btn-done { border:none; background:linear-gradient(135deg,#16a34a,#22c55e); color:#ffffff; border-radius:999px; padding:12px 16px; font-size:0.98rem; font-weight:800; display:inline-flex; align-items:center; justify-content:center; gap:7px; cursor:pointer; box-shadow:0 6px 18px rgba(22,163,74,0.34); }' +
    '.ocv-btn-done:disabled { opacity:0.75; cursor:wait; }' +
    '@media (min-width: 600px) { #ocvCropModal { background:rgba(15,23,42,0.45); backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px); align-items:center; padding:16px; } #ocvCropSheet { max-width:540px; height:auto; max-height:92dvh; border-radius:24px; padding:18px 20px 20px; border:1px solid #e2e8f0; box-shadow:0 24px 60px rgba(15,23,42,0.25); } .ocv-title { font-size:1.2rem; } .ocv-subtitle { font-size:0.75rem; } .ocv-status-pill { padding:6px 12px; font-size:0.73rem; } }';
  document.head.appendChild(st);
}

function setCropToolUI(tool) {
  activeCropTool = tool || 'auto';
  var bAuto = document.getElementById('ocvBtnAutoCrop');
  var bOrig = document.getElementById('ocvBtnOriginal');
  if (bAuto) bAuto.classList.toggle('active', activeCropTool === 'auto');
  if (bOrig) bOrig.classList.toggle('active', activeCropTool === 'original');
}

function updateUndoBtnUI() {
  var uBtn = document.getElementById('ocvBtnUndo');
  if (uBtn) uBtn.disabled = cornerHistory.length === 0;
}

function pushCornerHistory() {
  if (corners && corners.length === 4) {
    cornerHistory.push(corners.map(function(c) { return { x: c.x, y: c.y }; }));
    if (cornerHistory.length > 25) cornerHistory.shift();
  }
  updateUndoBtnUI();
}

function createModalHTML() {
  ensureCropStyles();
  var div = document.createElement('div');
  div.id = 'ocvCropModal';
  div.innerHTML =
    '<div id="ocvCropSheet">' +
      '<svg class="ocv-wave-bg" viewBox="0 0 400 36" preserveAspectRatio="none">' +
        '<path d="M0,20 Q120,2 250,18 T400,10 L400,36 L0,36 Z" fill="#fef08a"/>' +
        '<path d="M0,26 Q150,12 280,24 T400,18 L400,36 L0,36 Z" fill="#facc15" opacity="0.65"/>' +
      '</svg>' +
      '<div class="ocv-header">' +
        '<div class="ocv-header-left">' +
          '<button type="button" class="ocv-back-btn" onclick="OCV_CROP.cancel()" aria-label="Back">' +
            '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"></polyline><line x1="9" y1="12" x2="20" y2="12"></line></svg>' +
          '</button>' +
          '<div class="ocv-title-wrap">' +
            '<h2 class="ocv-title">Crop Document</h2>' +
            '<p class="ocv-subtitle">Adjust corners to crop your document</p>' +
          '</div>' +
        '</div>' +
        '<span id="ocvLoading" class="ocv-status-pill">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>' +
          '<span id="ocvLoadingText">Auto Detected</span>' +
        '</span>' +
      '</div>' +
      '<div class="ocv-tools-row">' +
        '<button type="button" id="ocvBtnRotate" onclick="OCV_CROP.rotate(90)" class="ocv-tool-pill ocv-tool-rotate">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><polyline points="21 3 21 8 16 8"/></svg>' +
          '<span>Rotate</span>' +
        '</button>' +
        '<button type="button" id="ocvBtnAutoCrop" onclick="OCV_CROP.autoDetect()" class="ocv-tool-pill ocv-tool-auto active">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><line x1="8" y1="9" x2="16" y2="9"/><line x1="8" y1="12" x2="16" y2="12"/><line x1="8" y1="15" x2="13" y2="15"/></svg>' +
          '<span>Auto Crop</span>' +
        '</button>' +
        '<button type="button" id="ocvBtnOriginal" onclick="OCV_CROP.noCrop()" class="ocv-tool-pill ocv-tool-orig">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/></svg>' +
          '<span>Original</span>' +
        '</button>' +
      '</div>' +
      '<div class="ocv-preview-stage">' +
        '<div id="ocvCropContainer" style="position:relative;touch-action:none;display:flex;justify-content:center;align-items:center;margin:0 auto;">' +
          '<canvas id="ocvCropCanvas" style="display:block;touch-action:none;"></canvas>' +
        '</div>' +
      '</div>' +
      '<div class="ocv-edit-row">' +
        '<button type="button" id="ocvBtnUndo" onclick="OCV_CROP.undo()" class="ocv-edit-pill" disabled>' +
          '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>' +
          '<span>Undo</span>' +
        '</button>' +
        '<button type="button" id="ocvBtnReset" onclick="OCV_CROP.resetCrop()" class="ocv-edit-pill">' +
          '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>' +
          '<span>Reset</span>' +
        '</button>' +
        '<button type="button" id="ocvBtnRedetect" onclick="OCV_CROP.autoDetect()" class="ocv-edit-pill">' +
          '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>' +
          '<span>Re-detect</span>' +
        '</button>' +
      '</div>' +
      '<div class="ocv-bottom-row">' +
        '<button type="button" onclick="OCV_CROP.cancel()" class="ocv-btn-cancel">' +
          '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>' +
          '<span>Cancel</span>' +
        '</button>' +
        '<button type="button" id="ocvCropBtn" onclick="OCV_CROP.cropDirect()" class="ocv-btn-done">' +
          '<span>✓ Crop &amp; Done</span>' +
        '</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(div);

  var pCanvas = document.createElement('canvas');
  pCanvas.id = 'ocvPreviewResult';
  pCanvas.style.display = 'none';
  document.body.appendChild(pCanvas);

  setupEvents();
  buildFilterThumbnails();
}

// ---------- Build filter thumbnails (CamScanner style) ----------
var FILTER_DEFS = [
  { id: 'original', label: 'Original' },
  { id: 'magic', label: 'HD QUALITY' }
];

function buildFilterThumbnails() {
  var bar = document.getElementById('ocvFilterBar');
  if (!bar) return;
  bar.innerHTML = '';

  var thumbW = 56, thumbH = 72;
  FILTER_DEFS.forEach(function(f) {
    var wrap = document.createElement('div');
    wrap.className = 'ocv-filter-thumb';
    wrap.style.position = 'relative';
    wrap.setAttribute('data-filter', f.id);
    wrap.onclick = function() { OCV_CROP.setFilter(f.id); };

    if (f.id === 'magic') {
      var badge = document.createElement('span');
      badge.className = 'ocv-best-badge';
      badge.style.cssText = 'position:absolute;top:-12px;left:50%;transform:translateX(-50%);background:linear-gradient(135deg, #16a34a 0%, #15803d 100%);color:#fff;font-size:0.62rem;font-weight:800;padding:2px 7px;border-radius:10px;box-shadow:0 3px 8px rgba(0,0,0,0.6);z-index:99;letter-spacing:0.4px;white-space:nowrap;border:1px solid rgba(255,255,255,0.4);';
      badge.innerHTML = '⭐ BEST';
      wrap.style.position = 'relative';
      wrap.style.overflow = 'visible';
      wrap.appendChild(badge);
    }

    var cvs = document.createElement('canvas');
    cvs.width = thumbW;
    cvs.height = thumbH;
    cvs.style.cssText = 'width:' + thumbW + 'px;height:' + thumbH + 'px;border-radius:6px;display:block;';

    var label = document.createElement('div');
    label.className = 'ocv-filter-label';
    label.textContent = (f.id === 'magic') ? 'HD QUALITY' : f.label;
    if (f.id === 'magic') {
      label.style.color = '#22c55e';
      label.style.fontWeight = '800';
    }

    wrap.appendChild(cvs);
    wrap.appendChild(label);
    bar.appendChild(wrap);
  });
}

function renderFilterThumbnails() {
  if (!sourceImage) return;
  var thumbW = 56, thumbH = 72;
  var thumbs = document.querySelectorAll('.ocv-filter-thumb canvas');
  thumbs.forEach(function(cvs) {
    var fId = cvs.parentElement.getAttribute('data-filter');
    var ctx = cvs.getContext('2d');
    var iw = sourceImage.width, ih = sourceImage.height;
    var scale = Math.min(thumbW / iw, thumbH / ih);
    var dw = iw * scale, dh = ih * scale;
    var dx = (thumbW - dw) / 2, dy = (thumbH - dh) / 2;
    ctx.clearRect(0, 0, thumbW, thumbH);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, thumbW, thumbH);
    ctx.drawImage(sourceImage, dx, dy, dw, dh);
    if (fId !== 'original') {
      applyFilter(ctx, thumbW, thumbH, fId);
    }
  });
  updateFilterSelection();
}

function updateFilterSelection() {
  var thumbs = document.querySelectorAll('.ocv-filter-thumb');
  thumbs.forEach(function(el) {
    if (el.getAttribute('data-filter') === selectedFilter) {
      el.classList.add('active');
      if (selectedFilter === 'magic') {
        el.style.border = '2px solid #16a34a';
        el.style.boxShadow = '0 0 10px rgba(22,163,74,0.4)';
      }
    } else {
      el.classList.remove('active');
      el.style.border = 'none';
      el.style.boxShadow = 'none';
    }
  });
}

var eventsSetup = false;
function setupEvents() {
  if (eventsSetup) return;
  eventsSetup = true;
  var ce = document.getElementById('ocvCropCanvas');
  if (!ce) return;

  ce.addEventListener('mousedown', onPointerDown);
  ce.addEventListener('mousemove', onPointerMove);
  ce.addEventListener('mouseup', onPointerUp);
  ce.addEventListener('mouseleave', onPointerUp);
  ce.addEventListener('touchstart', onTouchStart, { passive: false });
  ce.addEventListener('touchmove', onTouchMove, { passive: false });
  ce.addEventListener('touchend', onTouchEnd, { passive: false });
  ce.addEventListener('wheel', onWheel, { passive: false });
}

var pointerState = { dragging: false, handleType: '', handleIdx: -1, moving: false, startX: 0, startY: 0, startCorners: [] };

function onPointerDown(e) {
  if (!canvasEl || corners.length !== 4) return;
  var pos = getCanvasPos(e);
  var handle = getHandleAt(pos);

  if (handle) {
    pushCornerHistory();
    pointerState.dragging = true;
    pointerState.handleType = handle.type;
    pointerState.handleIdx = handle.index;
    pointerState.startX = pos.x;
    pointerState.startY = pos.y;
    pointerState.startCorners = corners.map(function(c) { return {x:c.x, y:c.y}; });
    return;
  }
}

// ---------- Magnifying Loupe (Lens) Manager ----------
var loupeEl = null;
var loupeCtx = null;
var loupeActive = false;

function ensureLoupeElement() {
  if (loupeEl) return;
  loupeEl = document.createElement('div');
  loupeEl.id = 'ocvLoupe';
  loupeEl.style.cssText = 'position:fixed;width:110px;height:110px;border-radius:50%;border:3px solid #ffffff;box-shadow:0 6px 20px rgba(0,0,0,0.45),0 0 0 2px #2563eb;overflow:hidden;pointer-events:none;z-index:9999999;display:none;opacity:0;transition:opacity 0.18s ease;background:#000;box-sizing:border-box;';
  
  var cvs = document.createElement('canvas');
  cvs.id = 'ocvLoupeCanvas';
  cvs.width = 110;
  cvs.height = 110;
  cvs.style.cssText = 'display:block;width:100%;height:100%;border-radius:50%;';
  
  var cross = document.createElement('div');
  cross.style.cssText = 'position:absolute;top:50%;left:50%;width:16px;height:16px;transform:translate(-50%,-50%);pointer-events:none;';
  cross.innerHTML = '<div style="position:absolute;top:7px;left:0;right:0;height:2px;background:#2563eb;box-shadow:0 0 2px #fff;"></div>' +
                    '<div style="position:absolute;left:7px;top:0;bottom:0;width:2px;background:#2563eb;box-shadow:0 0 2px #fff;"></div>';
  
  loupeEl.appendChild(cvs);
  loupeEl.appendChild(cross);
  document.body.appendChild(loupeEl);
  loupeCtx = cvs.getContext('2d');
}

function updateLoupe(targetPos, clientX, clientY) {
  if (!canvasEl || !sourceImage || !targetPos) { hideLoupe(); return; }
  ensureLoupeElement();

  var lSize = 110;
  var zoomFactor = 4; // 4x magnification

  // 1. Smart edge detection position relative to touch/cursor
  var lLeft = clientX - lSize / 2;
  var lTop = clientY - lSize - 20; // 20px above touch
  if (lTop < 10) {
    lTop = clientY + 30; // flip below if near top screen edge
  }
  lLeft = Math.max(10, Math.min(window.innerWidth - lSize - 10, lLeft));
  lTop = Math.max(10, Math.min(window.innerHeight - lSize - 10, lTop));

  loupeEl.style.left = lLeft + 'px';
  loupeEl.style.top = lTop + 'px';

  if (!loupeActive) {
    loupeActive = true;
    loupeEl.style.display = 'block';
    void loupeEl.offsetWidth;
    loupeEl.style.opacity = '1';
  }

  // 2. Render 4x zoomed image onto loupeCtx
  var lCtx = loupeCtx;
  lCtx.clearRect(0, 0, lSize, lSize);
  lCtx.save();
  lCtx.imageSmoothingQuality = 'high';
  lCtx.imageSmoothingEnabled = true;

  lCtx.beginPath();
  lCtx.arc(lSize / 2, lSize / 2, lSize / 2, 0, Math.PI * 2);
  lCtx.clip();

  var imgPt = canvasToImage(targetPos.x, targetPos.y);
  var cropW = (lSize / zoomFactor) / displayScale;
  var cropH = (lSize / zoomFactor) / displayScale;

  var sx = imgPt.x - cropW / 2;
  var sy = imgPt.y - cropH / 2;

  var drawImg = sourceImage;
  lCtx.drawImage(drawImg, sx, sy, cropW, cropH, 0, 0, lSize, lSize);

  // 3. Overlay zoomed purple crop border inside loupe
  var zoomOffsetX = lSize / 2 - targetPos.x * zoomFactor;
  var zoomOffsetY = lSize / 2 - targetPos.y * zoomFactor;

  lCtx.strokeStyle = '#2563eb';
  lCtx.lineWidth = 2.5;
  lCtx.beginPath();
  for (var i = 0; i < corners.length; i++) {
    var cx = corners[i].x * zoomFactor + zoomOffsetX;
    var cy = corners[i].y * zoomFactor + zoomOffsetY;
    if (i === 0) lCtx.moveTo(cx, cy);
    else lCtx.lineTo(cx, cy);
  }
  lCtx.closePath();
  lCtx.stroke();

  // White & blue target handle dot
  var handleX = targetPos.x * zoomFactor + zoomOffsetX;
  var handleY = targetPos.y * zoomFactor + zoomOffsetY;
  lCtx.beginPath();
  lCtx.arc(handleX, handleY, 7, 0, Math.PI * 2);
  lCtx.fillStyle = 'rgba(37, 99, 235, 0.85)';
  lCtx.fill();
  lCtx.strokeStyle = '#ffffff';
  lCtx.lineWidth = 2.5;
  lCtx.stroke();

  lCtx.restore();
}

function hideLoupe() {
  if (!loupeEl || !loupeActive) return;
  loupeActive = false;
  loupeEl.style.opacity = '0';
  setTimeout(function() {
    if (!loupeActive && loupeEl) {
      loupeEl.style.display = 'none';
    }
  }, 180);
}

function onPointerMove(e) {
  if (!canvasEl || corners.length !== 4) return;
  var pos = getCanvasPos(e);
  var w = canvasEl.width, h = canvasEl.height;

  if (pointerState.dragging) {
    var dx = pos.x - pointerState.startX;
    var dy = pos.y - pointerState.startY;
    var activePos = pos;

    var minX = displayOffsetX, maxX = displayOffsetX + displayW;
    var minY = displayOffsetY, maxY = displayOffsetY + displayH;

    if (pointerState.handleType === 'corner') {
      var idx = pointerState.handleIdx;
      corners[idx] = {
        x: clamp(pointerState.startCorners[idx].x + dx, minX, maxX),
        y: clamp(pointerState.startCorners[idx].y + dy, minY, maxY)
      };
      activePos = corners[idx];
    } else if (pointerState.handleType === 'mid') {
      var mi = pointerState.handleIdx;
      var ci = mi;
      var cj = (mi + 1) % 4;
      corners[ci] = {
        x: clamp(pointerState.startCorners[ci].x + dx, minX, maxX),
        y: clamp(pointerState.startCorners[ci].y + dy, minY, maxY)
      };
      corners[cj] = {
        x: clamp(pointerState.startCorners[cj].x + dx, minX, maxX),
        y: clamp(pointerState.startCorners[cj].y + dy, minY, maxY)
      };
      activePos = { x: (corners[ci].x + corners[cj].x) / 2, y: (corners[ci].y + corners[cj].y) / 2 };
    }
    renderCrop();
    updateLoupe(activePos, e.clientX, e.clientY);
    return;
  }

  var h2 = getHandleAt(pos);
  canvasEl.style.cursor = h2 ? 'grab' : 'default';
}

function onPointerUp(e) {
  hideLoupe();
  if (pointerState.dragging && corners.length === 4 && snapEnabled) {
    var edgeData = getEdgeData(canvasEl);
    var minSX = displayOffsetX, maxSX = displayOffsetX + displayW;
    var minSY = displayOffsetY, maxSY = displayOffsetY + displayH;
    if (pointerState.handleType === 'corner') {
      var snapped = snapToEdge(corners[pointerState.handleIdx], edgeData, canvasEl.width, canvasEl.height);
      corners[pointerState.handleIdx] = { x: clamp(snapped.x, minSX, maxSX), y: clamp(snapped.y, minSY, maxSY) };
    } else if (pointerState.handleType === 'mid') {
      var mi = pointerState.handleIdx;
      var s1 = snapToEdge(corners[mi], edgeData, canvasEl.width, canvasEl.height);
      var s2 = snapToEdge(corners[(mi + 1) % 4], edgeData, canvasEl.width, canvasEl.height);
      corners[mi] = { x: clamp(s1.x, minSX, maxSX), y: clamp(s1.y, minSY, maxSY) };
      corners[(mi + 1) % 4] = { x: clamp(s2.x, minSX, maxSX), y: clamp(s2.y, minSY, maxSY) };
    }
    renderCrop();
  }
  pointerState.dragging = false;
  pointerState.moving = false;
}

// Touch events with pinch-to-zoom
var touchState = { dragging: false, handleType: '', handleIdx: -1, moving: false, pinching: false, lastDist: 0, startPanX: 0, startPanY: 0, startZoom: 1, startX: 0, startY: 0, startCorners: [] };

function onTouchStart(e) {
  e.preventDefault();
  if (!canvasEl || corners.length !== 4) return;

  if (e.touches.length === 2) {
    hideLoupe();
    touchState.pinching = true;
    touchState.lastDist = hypot(e.touches[0], e.touches[1]);
    touchState.startPanX = panX;
    touchState.startPanY = panY;
    touchState.startZoom = zoomLevel;
    return;
  }

  if (e.touches.length === 1) {
    var pos = getTouchPos(e);
    var handle = getHandleAt(pos);

    if (handle) {
      pushCornerHistory();
      touchState.dragging = true;
      touchState.handleType = handle.type;
      touchState.handleIdx = handle.index;
      touchState.startX = pos.x;
      touchState.startY = pos.y;
      touchState.startCorners = corners.map(function(c) { return {x:c.x, y:c.y}; });
      return;
    }
  }
}

function onTouchMove(e) {
  e.preventDefault();
  if (!canvasEl || corners.length !== 4) return;
  var w = canvasEl.width, h = canvasEl.height;

  if (touchState.pinching && e.touches.length === 2) {
    hideLoupe();
    var dist = hypot(e.touches[0], e.touches[1]);
    var scale = dist / touchState.lastDist;
    zoomLevel = clamp(touchState.startZoom * scale, 0.5, 5);
    var cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
    var cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
    var rect = canvasEl.getBoundingClientRect();
    var dpr = canvasEl.width / rect.width;
    panX = cx * dpr - (rect.left * dpr) - (canvasEl.width / 2 * zoomLevel) + (canvasEl.width / 2) * (1 - zoomLevel);
    renderCrop();
    return;
  }

  if (touchState.dragging && e.touches.length === 1) {
    var pos = getTouchPos(e);
    var dx = pos.x - touchState.startX;
    var dy = pos.y - touchState.startY;
    var touchClientX = e.touches[0].clientX;
    var touchClientY = e.touches[0].clientY;
    var activePos = pos;

    var minTX = displayOffsetX, maxTX = displayOffsetX + displayW;
    var minTY = displayOffsetY, maxTY = displayOffsetY + displayH;

    if (touchState.handleType === 'corner') {
      var idx = touchState.handleIdx;
      corners[idx] = {
        x: clamp(touchState.startCorners[idx].x + dx, minTX, maxTX),
        y: clamp(touchState.startCorners[idx].y + dy, minTY, maxTY)
      };
      activePos = corners[idx];
    } else if (touchState.handleType === 'mid') {
      var mi = touchState.handleIdx;
      corners[mi] = {
        x: clamp(touchState.startCorners[mi].x + dx, minTX, maxTX),
        y: clamp(touchState.startCorners[mi].y + dy, minTY, maxTY)
      };
      corners[(mi + 1) % 4] = {
        x: clamp(touchState.startCorners[(mi + 1) % 4].x + dx, minTX, maxTX),
        y: clamp(touchState.startCorners[(mi + 1) % 4].y + dy, minTY, maxTY)
      };
      activePos = { x: (corners[mi].x + corners[(mi + 1) % 4].x) / 2, y: (corners[mi].y + corners[(mi + 1) % 4].y) / 2 };
    }
    renderCrop();
    updateLoupe(activePos, touchClientX, touchClientY);
    return;
  }
}

function onTouchEnd(e) {
  e.preventDefault();
  hideLoupe();
  if (touchState.dragging && corners.length === 4) {
    var edgeData = getEdgeData(canvasEl);
    var minTSX = displayOffsetX, maxTSX = displayOffsetX + displayW;
    var minTSY = displayOffsetY, maxTSY = displayOffsetY + displayH;
    if (touchState.handleType === 'corner') {
      var snapped = snapToEdge(corners[touchState.handleIdx], edgeData, canvasEl.width, canvasEl.height);
      corners[touchState.handleIdx] = { x: clamp(snapped.x, minTSX, maxTSX), y: clamp(snapped.y, minTSY, maxTSY) };
    } else if (touchState.handleType === 'mid') {
      var mi = touchState.handleIdx;
      var ts1 = snapToEdge(corners[mi], edgeData, canvasEl.width, canvasEl.height);
      var ts2 = snapToEdge(corners[(mi + 1) % 4], edgeData, canvasEl.width, canvasEl.height);
      corners[mi] = { x: clamp(ts1.x, minTSX, maxTSX), y: clamp(ts1.y, minTSY, maxTSY) };
      corners[(mi + 1) % 4] = { x: clamp(ts2.x, minTSX, maxTSX), y: clamp(ts2.y, minTSY, maxTSY) };
    }
    renderCrop();
  }
  touchState.dragging = false;
  touchState.moving = false;
  touchState.pinching = false;
}

function onWheel(e) {
  e.preventDefault();
  var delta = e.deltaY > 0 ? -0.1 : 0.1;
  zoomLevel = clamp(zoomLevel + delta, 0.5, 5);

  // Zoom toward mouse position
  var rect = canvasEl.getBoundingClientRect();
  var dpr = canvasEl.width / rect.width;
  var mx = (e.clientX - rect.left) * dpr;
  var my = (e.clientY - rect.top) * dpr;
  panX = mx - (mx - panX) * (zoomLevel / (zoomLevel - delta));

  renderCrop();
}

function hypot(t1, t2) {
  var dx = t1.clientX - t2.clientX;
  var dy = t1.clientY - t2.clientY;
  return Math.sqrt(dx*dx + dy*dy);
}

// ---------- Direct crop (instant crop + auto HD without extra popups) ----------
function canvasToBlobAsync(canvas, mimeType, quality) {
  return new Promise(function(resolve) {
    try {
      canvas.toBlob(function(blob) { resolve(blob || null); }, mimeType, quality);
    } catch (e) {
      resolve(null);
    }
  });
}

function cropDirect() {
  if (!sourceImage || !currentCallback || corners.length !== 4) return;

  var cropBtn = document.getElementById('ocvCropBtn');
  if (cropBtn) {
    cropBtn.disabled = true;
    cropBtn.innerHTML = '✂️ Cropping...';
  }

  var imgW = sourceImage.width, imgH = sourceImage.height;

  // Convert canvas-space corners to original image space and clamp safely inside bounds
  var origCorners = corners.map(function(c) {
    var pt = canvasToImage(c.x, c.y);
    return {
      x: clamp(pt.x, 0, Math.max(0, imgW - 1)),
      y: clamp(pt.y, 0, Math.max(0, imgH - 1))
    };
  });

  // Calculate output dimensions in original image space
  var cw = Math.max(distance(origCorners[0], origCorners[1]), distance(origCorners[3], origCorners[2]));
  var ch = Math.max(distance(origCorners[0], origCorners[3]), distance(origCorners[1], origCorners[2]));
  if (cw < 10 || ch < 10) {
    if (cropBtn) { cropBtn.disabled = false; cropBtn.innerHTML = '✓ Crop &amp; Done'; }
    return;
  }

  var outW = Math.round(cw), outH = Math.round(ch);
  if (isIdCopyMode) {
    if (cw >= ch) {
      outW = 2031;
      outH = 1275;
    } else {
      outW = 1275;
      outH = 2031;
    }
  } else {
    // Cap max dimension at 1800px so mobile warp + JPEG export finishes in <300ms with crisp 200+ DPI print quality
    var maxCropDim = 1800;
    if (outW > maxCropDim || outH > maxCropDim) {
      if (outW >= outH) {
        outH = Math.max(10, Math.round(outH * maxCropDim / outW));
        outW = maxCropDim;
      } else {
        outW = Math.max(10, Math.round(outW * maxCropDim / outH));
        outH = maxCropDim;
      }
    }
  }

  // Defer 16ms so the "Cropping..." button state paints immediately on mobile
  setTimeout(async function() {
    try {
      // Get original image pixel data
      var tempCanvas = document.createElement('canvas');
      tempCanvas.width = imgW;
      tempCanvas.height = imgH;
      var tempCtx = tempCanvas.getContext('2d');
      tempCtx.drawImage(sourceImage, 0, 0);
      var srcData = tempCtx.getImageData(0, 0, imgW, imgH).data;

      // Apply perspective correction strictly inside selected green corners
      var fullData = applyPerspective(srcData, imgW, imgH, origCorners, outW, outH);

      // Clean cropped canvas (NO filter applied yet)
      var finalCanvas = document.createElement('canvas');
      finalCanvas.width = outW;
      finalCanvas.height = outH;
      var fCtx = finalCanvas.getContext('2d');
      fCtx.imageSmoothingQuality = 'high';

      var imageData = fCtx.createImageData(outW, outH);
      imageData.data.set(fullData);
      fCtx.putImageData(imageData, 0, 0);

      var baseName = 'cropped_' + Date.now();
      if (_originalFileRef && _originalFileRef.name) {
        var lastDot = _originalFileRef.name.lastIndexOf('.');
        var cleanRaw = (lastDot !== -1) ? _originalFileRef.name.substring(0, lastDot) : _originalFileRef.name;
        cleanRaw = cleanRaw.replace(/^(cropped_)+/, '');
        baseName = 'cropped_' + cleanRaw;
      }

      if (isIdCopyMode) {
        // ID Copy mode: generate BOTH clean Original PNG and Magic Color PNG so A4 Preview can toggle live!
        var idMagicCanvas = document.createElement('canvas');
        idMagicCanvas.width = outW;
        idMagicCanvas.height = outH;
        var idMCtx = idMagicCanvas.getContext('2d');
        idMCtx.imageSmoothingQuality = 'high';
        idMCtx.drawImage(finalCanvas, 0, 0);
        applyFilter(idMCtx, outW, outH, 'magic');

        var idOrigPromise = canvasToBlobAsync(finalCanvas, 'image/png');
        var idMagicPromise = canvasToBlobAsync(idMagicCanvas, 'image/png');
        var idResults = await Promise.all([idOrigPromise, idMagicPromise]);
        var idOrigBlob = idResults[0] || idResults[1];
        var idMagicBlob = idResults[1] || idResults[0];
        if (!idOrigBlob) throw new Error('Failed to encode cropped ID image');

        var idOrigFile = new File([idOrigBlob], baseName + '.png', { type: 'image/png' });
        var idMagicFile = new File([idMagicBlob], baseName + '_magic.png', { type: 'image/png' });
        idMagicFile.isMagicEnhanced = true;

        var cbId = currentCallback;
        closeModal();
        cbId(idOrigFile, 'magic', idMagicFile);
        return;
      }

      // Standard Document mode: build BOTH clean cropped Original AND cropped HD QUALITY (Magic Color)
      var magicDim = 1400;
      var mw = outW, mh = outH;
      if (mw > magicDim || mh > magicDim) {
        if (mw >= mh) { mh = Math.max(10, Math.round(mh * magicDim / mw)); mw = magicDim; }
        else { mw = Math.max(10, Math.round(mw * magicDim / mh)); mh = magicDim; }
      }
      var magicCanvas = document.createElement('canvas');
      magicCanvas.width = mw;
      magicCanvas.height = mh;
      var mCtx = magicCanvas.getContext('2d');
      mCtx.imageSmoothingQuality = 'high';
      mCtx.drawImage(finalCanvas, 0, 0, mw, mh);
      applyFilter(mCtx, mw, mh, 'magic');

      var origPromise = canvasToBlobAsync(finalCanvas, 'image/jpeg', 0.96);
      var magicPromise = canvasToBlobAsync(magicCanvas, 'image/jpeg', 0.96);
      var results = await Promise.all([origPromise, magicPromise]);
      var origBlob = results[0] || results[1];
      var magicBlob = results[1] || results[0];
      if (!origBlob) throw new Error('Failed to encode cropped image');

      var origFile = new File([origBlob], baseName + '.jpg', { type: 'image/jpeg' });
      var magicFile = new File([magicBlob], baseName + '_hd.jpg', { type: 'image/jpeg' });
      magicFile.isMagicEnhanced = true;

      var cbStd = currentCallback;
      cbStd(origFile, 'magic', magicFile);
      closeModal();
    } catch (err) {
      console.error('[OCV] cropDirect error:', err);
      if (cropBtn) {
        cropBtn.disabled = false;
        cropBtn.innerHTML = '✓ Crop &amp; Done';
      }
    }
  }, 16);
}

// ---------- Refresh preview when filter changes ----------
function refreshPreview() {
  if (!previewCanvas || !previewCanvas._unfilteredData) return;
  var previewModal = document.getElementById('ocvPreviewModal');
  if (!previewModal || previewModal.style.display === 'none') return;

  var w = previewCanvas.width, h = previewCanvas.height;
  if (w === 0 || h === 0) return;

  var pCtx = previewCanvas.getContext('2d');

  // Restore unfiltered data
  var imageData = pCtx.createImageData(w, h);
  imageData.data.set(previewCanvas._unfilteredData);
  pCtx.putImageData(imageData, 0, 0);

  // Re-apply current filter
  applyFilter(pCtx, w, h, selectedFilter);
}

// ---------- Public API ----------
return {
  loadOpenCV: loadOpenCV,

  openModal: function(image, idCopy, callback, originalFile) {
    openModal(image, idCopy, callback, originalFile);
  },

  setFilter: function(mode) {
    selectedFilter = mode;
    filteredFilter = null; // invalidate cache
    filteredCanvas = null;
    updateFilterSelection();
    renderCrop();
  },

  autoDetect: function(isInitial) {
    if (!sourceImage) return;
    if (!isInitial) pushCornerHistory();
    setCropToolUI('auto');
    var myToken = ++detectToken;
    var loadingEl = document.getElementById('ocvLoading');
    var loadingTxt = document.getElementById('ocvLoadingText');
    if (loadingEl) loadingEl.classList.add('detecting');
    if (loadingTxt) loadingTxt.textContent = 'Detecting...';
    detectCorners(function(detected) {
      if (detected && detected.length === 4 && (isInitial || !initialDetectedCorners)) {
        initialDetectedCorners = detected.map(function(c) { return { x: c.x, y: c.y }; });
      }
      if (myToken !== detectToken) return;
      if (detected && detected.length === 4) {
        corners = detected;
        renderCrop();
      }
      if (loadingEl) loadingEl.classList.remove('detecting');
      if (loadingTxt) loadingTxt.textContent = 'Auto Detected';
    });
  },

  noCrop: function() {
    if (!canvasEl || !sourceImage) return;
    detectToken++;
    pushCornerHistory();
    setCropToolUI('original');
    var loadingEl = document.getElementById('ocvLoading');
    var loadingTxt = document.getElementById('ocvLoadingText');
    if (loadingEl) loadingEl.classList.remove('detecting');
    if (loadingTxt) loadingTxt.textContent = 'Original Full';
    var iw = sourceImage.naturalWidth || sourceImage.width || 800;
    var ih = sourceImage.naturalHeight || sourceImage.height || 600;
    corners = [
      imageToCanvas(0, 0),
      imageToCanvas(iw, 0),
      imageToCanvas(iw, ih),
      imageToCanvas(0, ih)
    ];
    renderCrop();
  },

  undo: function() {
    if (cornerHistory.length === 0) return;
    detectToken++;
    corners = cornerHistory.pop();
    updateUndoBtnUI();
    renderCrop();
  },

  resetCrop: function() {
    if (!canvasEl || !sourceImage) return;
    detectToken++;
    pushCornerHistory();
    zoomLevel = 1;
    panX = 0;
    panY = 0;
    var loadingEl = document.getElementById('ocvLoading');
    var loadingTxt = document.getElementById('ocvLoadingText');
    if (loadingEl) loadingEl.classList.remove('detecting');
    if (initialDetectedCorners && initialDetectedCorners.length === 4) {
      corners = initialDetectedCorners.map(function(c) { return { x: c.x, y: c.y }; });
      setCropToolUI('auto');
      if (loadingTxt) loadingTxt.textContent = 'Auto Detected';
    } else {
      var iw = sourceImage.naturalWidth || sourceImage.width || 800;
      var ih = sourceImage.naturalHeight || sourceImage.height || 600;
      corners = [
        imageToCanvas(0, 0),
        imageToCanvas(iw, 0),
        imageToCanvas(iw, ih),
        imageToCanvas(0, ih)
      ];
      setCropToolUI('original');
      if (loadingTxt) loadingTxt.textContent = 'Original Full';
    }
    renderCrop();
  },

  toggleSnap: function() {
    snapEnabled = !snapEnabled;
    var btn = document.getElementById('ocvSnapBtn');
    if (btn) btn.textContent = 'Snap: ' + (snapEnabled ? 'ON' : 'OFF');
  },

  rotate: function(deg) {
    if (!sourceImage || !canvasEl) return;
    hasRotated = true;
    if (previewCanvas) previewCanvas._originalFile = null;
    var tempC = document.createElement('canvas');
    if (Math.abs(deg) % 180 !== 0) {
      tempC.width = sourceImage.height;
      tempC.height = sourceImage.width;
    } else {
      tempC.width = sourceImage.width;
      tempC.height = sourceImage.height;
    }
    var tCtx = tempC.getContext('2d');
    tCtx.translate(tempC.width / 2, tempC.height / 2);
    tCtx.rotate(deg * Math.PI / 180);
    tCtx.drawImage(sourceImage, -sourceImage.width / 2, -sourceImage.height / 2);

    var rotImg = new Image();
    rotImg.onload = function() {
      sourceImage = rotImg;
      filteredFilter = null;
      filteredCanvas = null;

      var isMobileView = (window.innerWidth || 400) < 600;
      var handlePad = 18;
      var cardWidth = isMobileView ? (window.innerWidth || 400) : Math.min(540, window.innerWidth * 0.94);
      var availW = Math.max(200, cardWidth - (isMobileView ? 36 : 56) - handlePad * 2);
      var uiChromeH = isMobileView ? 268 : 316;
      var availH = Math.max(180, window.innerHeight - uiChromeH - handlePad * 2);
      var maxW = Math.min(availW, 460);
      var maxH = Math.min(availH, window.innerHeight * (isMobileView ? 0.68 : 0.62) - handlePad * 2);
      var iw = sourceImage.width, ih = sourceImage.height;
      var dispW = iw, dispH = ih;
      if (dispW > maxW) { dispH = dispH * maxW / dispW; dispW = maxW; }
      if (dispH > maxH) { dispW = dispW * maxH / dispH; dispH = maxH; }
      dispW = Math.max(160, Math.round(dispW));
      dispH = Math.max(130, Math.round(dispH));
      var dpr = window.devicePixelRatio || 1;
      var canvasCssW = dispW + handlePad * 2;
      var canvasCssH = dispH + handlePad * 2;
      canvasEl._handlePad = handlePad * dpr;
      canvasEl.width = Math.round(canvasCssW * dpr);
      canvasEl.height = Math.round(canvasCssH * dpr);
      canvasEl.style.width = canvasCssW + 'px';
      canvasEl.style.height = canvasCssH + 'px';

      if (containerEl) {
        containerEl.style.width = canvasCssW + 'px';
        containerEl.style.height = canvasCssH + 'px';
      }

      computeDisplayParams();

      cornerHistory = [];
      initialDetectedCorners = null;
      updateUndoBtnUI();
      setCropToolUI('original');

      corners = [
        imageToCanvas(0, 0),
        imageToCanvas(iw, 0),
        imageToCanvas(iw, ih),
        imageToCanvas(0, ih)
      ];

      renderCrop();
      renderFilterThumbnails();
    };
    rotImg.src = tempC.toDataURL();
  },

  cropDirect: function() {
    cropDirect();
  },

  showPreview: function() {
    cropDirect();
  },

  commitCrop: function() {
    commitCropResult();
  },

  cancel: function() {
    if (currentCallback) currentCallback(null, null);
    closeModal();
  },

  zoomIn: function() {
    zoomLevel = clamp(zoomLevel + 0.2, 0.5, 5);
    renderCrop();
  },

  zoomOut: function() {
    zoomLevel = clamp(zoomLevel - 0.2, 0.5, 5);
    renderCrop();
  },

  resetView: function() {
    zoomLevel = 1;
    panX = 0;
    panY = 0;
    renderCrop();
  },

  // For integration with existing code
  getState: function() {
    return { corners: corners, filter: selectedFilter, zoom: zoomLevel, panX: panX, panY: panY };
  }
};

})();

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const qrcode = require('qrcode');
const { exec, spawn, execFile } = require('child_process');
const { promisify } = require('util');
const pdfParse = require('pdf-parse');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const https = require('https');
const zlib = require('zlib');
const db = require('./db');
const tracker = require('./printer-tracker');
const combiner = require('./print-batch-combiner');
const idDetector = require('./id-card-detector');
const sigVerifier = require('./pdf-signature-verifier');
const heicHelper = require('./heic-helper');

async function prepareVerifiedPdfPathServer(pdfPath, prefixTag) {
  const safeTag = String(prefixTag || 'job').replace(/[^a-zA-Z0-9_-]/g, '');
  const destPath = path.join(__dirname, 'uploads', `sigverified_${safeTag}_${Date.now()}.pdf`);
  try {
    const res = await sigVerifier.createVerifiedPrintablePdf(pdfPath, destPath);
    if (res && res.signed) {
      console.log(`[SIG-VERIFY] ${safeTag} signed=${res.signed} verified=${res.verified} reason=${res.reason || ''} signer=${res.signerName || ''} cleanedWidgets=${res.modifiedCount || 0}`);
    }
    if (res && res.verified && res.modifiedVisual && res.printablePath && res.printablePath !== pdfPath) {
      return { path: res.printablePath, tempVerifiedPath: res.printablePath, verification: res };
    }
    return { path: pdfPath, tempVerifiedPath: null, verification: res };
  } catch (e) {
    console.error(`[SIG-VERIFY] Warning for ${safeTag}:`, e.message);
    return { path: pdfPath, tempVerifiedPath: null, verification: null };
  }
}

const SUMATRA = path.join(__dirname, 'node_modules', 'pdf-to-printer', 'dist', 'SumatraPDF-3.4.6-32.exe');

let cachedPrinters = null;
let lastPrinterCheck = 0;

function getPrintersHidden() {
  const now = Date.now();
  if (cachedPrinters && (now - lastPrinterCheck < 300000)) {
    return Promise.resolve(cachedPrinters);
  }
  return new Promise((resolve) => {
    const args = [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-Command', 'Get-CimInstance Win32_Printer -Property DeviceID,Name,PrinterPaperNames | ForEach-Object { $_.Name }'
    ];
    execFile('powershell.exe', args, { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      if (err || !stdout) return resolve(cachedPrinters || []);
      const names = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      cachedPrinters = names.map(n => ({ name: n }));
      lastPrinterCheck = Date.now();
      resolve(cachedPrinters);
    });
  });
}

function runPsScript(psFile, params) {
  return new Promise((resolve, reject) => {
    const args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', psFile];
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        args.push('-' + k, String(v));
      });
    }
    execFile('powershell.exe', args, { windowsHide: true, timeout: 60000 }, (err, stdout, stderr) => {
      if (err) reject(err); else resolve({ stdout, stderr });
    });
  });
}

function sanitizePageRange(rangeStr) {
  if (!rangeStr || rangeStr === 'all') return 'all';
  let cleaned = String(rangeStr).replace(/[^0-9,-]/g, '').trim();
  cleaned = cleaned.replace(/^[,|-]+|[,|-]+$/g, '');
  return cleaned || 'all';
}

function printSinglePdfPage(filePath, opts) {
  return new Promise((resolve, reject) => {
    const sumatraArgs = [
      '-print-to', opts.printer,
      '-silent',
      '-exit-on-print'
    ];
    const settings = ['fit']; // Always fit page content to paper printable area (prevents blank/clipped pages)

    if (opts.side === 'duplex') {
      settings.push('duplexlong');
    } else {
      settings.push('simplex');
    }

    if (opts.monochrome) settings.push('monochrome');
    if (opts.orientation === 'landscape') {
      settings.push('landscape');
    } else if (opts.orientation === 'portrait') {
      settings.push('portrait');
    }

    const cleanRange = sanitizePageRange(opts.pages);
    if (cleanRange && cleanRange !== 'all') settings.push(cleanRange);

    const pps = parseInt(opts.pagesPerSheet) || 1;
    if (pps === 2) {
      settings.push('2-up');
    } else if (pps === 4) {
      settings.push('4-up');
    }

    if (settings.length) sumatraArgs.push('-print-settings', settings.join(','));
    sumatraArgs.push(filePath);

    console.log('[PRINT] SumatraPDF args:', sumatraArgs.join(' '));
    const child = spawn(SUMATRA, sumatraArgs, { windowsHide: true, detached: false });
    child.on('close', (code) => { resolve(code); });
    child.on('error', reject);
  });
}

async function printPdfSilent(filePath, opts) {
  const copyCount = Math.max(1, parseInt(opts.copies) || 1);
  console.log(`[PRINT] Printing PDF: ${filePath} | Total requested copies: ${copyCount}`);
  for (let i = 0; i < copyCount; i++) {
    console.log(`[PRINT] Printing set ${i + 1} of ${copyCount}...`);
    await printSinglePdfPage(filePath, opts);
  }
}

function execP(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err); else resolve({ stdout, stderr });
    });
  });
}

function matchPrinter(pName, targetName) {
  if (!pName || !targetName) return false;
  if (pName === targetName) return true;
  const pLower = pName.toLowerCase();
  const tLower = targetName.toLowerCase();
  if (pLower.includes(tLower) || tLower.includes(pLower)) return true;
  if ((tLower.includes('205i') || tLower.includes('konica')) && (pLower.includes('205i') || pLower.includes('konica'))) return true;
  if (tLower.includes('kyocera') && pLower.includes('kyocera')) return true;
  if ((tLower.includes('epson') || tLower.includes('l6370')) && (pLower.includes('epson') || pLower.includes('l6370'))) return true;
  if ((tLower.includes('hp95224c') || tLower.includes('smart tank')) && (pLower.includes('hp95224c') || pLower.includes('smart tank'))) return true;
  return false;
}

function getActiveBwPrinterName() {
  const BW_PRINTER_DEFAULT = 'Kyocera ECOSYS MA4000x KX';
  const PRINTER_CONFIG = path.join(__dirname, 'printer-config.json');
  if (fs.existsSync(PRINTER_CONFIG)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(PRINTER_CONFIG, 'utf8'));
      if (cfg && cfg.bwPrinter) return cfg.bwPrinter;
    } catch (e) { }
  }
  return BW_PRINTER_DEFAULT;
}

function isKioskPrintPaused() {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('kiosk_print_paused');
    return row ? row.value === '1' : false;
  } catch (e) {
    return false;
  }
}

function setKioskPrintPaused(paused) {
  const val = paused ? '1' : '0';
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('kiosk_print_paused', val);
  return !!paused;
}

function isShopClosed() {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('shop_closed');
    return row ? row.value === '1' : false;
  } catch (e) {
    return false;
  }
}

function setShopClosed(closed) {
  const val = closed ? '1' : '0';
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('shop_closed', val);
  return !!closed;
}

function isOnlineAutoPrintEnabled() {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('razorpay_autoprint_enabled');
    return row ? row.value === '1' : true;
  } catch (e) {
    return true;
  }
}

function setOnlineAutoPrintEnabled(enabled) {
  const val = enabled ? '1' : '0';
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('razorpay_autoprint_enabled', val);
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('autoprint_enabled', val);
  return !!enabled;
}

function resolveOperatorPrinterChoice(printerChoice, defaultType) {
  const override = (printerChoice && printerChoice !== 'auto') ? String(printerChoice).trim() : '';
  const overrideLower = override.toLowerCase();
  let targetType = defaultType === 'color' ? 'color' : 'bw';
  let resolvedPrinter;
  if (overrideLower === 'bw') {
    targetType = 'bw';
    resolvedPrinter = getActiveBwPrinterName();
  } else if (overrideLower === 'kyocera') {
    targetType = 'bw';
    resolvedPrinter = 'Kyocera ECOSYS MA4000x KX';
  } else if (overrideLower === 'konica') {
    targetType = 'bw';
    resolvedPrinter = 'KONICA MINOLTA 205i(36:33:9E)';
  } else if (overrideLower === 'color') {
    targetType = 'color';
    resolvedPrinter = getActiveColorPrinterName();
  } else if (override) {
    targetType = (overrideLower.includes('epson') || overrideLower.includes('color') || overrideLower.includes('l6370') || overrideLower.includes('hp')) ? 'color' : 'bw';
    resolvedPrinter = override;
  } else {
    resolvedPrinter = (targetType === 'color') ? getActiveColorPrinterName() : getActiveBwPrinterName();
  }
  return { targetType, resolvedPrinter };
}

function updatePrinterConfigFile({ bwPrinter, colorPrinter }) {
  const PRINTER_CONFIG = path.join(__dirname, 'printer-config.json');
  let cfg = {};
  if (fs.existsSync(PRINTER_CONFIG)) {
    try { cfg = JSON.parse(fs.readFileSync(PRINTER_CONFIG, 'utf8')); } catch (e) { }
  }
  if (bwPrinter) cfg.bwPrinter = bwPrinter;
  if (colorPrinter) cfg.colorPrinter = colorPrinter;
  fs.writeFileSync(PRINTER_CONFIG, JSON.stringify(cfg, null, 2));
  return cfg;
}

function getActiveColorPrinterName() {
  const COLOR_PRINTER_DEFAULT = 'EPSON L6370 Series';
  const PRINTER_CONFIG = path.join(__dirname, 'printer-config.json');
  if (fs.existsSync(PRINTER_CONFIG)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(PRINTER_CONFIG, 'utf8'));
      if (cfg && cfg.colorPrinter) return cfg.colorPrinter;
    } catch (e) { }
  }
  return COLOR_PRINTER_DEFAULT;
}

async function resolvePrinterName(targetName, isColor) {
  const bwPrinter = getActiveBwPrinterName();
  const colorPrinter = getActiveColorPrinterName();
  const wanted = isColor ? colorPrinter : (targetName || bwPrinter);
  const tName = String(wanted).toLowerCase();

  try {
    const printers = await getPrintersHidden();
    for (const p of printers) {
      if (p && p.name && matchPrinter(p.name, wanted)) return p.name;
    }
  } catch (e) { }

  if (isColor) return colorPrinter;
  if (tName.includes('205i') || tName.includes('konica')) return 'KONICA MINOLTA 205i(36:33:9E)';
  if (tName.includes('kyocera')) return 'Kyocera ECOSYS MA4000x KX';
  if (tName.includes('epson') || tName.includes('l6370')) return colorPrinter;
  if (tName.includes('hp') || tName.includes('smart tank')) return colorPrinter;
  return bwPrinter;
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function getPrinterTimingInfo(printerName, printType, isDuplex, pageCount) {
  const pName = String(printerName || '').toLowerCase();
  const isColor = printType === 'color' || pName.includes('epson') || pName.includes('l6370') || pName.includes('hp') || pName.includes('smart tank');
  if (isColor) {
    const duplex = !!isDuplex;
    return {
      name: getActiveColorPrinterName(),
      displayName: 'Epson L6370 (Duplex)',
      // Standard ISO speed: 9 ppm for single-sided (simplex), 5 ppm for double-sided (duplex)
      ppm: duplex ? 5 : 9,
      firstPrintSec: duplex ? 15.0 : 14.0,
      isBw: false
    };
  }
  const duplex = !!isDuplex;
  if (pName.includes('konica') || pName.includes('205i')) {
    return {
      name: 'KONICA MINOLTA 205i(36:33:9E)',
      displayName: 'Konica Minolta bizhub 205i',
      ppm: duplex ? 15 : 20,
      firstPrintSec: 6.5,
      isBw: true
    };
  }
  // Kyocera ECOSYS MA4000x: 8.5s warmup for 5+ pages, 10s warmup for small orders (< 5 pages)
  const pages = Math.max(1, parseInt(pageCount, 10) || 1);
  const warmupSec = (pages >= 5) ? 8.5 : 10.0;
  return {
    name: 'Kyocera ECOSYS MA4000x KX',
    displayName: 'Kyocera ECOSYS MA4000x',
    ppm: duplex ? 20 : 40,
    firstPrintSec: warmupSec,
    isBw: true
  };
}

function calculateSheetCount(pageCount, printSide, copies) {
  const pages = Math.max(1, parseInt(pageCount, 10) || 1);
  const copyNum = Math.max(1, parseInt(copies, 10) || 1);
  const isDuplex = printSide === 'both';
  const sheetsPerCopy = isDuplex ? Math.ceil(pages / 2) : pages;
  return sheetsPerCopy * copyNum;
}

function checkWindowsPrintJob(printerName) {
  const p = (printerName || '').replace(/'/g, "''");
  const script = `
$p = '${p}';
$jobs = Get-PrintJob -PrinterName $p -ErrorAction SilentlyContinue;
if (-not $jobs) {
    $jobs = Get-CimInstance Win32_PrintJob -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "*$p*" };
}
$act = @($jobs) | Where-Object {
    $s = [string]$_.JobStatus;
    -not ($s -match 'Complete' -or $s -match 'Printed')
};
$first = $act | Select-Object -First 1;
[PSCustomObject]@{
    activeCount = @($act).Count;
    pagesPrinted = if ($first) { [int]$first.PagesPrinted } else { 0 };
    totalPages = if ($first) { [int]$first.TotalPages } else { 0 };
} | ConvertTo-Json -Compress
`;

  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      if (err || !stdout) {
        return resolve({ activeCount: 0, pagesPrinted: 0, totalPages: 0 });
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        resolve(parsed);
      } catch (e) {
        resolve({ activeCount: 0, pagesPrinted: 0, totalPages: 0 });
      }
    });
  });
}

const activePrintingJobsByQueue = { bw: null, color: null }; // queue -> { orderId, batchId, startTime, pagesPrinted, totalPages }
const interCustomerHoldByQueue = { bw: 0, color: 0 }; // queue -> timestamp ms during 15s pickup delay between batches
const batchActiveStartTimes = new Map(); // batchId -> timestamp ms
const recentCompletedBatches = []; // ordered newest-completed first for reliable kiosk pickup announcements

function getQueueKey(printType) {
  return String(printType || '').toLowerCase() === 'color' ? 'color' : 'bw';
}

function getActiveJobForOrders(ordersList) {
  if (!Array.isArray(ordersList) || ordersList.length === 0) return null;
  for (const qKey of ['bw', 'color']) {
    const job = activePrintingJobsByQueue[qKey];
    if (job && ordersList.some(o => o.id === job.orderId || (job.batchId && (o.batch_id || o.id) === job.batchId))) {
      return job;
    }
  }
  return null;
}

function recordCompletedBatchIfDone(order) {
  if (!order) return;
  try {
    const bId = order.batch_id;
    if (bId) {
      const rem = db.prepare(`SELECT COUNT(*) AS cnt FROM orders WHERE batch_id = ? AND (is_printed = 0 OR is_printed IS NULL)`).get(bId);
      if (rem && rem.cnt > 0) return; // Wait until all files in this customer batch finish
    }
    const batchKey = bId || order.id;
    const existingIdx = recentCompletedBatches.findIndex(x => (x.batch_id || x.id) === batchKey);
    if (existingIdx !== -1) recentCompletedBatches.splice(existingIdx, 1);
    recentCompletedBatches.unshift({
      id: order.id,
      batch_id: order.batch_id || null,
      customer_name: order.customer_name || 'Customer',
      file_name: order.file_name,
      print_type: order.print_type,
      copies: order.copies || 1,
      created_at: order.created_at,
      paid_at: order.paid_at,
      completedAt: Date.now()
    });
    if (recentCompletedBatches.length > 10) recentCompletedBatches.length = 10;
  } catch (e) { }
}

function enrichOrderForCustomer(order) {
  if (!order) return order;
  const currentBatchId = order.batch_id || order.id;

  // Retrieve all files belonging to this customer batch
  let batchOrders = [order];
  if (order.batch_id) {
    batchOrders = db.prepare('SELECT * FROM orders WHERE batch_id = ?').all(order.batch_id);
  }

  // Calculate total printable PDF pages and sheets across all files in this customer batch
  let totalBatchPdfPages = 0;
  let totalBatchSheets = 0;
  for (const b of batchOrders) {
    const bCopies = Math.max(1, parseInt(b.copies, 10) || 1);
    const bPages = Math.max(1, parseInt(b.effective_pages || b.page_count, 10) || 1) * bCopies;
    totalBatchPdfPages += bPages;
    totalBatchSheets += calculateSheetCount(b.page_count, b.print_side, bCopies);
  }

  const isColor = order.print_type === 'color';
  const isDuplex = batchOrders.some(b => b.print_side === 'both');
  const targetPrinter = order.printer_name || (isColor ? getActiveColorPrinterName() : getActiveBwPrinterName());
  const printerInfo = getPrinterTimingInfo(targetPrinter, order.print_type, isDuplex, totalBatchPdfPages);

  // Individual file metrics
  const copies = Math.max(1, parseInt(order.copies, 10) || 1);
  const filePdfPages = Math.max(1, parseInt(order.effective_pages || order.page_count, 10) || 1) * copies;
  const fileSheetCount = calculateSheetCount(order.page_count, order.print_side, copies);

  // RULE 1, 3, 6, 8, 9: Estimated printing time is based ONLY on total printable PDF pages of the customer batch and printer PPM
  // Simplex or duplex DOES NOT CHANGE printing time!
  const batchPrintTimeSec = (totalBatchPdfPages / printerInfo.ppm) * 60 + printerInfo.firstPrintSec;

  // Determine queue status and position by distinct customer batches in FIFO order
  let queueStatus = 'pending';
  let ordersAhead = 0;
  let estimatedWaitSec = 0;
  let remainingPrintSec = Math.round(batchPrintTimeSec);

  const allBatchPrinted = batchOrders.every(b => b.is_printed === 1);
  const anyBatchRejected = batchOrders.some(b => b.status === 'rejected');
  const anyBatchPaymentFailed = batchOrders.some(b => b.status === 'payment_failed');

  if (allBatchPrinted) {
    queueStatus = 'ready';
  } else if (anyBatchRejected) {
    queueStatus = 'rejected';
  } else if (anyBatchPaymentFailed) {
    queueStatus = 'payment_failed';
  } else if (order.status === 'pending') {
    queueStatus = 'pending';
  } else if (order.status === 'paid') {
    queueStatus = 'paid';
  } else if (order.status === 'accepted' || batchOrders.some(b => b.status === 'accepted')) {
    // In print queue (FIFO by payment time)
    const isThisOrderColor = (order.print_type === 'color');
    const unprintedOrders = db.prepare(`
      SELECT id, batch_id, page_count, effective_pages, copies, print_side, print_type, printer_name, created_at, paid_at, rowid
      FROM orders
      WHERE status = 'accepted' AND (is_printed = 0 OR is_printed IS NULL)
      ORDER BY COALESCE(paid_at, created_at) ASC, rowid ASC
    `).all();

    // Isolated Queue: B&W orders only queue against B&W orders; Color only against Color
    const sameQueueOrders = unprintedOrders.filter(o => {
      const isOrdColor = (o.print_type === 'color');
      return isThisOrderColor ? isOrdColor : !isOrdColor;
    });

    // Group into distinct batches in strict FIFO order
    const distinctBatches = [];
    const batchOrdersMap = new Map();

    for (const o of sameQueueOrders) {
      const bId = o.batch_id || o.id;
      if (!batchOrdersMap.has(bId)) {
        batchOrdersMap.set(bId, []);
        distinctBatches.push(bId);
      }
      batchOrdersMap.get(bId).push(o);
    }

    // Clean up batches no longer in queue
    for (const bId of batchActiveStartTimes.keys()) {
      if (!distinctBatches.includes(bId)) {
        batchActiveStartTimes.delete(bId);
      }
    }
    const headBatchId = distinctBatches[0];
    const headQueueKey = getQueueKey(order.print_type);
    const headActiveJob = headBatchId ? getActiveJobForOrders(batchOrdersMap.get(headBatchId)) : null;
    const headIsActivelyPrinting = Boolean(headActiveJob);
    const queueHoldUntil = interCustomerHoldByQueue[headQueueKey] || 0;
    // Track start time of active head batch ONLY after inter-customer 15s hold ends (or printer starts)
    if (distinctBatches.length > 0) {
      if (queueHoldUntil > Date.now() && !headIsActivelyPrinting) {
        batchActiveStartTimes.delete(headBatchId);
      } else if (!batchActiveStartTimes.has(headBatchId)) {
        batchActiveStartTimes.set(headBatchId, Date.now());
      }
    }

    let headElapsedSec = 0;
    if (headBatchId) {
      if (headIsActivelyPrinting) {
        headElapsedSec = Math.max(0, (Date.now() - headActiveJob.startTime) / 1000);
      } else if (batchActiveStartTimes.has(headBatchId)) {
        headElapsedSec = Math.max(0, (Date.now() - batchActiveStartTimes.get(headBatchId)) / 1000);
      }
    }

    const batchIdx = distinctBatches.indexOf(currentBatchId);
    if (batchIdx === 0) {
      // First customer batch in queue: actively printing
      queueStatus = 'printing';
      ordersAhead = 0;
      estimatedWaitSec = 0;
      remainingPrintSec = Math.max(2, Math.round(batchPrintTimeSec - headElapsedSec));
    } else if (batchIdx > 0) {
      // Waiting behind other customer batch(es)
      queueStatus = 'waiting';
      ordersAhead = batchIdx; // Distinct customer batches ahead
      let totalWait = 0;
      for (let i = 0; i < batchIdx; i++) {
        const aheadBatchId = distinctBatches[i];
        const aheadFiles = batchOrdersMap.get(aheadBatchId);
        let aheadBatchPages = 0;
        let aheadPrinter = null;
        let aheadPrintType = null;
        for (const af of aheadFiles) {
          const afCopies = Math.max(1, parseInt(af.copies, 10) || 1);
          aheadBatchPages += Math.max(1, parseInt(af.effective_pages || af.page_count, 10) || 1) * afCopies;
          if (!aheadPrinter && af.printer_name) aheadPrinter = af.printer_name;
          if (!aheadPrintType && af.print_type) aheadPrintType = af.print_type;
        }
        const aheadDuplex = aheadFiles.some(af => af.print_side === 'both');
        const aPName = aheadPrinter || (aheadPrintType === 'color' ? getActiveColorPrinterName() : getActiveBwPrinterName());
        const aInfo = getPrinterTimingInfo(aPName, aheadPrintType, aheadDuplex, aheadBatchPages);
        const aTime = (aheadBatchPages / aInfo.ppm) * 60 + aInfo.firstPrintSec;
        totalWait += aTime;
        // 15-second safety buffer between consecutive customer print jobs
        totalWait += 15;
      }
      if (queueHoldUntil > Date.now() && !headIsActivelyPrinting) {
        totalWait += Math.max(0, Math.ceil((queueHoldUntil - Date.now()) / 1000));
      }
      if (headElapsedSec > 0) {
        totalWait = Math.max(5, totalWait - headElapsedSec);
      }
      estimatedWaitSec = Math.round(totalWait);
      remainingPrintSec = Math.round(batchPrintTimeSec);
    } else {
      queueStatus = order.is_printed === 1 ? 'ready' : (order.status || 'pending');
      ordersAhead = 0;
      estimatedWaitSec = 0;
    }
  }

  let actualPagesPrinted = null;
  let actualTotalPages = null;
  const matchingActiveJob = getActiveJobForOrders(batchOrders);
  if (matchingActiveJob && matchingActiveJob.pagesPrinted > 0) {
    actualPagesPrinted = matchingActiveJob.pagesPrinted;
    actualTotalPages = matchingActiveJob.totalPages || totalBatchPdfPages;
  }

  return {
    ...order,
    total_pdf_pages: totalBatchPdfPages,
    sheet_count: totalBatchSheets,
    file_pdf_pages: filePdfPages,
    file_sheet_count: fileSheetCount,
    printer_ppm: printerInfo.ppm,
    printer_warmup_sec: printerInfo.firstPrintSec,
    printer_display_name: printerInfo.displayName || printerInfo.name,
    queue_status: queueStatus,
    orders_ahead: ordersAhead,
    estimated_print_time_sec: remainingPrintSec,
    estimated_wait_time_sec: estimatedWaitSec,
    actual_pages_printed: actualPagesPrinted,
    actual_total_pages: actualTotalPages
  };
}

let serverQueueProcessing = false;
async function processServerPrintQueue() {
  if (serverQueueProcessing) return;
  serverQueueProcessing = true;
  if (process.env.DISABLE_PHYSICAL_PRINT === '1') {
    serverQueueProcessing = false;
    return;
  }

  try {
    const printers = await getPrintersHidden();
    if (!printers || printers.length === 0) {
      serverQueueProcessing = false;
      return;
    }

    while (true) {
      const pendingJobs = db.prepare(`
        SELECT * FROM orders 
        WHERE status = 'accepted' AND (is_printed = 0 OR is_printed IS NULL)
        ORDER BY COALESCE(paid_at, created_at) ASC, rowid ASC
      `).all();

      const unprintedJobs = pendingJobs.filter(o => !tracker.isOrderPrinted(o.id, o.reprint_count || 0));
      if (unprintedJobs.length === 0) break;

      const currentJob = unprintedJobs[0];
      const isColor = currentJob.print_type === 'color';
      const printer = await resolvePrinterName(currentJob.printer_name, isColor);
      const hasPrinter = printers.some(p => matchPrinter(p.name, printer));
      if (!hasPrinter) {
        break;
      }

      const isDuplex = currentJob.print_side === 'both';
      const copies = Math.max(1, parseInt(currentJob.copies) || 1);
      const pdfPages = Math.max(1, parseInt(currentJob.effective_pages || currentJob.page_count) || 1) * copies;
      const printerInfo = getPrinterTimingInfo(printer, currentJob.print_type, isDuplex, pdfPages);

      // RULE 1 & 6: ONLY PDF page count and selected printer PPM determine printing time!
      const printTimeSec = (pdfPages / printerInfo.ppm) * 60 + printerInfo.firstPrintSec;
      const printTimeMs = printTimeSec * 1000;

      const currentQueueKey = getQueueKey(currentJob.print_type);
      activePrintingJobsByQueue[currentQueueKey] = {
        orderId: currentJob.id,
        batchId: currentJob.batch_id || currentJob.id,
        startTime: Date.now(),
        pagesPrinted: 0,
        totalPages: pdfPages
      };
      interCustomerHoldByQueue[currentQueueKey] = 0;

      try {
        console.log(`[SERVER QUEUE] Printing order ${currentJob.id} (${pdfPages} pages to ${printer})...`);
        if (currentJob.is_id_copy) {
          const frontPath = path.join(__dirname, 'uploads', currentJob.file_path);
          const backPath = currentJob.back_file_path ? path.join(__dirname, 'uploads', currentJob.back_file_path) : '';
          const combinedPath = path.join(__dirname, 'uploads', 'combined_' + currentJob.file_path);
          await runPsScript(path.join(__dirname, 'combine-idcopy.ps1'), { frontPath, backPath, outputPath: combinedPath });
          await printFile(combinedPath, 'combined_' + currentJob.file_name, printer, currentJob.print_type, currentJob.print_side, currentJob.page_range, currentJob.copies, currentJob.orientation);
        } else {
          await printFile(path.join(__dirname, 'uploads', currentJob.file_path), currentJob.file_name, printer, currentJob.print_type, currentJob.print_side, currentJob.page_range, currentJob.copies, currentJob.orientation);
        }

        const jobStartTime = Date.now();
        // Wait for estimated printing duration
        while (Date.now() - jobStartTime < printTimeMs) {
          const jobInfo = await checkWindowsPrintJob(printer);
          if (jobInfo && jobInfo.pagesPrinted > 0 && activePrintingJobsByQueue[currentQueueKey]) {
            activePrintingJobsByQueue[currentQueueKey].pagesPrinted = jobInfo.pagesPrinted;
            activePrintingJobsByQueue[currentQueueKey].totalPages = jobInfo.totalPages || pdfPages;
          }
          const waitChunk = Math.min(2000, Math.max(500, printTimeMs - (Date.now() - jobStartTime)));
          await sleep(waitChunk);
        }

        // Verify Windows spooler completion for this file
        while (true) {
          const jobInfo = await checkWindowsPrintJob(printer);
          if (jobInfo.activeCount <= 0) break;
          await sleep(1500);
        }

        tracker.markOrderPrinted(currentJob.id, currentJob.reprint_count || 0);
        db.prepare('UPDATE orders SET is_printed = 1 WHERE id = ?').run(currentJob.id);
        recordCompletedBatchIfDone(currentJob);

        const currentBatchId = currentJob.batch_id || currentJob.id;
        const remaining = db.prepare(`
          SELECT id, batch_id, COALESCE(reprint_count, 0) AS reprint_count FROM orders 
          WHERE status = 'accepted' AND (is_printed = 0 OR is_printed IS NULL) AND id != ?
        `).all(currentJob.id).filter(o => !tracker.isOrderPrinted(o.id, o.reprint_count || 0));

        const hasSameBatchRemaining = remaining.some(o => (o.batch_id || o.id) === currentBatchId);
        if (!hasSameBatchRemaining) {
          console.log(`[SERVER QUEUE] Customer batch ${currentBatchId} complete.`);
          const hasDifferentBatchWaiting = remaining.some(o => (o.batch_id || o.id) !== currentBatchId);
          if (hasDifferentBatchWaiting) {
            console.log(`[SERVER QUEUE] Next customer order waiting. Starting 15-second safety buffer...`);
            await sleep(15000);

            console.log(`[SERVER QUEUE] Checking actual Windows printer job status for ${printer}...`);
            while (true) {
              const jobInfo = await checkWindowsPrintJob(printer);
              if (jobInfo.activeCount <= 0) {
                console.log(`[SERVER QUEUE] Windows print job completed for ${printer}. Releasing next customer order.`);
                break;
              }
              console.log(`[SERVER QUEUE] Windows job still active. Waiting 2s...`);
              await sleep(2000);
            }
          } else {
            console.log(`[SERVER QUEUE] No other customer order waiting. No 15-second buffer.`);
          }
        } else {
          console.log(`[SERVER QUEUE] More files remaining for customer batch ${currentBatchId}. Proceeding immediately without 15s delay.`);
        }
      } catch (err) {
        console.error(`[SERVER QUEUE] Error printing order ${currentJob.id}:`, err.message);
      } finally {
        activePrintingJobsByQueue[currentQueueKey] = null;
      }
    }
  } catch (e) {
    console.error('[SERVER QUEUE] Error in processServerPrintQueue:', e);
  } finally {
    serverQueueProcessing = false;
  }
}

// Load environment variables from .env file
require('dotenv').config();

// Admin password from admin-password.js (local) or process.env (Render)
let ADMIN_PASSWORD_FILE = '17062003';
try { ADMIN_PASSWORD_FILE = require('./admin-password'); } catch (e) { }
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ADMIN_PASSWORD_FILE || '17062003';

const app = express();
const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// Razorpay configuration — uses environment variables ONLY, never hardcoded
//
// Locally (development):
//   Create a .env file (see .env.example) with RAZORPAY_KEY_ID and
//   RAZORPAY_KEY_SECRET. dotenv loads them automatically.
//
// On Render (production):
//   Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Render Dashboard →
//   Environment Variables. No .env file needed — process.env picks them up.
//
// Switching between Test and Live mode:
//   Test keys  start with rzp_test_...
//   Live keys  start with rzp_live_...
//   Change the values in .env (local) or Render Dashboard (production).
//   No code changes are required — only the environment variable values.
// ---------------------------------------------------------------------------
const isProd = process.env.NODE_ENV === 'production';
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;

// Report exactly which variable(s) are missing when keys are absent
const missing = [];
if (!RAZORPAY_KEY_ID) missing.push('RAZORPAY_KEY_ID');
if (!RAZORPAY_KEY_SECRET) missing.push('RAZORPAY_KEY_SECRET');

if (missing.length > 0) {
  const msg = 'Missing environment variable(s): ' + missing.join(', ') +
    (isProd ? ' — set them in Render Dashboard → Environment Variables' : ' — add them to your .env file');
  if (isProd) {
    console.error('FATAL: ' + msg);
    process.exit(1);
  } else {
    console.warn('WARNING: ' + msg);
  }
}

// Log whether Razorpay credentials are loaded (mask the full key for security)
if (RAZORPAY_KEY_ID) {
  const masked = RAZORPAY_KEY_ID.substring(0, 8) + '...' + RAZORPAY_KEY_ID.slice(-4);
  console.log('Razorpay Key ID loaded:', masked);
} else {
  console.warn('Razorpay Key ID is NOT set — payment will be unavailable');
}

// Initialize Razorpay only if both credentials are present
let razorpay = null;
if (RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET) {
  razorpay = new Razorpay({
    key_id: RAZORPAY_KEY_ID,
    key_secret: RAZORPAY_KEY_SECRET
  });
  console.log('Razorpay instance created successfully');
} else {
  console.warn('Razorpay not configured — set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET');
}

// ---------------------------------------------------------------------------
// Cashfree configuration — uses environment variables
// ---------------------------------------------------------------------------
const CASHFREE_APP_ID = process.env.CASHFREE_APP_ID;
const CASHFREE_SECRET_KEY = process.env.CASHFREE_SECRET_KEY;
const CASHFREE_ENV = (process.env.CASHFREE_ENV || 'TEST').toUpperCase(); // 'TEST' (Sandbox) or 'PROD' (Production)

if (CASHFREE_APP_ID && CASHFREE_SECRET_KEY) {
  const maskedAppId = CASHFREE_APP_ID.substring(0, 4) + '...' + CASHFREE_APP_ID.slice(-4);
  console.log('Cashfree App ID loaded:', maskedAppId, '| Env:', CASHFREE_ENV);
} else {
  console.warn('Cashfree NOT configured — set CASHFREE_APP_ID and CASHFREE_SECRET_KEY in .env if using Cashfree PG');
}

const storage = multer.diskStorage({
  destination: path.join(__dirname, 'uploads'),
  filename: (req, file, cb) => {
    let ext = path.extname(file.originalname || '');
    if (!ext && file.mimetype) {
      if (file.mimetype.startsWith('image/jpeg')) ext = '.jpg';
      else if (file.mimetype.startsWith('image/png')) ext = '.png';
      else if (file.mimetype.startsWith('image/webp')) ext = '.webp';
      else if (file.mimetype.startsWith('image/heic')) ext = '.heic';
      else if (file.mimetype.startsWith('image/heif')) ext = '.heif';
      else if (file.mimetype === 'application/pdf') ext = '.pdf';
      else ext = '.pdf';
    } else if (!ext) {
      ext = '.pdf';
    }
    cb(null, `${uuidv4()}${ext}`);
  }
});

if (!fs.existsSync(path.join(__dirname, 'uploads'))) {
  fs.mkdirSync(path.join(__dirname, 'uploads'), { recursive: true });
}

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const allowed = ['.pdf', '.doc', '.docx', '.jpg', '.jpeg', '.png', '.txt', '.heic', '.heif', '.webp', '.bmp', '.tif', '.tiff', '.ppt', '.pptx', '.xls', '.xlsx', '.csv', '.rtf', '.jfif'];
    let ext = path.extname(file.originalname || '').toLowerCase();
    if (!ext && file.mimetype) {
      if (file.mimetype.startsWith('image/jpeg')) ext = '.jpg';
      else if (file.mimetype.startsWith('image/png')) ext = '.png';
      else if (file.mimetype.startsWith('image/webp')) ext = '.webp';
      else if (file.mimetype.startsWith('image/heic')) ext = '.heic';
      else if (file.mimetype.startsWith('image/heif')) ext = '.heif';
      else if (file.mimetype === 'application/pdf') ext = '.pdf';
    }
    // Accept standard extensions, image mime types, or extensionless WhatsApp / DigiLocker downloads (application/octet-stream)
    const isWhatsAppOrUnknown = !ext && (!file.mimetype || file.mimetype === 'application/octet-stream' || file.mimetype === 'application/pdf');
    if (allowed.includes(ext) || (!ext && file.mimetype && file.mimetype.startsWith('image/')) || isWhatsAppOrUnknown) {
      cb(null, true);
    } else {
      cb(new Error(`File type "${ext || 'unknown'}" is not supported. Supported: PDF, Word, Excel, PowerPoint, Text, Images`));
    }
  },
  limits: { fileSize: 100 * 1024 * 1024 }
});
const uploadDetectMem = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }
});
const uploadHeicMem = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 45 * 1024 * 1024 }
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
const publicDir = fs.existsSync(path.join(__dirname, 'public')) ? path.join(__dirname, 'public') : __dirname;

// Gzip compression middleware using Node's built-in zlib (cuts text/JSON/HTML/CSS payload by 70-80%)
app.use((req, res, next) => {
  const enc = req.headers['accept-encoding'] || '';
  if (!enc.includes('gzip')) return next();

  // Never compress uploads or binary files (jpeg, png, pdf, mp3, zip) — preserve 100% binary purity
  const p = (req.path || '').toLowerCase();
  if (p.startsWith('/uploads') || p.endsWith('.jpg') || p.endsWith('.jpeg') || p.endsWith('.png') || p.endsWith('.pdf') || p.endsWith('.mp3') || p.endsWith('.zip')) {
    return next();
  }

  const origSend = res.send;
  res.send = function (body) {
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      if (Buffer.byteLength(body) > 256) {
        res.setHeader('Content-Encoding', 'gzip');
        res.removeHeader('Content-Length');
        zlib.gzip(body, (err, gzipped) => {
          if (err) return origSend.call(res, body);
          res.setHeader('Content-Length', gzipped.length);
          origSend.call(res, gzipped);
        });
        return;
      }
    }
    return origSend.call(res, body);
  };
  next();
});

// Cache control: fresh for APIs and HTML, cached for static CSS/JS/images
app.use((req, res, next) => {
  const p = (req.path || '').toLowerCase();
  if (p.startsWith('/api') || p.endsWith('.html') || p === '/' || p === '') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  } else if (p.startsWith('/uploads/') || p.endsWith('.css') || p.endsWith('.js') || p.endsWith('.png') || p.endsWith('.jpg') || p.endsWith('.jpeg') || p.endsWith('.webp') || p.endsWith('.pdf') || p.endsWith('.ico') || p.endsWith('.svg')) {
    res.setHeader('Cache-Control', p.startsWith('/uploads/') ? 'public, max-age=86400, immutable' : 'public, max-age=86400');
  }
  next();
});

// ---------------------------------------------------------------------------
// Block direct access to admin.html — redirect to login page instead.
// The login page (admin-login.html) is always accessible.
// ---------------------------------------------------------------------------
app.get('/admin.html', (req, res) => {
  res.redirect('/admin-login.html');
});
app.get('/admin', (req, res) => {
  res.redirect('/admin-login.html');
});

// Serve admin.html only through the authenticated endpoint below
app.get('/admin-dashboard', (req, res) => {
  // The client-side JS checks sessionStorage for the token;
  // this just serves the file. The API routes are token-protected.
  res.sendFile(path.join(publicDir, 'admin.html'));
});

// Phase 5 AI Crop staging static handler: serves /ai-crop/* (.onnx, .wasm, .mjs, .js, .txt)
// with immutable cache headers and streaming gzip compression (cuts 15.5 MB bundle -> 7.08 MB).
const AI_CROP_MIME = {
  '.onnx': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};
app.use('/ai-crop', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const rel = decodeURIComponent((req.path || '/')).replace(/^\/+/, '');
  const aiRoot = path.join(publicDir, 'ai-crop');
  const filePath = path.resolve(aiRoot, rel);
  if (!filePath.startsWith(aiRoot + path.sep) && filePath !== aiRoot) {
    return res.status(403).end('Forbidden');
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return res.status(404).end('Not Found');
  }
  const ext = path.extname(filePath).toLowerCase();
  res.setHeader('Content-Type', AI_CROP_MIME[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', ext === '.js' ? 'public, max-age=3600' : 'public, max-age=31536000, immutable');
  res.setHeader('Vary', 'Accept-Encoding');

  if (req.method === 'HEAD') return res.status(200).end();
  const ae = req.headers['accept-encoding'] || '';
  if (ae.includes('gzip') && AI_CROP_MIME[ext]) {
    res.setHeader('Content-Encoding', 'gzip');
    const rs = fs.createReadStream(filePath);
    const gz = zlib.createGzip({ level: 6 });
    rs.on('error', () => res.destroy());
    gz.on('error', () => res.destroy());
    return rs.pipe(gz).pipe(res);
  }
  return res.sendFile(filePath);
});

// Feature flag status for Hybrid Auto Crop (ON by default; set HYBRID_CROP_ENABLED=0 to instant-rollback to Phase 3 CV)
app.get('/api/crop-config', (req, res) => {
  res.json({
    hybridEnabled: process.env.HYBRID_CROP_ENABLED !== '0',
    timeoutMs: 8000,
    modelUrl: '/ai-crop/lcnet100.onnx'
  });
});

app.use(express.static(publicDir));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

const activeAdminTokens = new Set();

// Persistent HMAC secret for Father's Cash OTP mobile app (30-day session across restarts)
function getCashHmacSecret() {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('cash_hmac_secret');
    if (row && row.value) return row.value;
    const secret = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('cash_hmac_secret', secret);
    return secret;
  } catch (e) {
    return crypto.createHash('sha256').update(String(ADMIN_PASSWORD) + '_cash_secret').digest('hex');
  }
}

function issueCashToken() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + (30 * 24 * 60 * 60 * 1000), nonce: crypto.randomBytes(8).toString('hex') })).toString('base64url');
  const sig = crypto.createHmac('sha256', getCashHmacSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyCashToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', getCashHmacSecret()).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return false;
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Boolean(decoded && decoded.exp && decoded.exp > Date.now());
  } catch (e) {
    return false;
  }
}

function generateUniqueCashOtp() {
  const activeRows = db.prepare(`
    SELECT DISTINCT cash_otp FROM orders
    WHERE cash_otp IS NOT NULL
      AND cash_otp_used = 0
      AND status IN ('pending', 'paid')
      AND COALESCE(cash_otp_created_at, created_at) >= datetime('now', '-6 hours')
  `).all();
  const usedSet = new Set(activeRows.map(r => String(r.cash_otp)));
  for (let i = 0; i < 60; i++) {
    const code = String(crypto.randomInt(1000, 10000));
    if (!usedSet.has(code)) return code;
  }
  return String(crypto.randomInt(1000, 10000));
}

app.post('/api/cash/login', (req, res) => {
  const pin = req.body && (req.body.pin || req.body.password);
  if (!pin) return res.status(400).json({ error: 'PIN is required' });
  const cashPin = process.env.CASH_PIN || ADMIN_PASSWORD;
  if (String(pin).trim() !== String(cashPin) && String(pin).trim() !== String(ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'Wrong PIN' });
  }
  return res.json({ success: true, token: issueCashToken() });
});

app.post('/api/cash/verify', (req, res) => {
  const token = req.headers['x-cash-token'] || (req.body && req.body.token);
  if (verifyCashToken(token)) return res.json({ valid: true });
  return res.status(401).json({ valid: false, error: 'Session expired' });
});

app.use('/api/cash', (req, res, next) => {
  if (req.path === '/login' || req.path === '/verify') return next();
  const token = req.headers['x-cash-token'] || (req.path === '/thumb' ? (req.query && req.query.t) : '');
  if (!verifyCashToken(token)) {
    return res.status(401).json({ error: 'Please log in with Shop PIN' });
  }
  next();
});

// ---------------------------------------------------------------------------
// Admin Login API — verify password and issue a session token
// ---------------------------------------------------------------------------
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body;
  if (!password) {
    return res.status(400).json({ error: 'Password is required' });
  }
  if (String(password) !== String(ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'Wrong Password' });
  }
  // Generate a random token for this session
  const token = crypto.randomBytes(32).toString('hex');
  activeAdminTokens.add(token);
  console.log('Admin logged in. Active sessions:', activeAdminTokens.size);
  res.json({ success: true, token });
});

// ---------------------------------------------------------------------------
// Admin Token Verification — check if a token is still valid
// ---------------------------------------------------------------------------
app.post('/api/admin/verify', (req, res) => {
  const token = req.headers['x-admin-token'] || (req.body && req.body.token);
  if (token && activeAdminTokens.has(token)) {
    return res.json({ valid: true });
  }
  res.status(401).json({ valid: false, error: 'Not authenticated' });
});

// ---------------------------------------------------------------------------
// Admin Logout — remove the token so it can no longer be used
// ---------------------------------------------------------------------------
app.post('/api/admin/logout', (req, res) => {
  const token = req.headers['x-admin-token'] || (req.body && req.body.token);
  if (token) {
    activeAdminTokens.delete(token);
    console.log('Admin logged out. Active sessions:', activeAdminTokens.size);
  }
  res.json({ success: true });
});

app.post('/api/log', (req, res) => {
  const { type, message } = req.body;
  console.log(`[CLIENT-LOG] [${type}] ${message}`);
  res.sendStatus(200);
});

function getDocxPageCount(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    let offset = 0;
    while (offset < buf.length - 30) {
      if (buf.readUInt32LE(offset) === 0x04034b50) {
        const compMethod = buf.readUInt16LE(offset + 8);
        const compSize = buf.readUInt32LE(offset + 18);
        const fnLen = buf.readUInt16LE(offset + 26);
        const extraLen = buf.readUInt16LE(offset + 28);
        const fn = buf.toString('utf8', offset + 30, offset + 30 + fnLen);
        const dataOffset = offset + 30 + fnLen + extraLen;
        if (fn === 'docProps/app.xml') {
          const compData = buf.subarray(dataOffset, dataOffset + compSize);
          let xml = '';
          if (compMethod === 8) {
            xml = zlib.inflateRawSync(compData).toString('utf8');
          } else if (compMethod === 0) {
            xml = compData.toString('utf8');
          }
          const m = xml.match(/<Pages>(\d+)<\/Pages>/);
          if (m) {
            const count = parseInt(m[1], 10);
            if (count > 0) return count;
          }
          return 1;
        }
        offset = dataOffset + compSize;
      } else {
        offset++;
      }
    }
  } catch (e) { }
  return 1;
}

async function getPageCount(filePath, ext) {
  let isPdf = (ext === '.pdf');
  if (!isPdf && fs.existsSync(filePath)) {
    try {
      const fd = fs.openSync(filePath, 'r');
      const head = Buffer.alloc(5);
      fs.readSync(fd, head, 0, 5, 0);
      fs.closeSync(fd);
      if (head.toString('utf8').startsWith('%PDF')) isPdf = true;
    } catch (e) { }
  }
  if (isPdf) {
    try {
      const buf = fs.readFileSync(filePath);
      const data = await pdfParse(buf);
      return data.numpages || 1;
    } catch (e) {
      return 1;
    }
  }
  if (['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.jfif'].includes(ext)) return 1;
  if (ext === '.docx') return getDocxPageCount(filePath);
  if (ext === '.doc') return 1;
  return null;
}

// Count how many pages are selected in a page-range string like "1", "1-3", "1,3,5"
function countPagesInRange(rangeStr, maxPages) {
  if (!rangeStr || rangeStr === 'all') return maxPages;
  var trimmed = rangeStr.replace(/\s/g, '');
  if (!trimmed) return maxPages;
  var parts = trimmed.split(',');
  var count = 0;
  for (var pi = 0; pi < parts.length; pi++) {
    var part = parts[pi];
    if (part.indexOf('-') !== -1) {
      var rangeParts = part.split('-');
      var start = parseInt(rangeParts[0], 10);
      var end = parseInt(rangeParts[1], 10);
      if (!isNaN(start) && !isNaN(end)) {
        var from = Math.max(1, start);
        var to = Math.min(maxPages, end);
        if (to >= from) count += to - from + 1;
      }
    } else {
      var page = parseInt(part, 10);
      if (!isNaN(page) && page >= 1 && page <= maxPages) count++;
    }
  }
  return Math.max(1, count);
}

const uploadMw = upload.array('files', 50);
app.post('/api/upload', (req, res) => {
  if (isShopClosed()) {
    return res.status(503).json({ error: 'Shop is temporarily closed / on break. Please wait before uploading.' });
  }
  uploadMw(req, res, async function (err) {
    if (err) {
      console.error('Multer error:', err.message);
      let errMsg = err.message;
      if (err.code === 'LIMIT_FILE_SIZE') errMsg = 'File size exceeds 100MB limit.';
      if (err.code === 'LIMIT_UNEXPECTED_FILE') errMsg = 'Too many files uploaded in one order (limit 50 files).';
      return res.status(400).json({ error: errMsg });
    }
    try {
      const files = req.files;
      if (!files || files.length === 0) {
        return res.status(400).json({ error: 'No files uploaded' });
      }

      const { customerName, printType, printSide, paymentMethod, mobileNumber, orderNotes, orientation, copies, pageRange } = req.body;
      const pagesPerSheet = Math.max(1, parseInt(req.body.pagesPerSheet) || 1);

      if (!customerName || !printType || !printSide || !paymentMethod) {
        return res.status(400).json({ error: 'Missing required fields' });
      }

      const copyCount = parseInt(copies) || 1;
      const batchId = 'batch_' + uuidv4();
      const cashOtp = (paymentMethod === 'cash') ? generateUniqueCashOtp() : null;
      // All uploaded orders start as 'pending' until paid (online) or OTP-verified (cash)
      const initialStatus = 'pending';
      const stmt = db.prepare(`
        INSERT INTO orders (id, customer_name, file_name, file_path, page_count, print_type, print_side, price, payment_method, status, mobile_number, order_notes, orientation, copies, page_range, effective_pages, total_sheets, price_before_discount, discount_amount, pricing_type, pages_per_sheet, batch_id, used_magic, was_cropped, cash_otp, cash_otp_used, cash_otp_created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? IS NOT NULL THEN CURRENT_TIMESTAMP ELSE NULL END)
      `);

      const orders = [];
      let totalPrice = 0;
      let totalSheets = 0;
      let totalPdfPages = 0;

      // Helper function for tiered pricing
      function calculateTieredPrice(sheets, type) {
        const isColor = (type === 'color');
        const baseRate = isColor ? 10 : 5;
        const bulkRate = isColor ? 8 : 3;
        if (sheets <= 20) {
          return sheets * baseRate;
        } else {
          return 20 * baseRate + (sheets - 20) * bulkRate;
        }
      }

      // First pass: validate PDF magic bytes, calculate sheets & base price per file
      const fileSheets = [];
      for (const file of files) {
        let ext = path.extname(file.originalname).toLowerCase();
        if ((ext === '.pdf' || file.mimetype === 'application/pdf') && fs.existsSync(file.path)) {
          let isRealPdf = false;
          try {
            const fd = fs.openSync(file.path, 'r');
            const headBuf = Buffer.alloc(1024);
            const bytesRead = fs.readSync(fd, headBuf, 0, 1024, 0);
            fs.closeSync(fd);
            isRealPdf = headBuf.subarray(0, bytesRead).includes(Buffer.from('%PDF'));
          } catch (pdfChkErr) {}
          if (!isRealPdf) {
            files.forEach(f => { try { if (f && f.path && fs.existsSync(f.path)) fs.unlinkSync(f.path); } catch (ue) {} });
            return res.status(400).json({
              error: `File "${file.originalname}" is not a valid printable PDF. Please upload a real PDF or photo.`
            });
          }
        }
        // Safety fallback: convert raw .heic/.heif uploads to universal JPEG cleanly
        if (ext === '.heic' || ext === '.heif' || (ext !== '.pdf' && heicHelper.isHeicFile(file.path, file.mimetype))) {
          try {
            const jpgFilename = path.basename(file.filename, path.extname(file.filename)) + '.jpg';
            const jpgPath = path.join(path.dirname(file.path), jpgFilename);
            await heicHelper.ensurePrintableImagePath(file.path, jpgPath);
            if (fs.existsSync(jpgPath)) {
              const oldPath = file.path;
              file.path = jpgPath;
              file.filename = jpgFilename;
              file.originalname = file.originalname.replace(/\.(heic|heif)$/i, '') + '.jpg';
              ext = '.jpg';
              try { if (oldPath !== jpgPath && fs.existsSync(oldPath)) fs.unlinkSync(oldPath); } catch (e) {}
              console.log(`[HEIC] Auto-converted upload to JPEG: ${file.originalname}`);
            }
          } catch (heicErr) {
            console.error('[HEIC] Upload conversion error:', heicErr.message);
          }
        }
        let pages = await getPageCount(file.path, ext);

        const manualPages = req.body['pageCount_' + file.originalname];
        if (manualPages !== undefined && manualPages !== null && manualPages !== '') {
          const parsed = parseInt(manualPages, 10);
          if (!isNaN(parsed) && parsed >= 1) pages = parsed;
        }

        if (!pages || isNaN(pages) || pages < 1) pages = 1;

        // Use page range to determine effective page count for pricing
        var effectivePages = pages;
        if (pageRange && pageRange !== 'all') {
          effectivePages = countPagesInRange(pageRange, pages);
        }
        var ppsPages = Math.ceil(effectivePages / pagesPerSheet);
        const sheets = Math.max(1, printSide === 'both' ? Math.ceil(ppsPages / 2) : ppsPages);

        let fileSingleCopyPrice = 0;
        if (printType === 'color') {
          if (printSide === 'both') {
            const completeSheets = Math.floor(ppsPages / 2);
            const remainingPages = ppsPages % 2;
            fileSingleCopyPrice = (completeSheets * 15) + (remainingPages * 10);
          } else {
            fileSingleCopyPrice = ppsPages * 10;
          }
        }

        let signatureInfo = null;
        if (ext === '.pdf') {
          try {
            const sRes = await sigVerifier.verifyPdfSignatures(file.path);
            if (sRes && sRes.signed) {
              signatureInfo = {
                signed: true,
                verified: !!sRes.verified,
                reason: sRes.reason || '',
                signerName: sRes.signerName || '',
                organization: sRes.organization || '',
                issuerName: sRes.issuerName || '',
                signedAt: sRes.signedAt || ''
              };
              console.log(`[SIG-VERIFY] Upload "${file.originalname}" signed=true verified=${signatureInfo.verified} reason=${signatureInfo.reason} signer="${signatureInfo.signerName}"`);
            }
          } catch (sigErr) {
            console.error('[SIG-VERIFY] Upload check error:', sigErr.message);
          }
        }

        fileSheets.push({ file, pages, effectivePages, sheets, fileSingleCopyPrice, signatureInfo });
        totalSheets += sheets;
        totalPdfPages += effectivePages;
      }

      const IMAGE_ONLY_EXTS = new Set(['.jpg', '.jpeg', '.png', '.bmp', '.webp', '.jfif', '.heic', '.heif']);
      const allFilesAreImages = files.length > 0 && files.every(f => {
        const e = path.extname(f.originalname || '').toLowerCase();
        return IMAGE_ONLY_EXTS.has(e);
      });
      const pairPhotosDuplex = (allFilesAreImages && printSide === 'both');

      totalSheets = pairPhotosDuplex
        ? Math.max(1, Math.ceil(Math.ceil(totalPdfPages / pagesPerSheet) / 2))
        : Math.max(1, totalSheets);
      const totalSheetsWithCopies = Math.max(1, totalSheets * copyCount);

      let totalOrderPrice = 0;
      let totalPriceBeforeDiscount = 0;
      let totalDiscountAmount = 0;
      const isColor = (printType === 'color');

      if (isColor) {
        if (pairPhotosDuplex) {
          const totalPpsPages = Math.ceil(totalPdfPages / pagesPerSheet);
          const completeSheets = Math.floor(totalPpsPages / 2);
          const remainingPages = totalPpsPages % 2;
          totalOrderPrice = ((completeSheets * 15) + (remainingPages * 10)) * copyCount;
        } else {
          for (const fs of fileSheets) {
            totalOrderPrice += fs.fileSingleCopyPrice * copyCount;
          }
        }
        totalPriceBeforeDiscount = totalOrderPrice;
        totalDiscountAmount = 0;
      } else {
        // B&W tiered pricing (₹5 standard up to 20 sheets, ₹3 bulk)
        const baseRate = 5;
        totalOrderPrice = Math.max(baseRate, calculateTieredPrice(totalSheetsWithCopies, 'bw'));
        totalPriceBeforeDiscount = totalSheetsWithCopies * baseRate;
        totalDiscountAmount = Math.max(0, totalPriceBeforeDiscount - totalOrderPrice);
      }

      // Distribute price to each file
      let totalDistributedPrice = 0;
      let totalDistributedSheets = 0;
      for (let i = 0; i < fileSheets.length; i++) {
        const { file, pages, effectivePages, sheets: perFileSheets, fileSingleCopyPrice, signatureInfo } = fileSheets[i];
        const id = uuidv4();

        const sheets = pairPhotosDuplex
          ? (i === fileSheets.length - 1
              ? Math.max(0, totalSheets - totalDistributedSheets)
              : Math.round(totalSheets * ((i + 1) / fileSheets.length)) - totalDistributedSheets)
          : perFileSheets;
        totalDistributedSheets += sheets;

        let price;
        let filePriceBeforeDiscount;
        let fileDiscountAmount;

        if (isColor) {
          if (pairPhotosDuplex) {
            price = (i === fileSheets.length - 1)
              ? (totalOrderPrice - totalDistributedPrice)
              : Math.round(totalOrderPrice / fileSheets.length);
          } else {
            price = fileSingleCopyPrice * copyCount;
          }
          filePriceBeforeDiscount = price;
          fileDiscountAmount = 0;
        } else {
          if (i === fileSheets.length - 1) {
            price = totalOrderPrice - totalDistributedPrice;
          } else {
            price = pairPhotosDuplex
              ? Math.round(totalOrderPrice / fileSheets.length)
              : Math.round(totalOrderPrice * (sheets / totalSheets));
          }
          filePriceBeforeDiscount = sheets * copyCount * 5;
          fileDiscountAmount = Math.round(totalDiscountAmount * (filePriceBeforeDiscount / (totalPriceBeforeDiscount || 1)));
        }
        totalDistributedPrice += price;

        const isPdfFile = (file.originalname || '').toLowerCase().endsWith('.pdf');
        const fileUsedMagic = isPdfFile ? 0 : ((req.body['usedMagic_' + file.originalname] !== undefined) ? parseInt(req.body['usedMagic_' + file.originalname]) : (req.body.usedMagic === '1' || req.body.usedMagic === 'true' || req.body.usedMagic === 1 ? 1 : 0));
        const fileWasCropped = isPdfFile ? 0 : ((req.body['wasCropped_' + file.originalname] !== undefined) ? parseInt(req.body['wasCropped_' + file.originalname]) : (req.body.wasCropped === '1' || req.body.wasCropped === 'true' || req.body.wasCropped === 1 ? 1 : 0));

        stmt.run(id, customerName, file.originalname, file.filename, pages, printType, printSide, price, paymentMethod, initialStatus, mobileNumber || null, orderNotes || null, orientation || 'portrait', copyCount, pageRange || 'all', effectivePages, sheets, filePriceBeforeDiscount, fileDiscountAmount, (!isColor && totalSheetsWithCopies > 20) ? 'bulk' : 'standard', pagesPerSheet, batchId, fileUsedMagic, fileWasCropped, cashOtp, 0, cashOtp);


        orders.push({
          orderId: id,
          price,
          pageCount: pages,
          sheets,
          fileName: file.originalname,
          copies: copyCount,
          effectivePages,
          priceBeforeDiscount: filePriceBeforeDiscount,
          discountAmount: fileDiscountAmount,
          pricingType: (!isColor && totalSheetsWithCopies > 20) ? 'bulk' : 'standard',
          cashOtp: cashOtp || null,
          signatureInfo: signatureInfo || null
        });
        totalPrice += price;
      }

      res.json({
        orders,
        totalPrice,
        totalSheets,
        totalPdfPages,
        customerName,
        mobileNumber,
        orderNotes,
        orientation,
        copies: copyCount,
        pageRange,
        printType: printType === 'bw' ? 'Black & White' : 'Color',
        printSide: printSide === 'both' ? 'Both Sides' : 'Single Side',
        paymentMethod,
        cashOtp: cashOtp || null
      });
    } catch (err) {
      console.error('Upload error:', err);
      res.status(500).json({ error: 'Server error: ' + err.message });
    }
  });
});

// Fast Aadhaar / PAN / Voter ID / Driving License auto-detection (no disk clutter)
app.post('/api/detect-id-card', uploadDetectMem.single('file'), async (req, res) => {
  const t0 = Date.now();
  try {
    const file = req.file;
    const body = req.body || {};
    const result = await idDetector.detectIdCard({
      buffer: file ? file.buffer : null,
      fileName: body.fileName || (file ? file.originalname : ''),
      mimetype: body.mimetype || (file ? file.mimetype : ''),
      clientText: body.clientText || '',
      width: body.width || 0,
      height: body.height || 0,
      pageCount: body.pageCount || 1,
      isPdf: body.isPdf === '1' || body.isPdf === true || body.isPdf === 'true'
    });
    console.log(`[ID-DETECT] file="${body.fileName || ''}" size=${file ? file.size : 0} detected=${result.detected} type=${result.cardType || result.reason || '-'} layout=${result.layoutType || '-'} (${Date.now() - t0}ms)`);
    res.json(result);
  } catch (err) {
    console.error('[ID-DETECT] error:', err.message);
    res.json({ detected: false, reason: 'detector_error' });
  }
});

// Verify digitally signed PDF against CCA India trust roots and optionally return clean green-tick preview PDF
const sigPreviewUploadMw = uploadDetectMem.single('file');
app.post('/api/verify-pdf-signature', (req, res) => {
  sigPreviewUploadMw(req, res, async function (err) {
    if (err) {
      return res.json({ signed: false, verified: false, reason: err.code === 'LIMIT_FILE_SIZE' ? 'TOO_LARGE_FOR_PREVIEW' : 'UPLOAD_ERROR' });
    }
    const t0 = Date.now();
    try {
      const file = req.file;
      if (!file || !file.buffer || file.buffer.length === 0) {
        return res.json({ signed: false, verified: false, reason: 'NO_FILE' });
      }
      if (!sigVerifier.hasPdfSignatureTokens(file.buffer)) {
        return res.json({ signed: false, verified: false });
      }
      const includePreview = String((req.query && req.query.preview) || (req.body && req.body.preview) || '1') === '1';
      let result;
      let cleanedPdfBase64 = null;
      if (includePreview && file.buffer.length <= 12 * 1024 * 1024) {
        const vRes = await sigVerifier.createVerifiedPrintablePdfBuffer(file.buffer);
        const { buffer, ...meta } = vRes;
        result = meta;
        if (meta.verified && meta.modifiedVisual && buffer) {
          cleanedPdfBase64 = buffer.toString('base64');
        }
      } else {
        result = await sigVerifier.verifyPdfSignatures(file.buffer);
      }
      console.log(`[SIG-VERIFY] API file="${file.originalname || ''}" signed=${result.signed} verified=${result.verified} reason=${result.reason || '-'} signer="${result.signerName || ''}" mod=${!!result.modifiedVisual} (${Date.now() - t0}ms)`);
      res.json({
        ...result,
        cleanedPdfBase64
      });
    } catch (verifyErr) {
      console.error('[SIG-VERIFY] API error:', verifyErr.message);
      res.json({ signed: false, verified: false, reason: 'VERIFY_ERROR' });
    }
  });
});

// Convert iPhone/Samsung .heic / .heif photos to universal browser-ready JPEG for live preview & print
const heicConvertUploadMw = uploadHeicMem.single('file');
app.post('/api/convert-heic', (req, res) => {
  heicConvertUploadMw(req, res, async function (err) {
    if (err) {
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'HEIC photo exceeds 45MB limit.' : err.message });
    }
    const t0 = Date.now();
    try {
      const file = req.file;
      if (!file || !file.buffer || file.buffer.length === 0) {
        return res.status(400).json({ error: 'No HEIC file uploaded' });
      }
      const jpgBuf = await heicHelper.convertHeicBufferToJpeg(file.buffer);
      console.log(`[HEIC] API converted "${file.originalname || ''}" (${(file.size / 1024).toFixed(0)}KB -> ${(jpgBuf.length / 1024).toFixed(0)}KB) in ${Date.now() - t0}ms`);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(jpgBuf);
    } catch (convErr) {
      console.error('[HEIC] API conversion failed:', convErr.message);
      res.status(422).json({ error: 'Could not convert HEIC photo: ' + convErr.message });
    }
  });
});

app.get('/api/orders/:id', (req, res) => {
  try {
    const q = req.params.id;
    let order = db.prepare('SELECT * FROM orders WHERE id = ?').get(q);
    if (!order) {
      order = db.prepare('SELECT * FROM orders WHERE cashfree_order_id = ? OR razorpay_order_id = ?').get(q, q);
    }
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    res.json(enrichOrderForCustomer(order));
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/orders/batch/:id', (req, res) => {
  try {
    const q = req.params.id;
    const orders = db.prepare('SELECT * FROM orders WHERE batch_id = ? OR cashfree_order_id = ? OR razorpay_order_id = ? OR id = ?').all(q, q, q, q);
    res.json(orders.map(enrichOrderForCustomer));
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.all('/api/orders/:id/start-printing', (req, res) => {
  const id = req.params.id;
  try {
    const ord = db.prepare('SELECT id, batch_id, print_type FROM orders WHERE id = ?').get(id);
    const qKey = getQueueKey(ord && ord.print_type);
    interCustomerHoldByQueue[qKey] = 0;
    activePrintingJobsByQueue[qKey] = {
      orderId: id,
      batchId: (ord && (ord.batch_id || ord.id)) || id,
      startTime: Date.now(),
      pagesPrinted: 0,
      totalPages: 0
    };
    if (ord) batchActiveStartTimes.set(ord.batch_id || ord.id, Date.now());
  } catch (e) {
    interCustomerHoldByQueue.bw = 0;
    activePrintingJobsByQueue.bw = { orderId: id, batchId: id, startTime: Date.now(), pagesPrinted: 0, totalPages: 0 };
  }
  res.json({ success: true });
});

app.post('/api/orders/:id/progress', (req, res) => {
  const id = req.params.id;
  let ord = null;
  try { ord = db.prepare('SELECT id, batch_id, print_type FROM orders WHERE id = ?').get(id); } catch (e) {}
  const qKey = getQueueKey(ord && ord.print_type);
  if (!activePrintingJobsByQueue[qKey] || activePrintingJobsByQueue[qKey].orderId !== id) {
    activePrintingJobsByQueue[qKey] = {
      orderId: id,
      batchId: (ord && (ord.batch_id || ord.id)) || id,
      startTime: Date.now(),
      pagesPrinted: 0,
      totalPages: 0
    };
  }
  if (req.body && req.body.pagesPrinted !== undefined) activePrintingJobsByQueue[qKey].pagesPrinted = req.body.pagesPrinted;
  if (req.body && req.body.totalPages !== undefined) activePrintingJobsByQueue[qKey].totalPages = req.body.totalPages;
  res.json({ success: true });
});

app.post('/api/kiosk/hold', (req, res) => {
  const qKey = getQueueKey(req.body && req.body.queueType);
  const holdSec = Math.min(30, Math.max(0, Number(req.body && req.body.holdSec) || 0));
  interCustomerHoldByQueue[qKey] = holdSec > 0 ? (Date.now() + holdSec * 1000) : 0;
  res.json({ success: true, queueType: qKey, holdSec });
});

app.all('/api/orders/:id/mark-printed', (req, res) => {
  try {
    const id = req.params.id;
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    const qKey = getQueueKey(order && order.print_type);
    if (activePrintingJobsByQueue[qKey] && activePrintingJobsByQueue[qKey].orderId === id) {
      activePrintingJobsByQueue[qKey] = null;
    }
    if (order) {
      const doneBatchKey = order.batch_id || order.id;
      batchActiveStartTimes.delete(doneBatchKey);
      tracker.markOrderPrinted(id);
      db.prepare('UPDATE orders SET is_printed = 1 WHERE id = ?').run(id);
      recordCompletedBatchIfDone(order);
      // If entire customer batch finished and another customer batch is waiting IN THIS QUEUE, hold countdown during 15s pickup window
      const remSame = order.batch_id
        ? db.prepare(`SELECT COUNT(*) AS cnt FROM orders WHERE batch_id = ? AND (is_printed = 0 OR is_printed IS NULL)`).get(order.batch_id)
        : { cnt: 0 };
      if (!remSame || remSame.cnt === 0) {
        const otherSql = (qKey === 'color')
          ? `SELECT id FROM orders WHERE status = 'accepted' AND (is_printed = 0 OR is_printed IS NULL) AND lower(COALESCE(print_type,'bw')) = 'color' LIMIT 1`
          : `SELECT id FROM orders WHERE status = 'accepted' AND (is_printed = 0 OR is_printed IS NULL) AND lower(COALESCE(print_type,'bw')) != 'color' LIMIT 1`;
        const otherWaiting = db.prepare(otherSql).get();
        if (otherWaiting) {
          interCustomerHoldByQueue[qKey] = Date.now() + 15000;
        }
      }
    }
    res.json({ success: true, message: 'Marked printed successfully. Document retained for admin preview.' });
  } catch (err) {
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

app.post('/api/orders/:id/confirm-payment', (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    if (order.status !== 'pending') {
      return res.status(400).json({ error: `Order already ${order.status}` });
    }

    if (order.batch_id) {
      db.prepare('UPDATE orders SET status = ?, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE batch_id = ?').run('paid', order.batch_id);
    } else {
      db.prepare('UPDATE orders SET status = ?, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ?').run('paid', req.params.id);
    }

    res.json({ success: true, message: 'Payment confirmed. Waiting for admin approval.' });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Cash payment OTP generation — keeps order pending until Father verifies OTP at counter
app.post('/api/orders/:id/pay-cash', (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    const batchOrders = order.batch_id
      ? db.prepare('SELECT * FROM orders WHERE batch_id = ?').all(order.batch_id)
      : [order];
    const cashOtp = batchOrders.find(o => o.cash_otp && o.cash_otp_used === 0)?.cash_otp || generateUniqueCashOtp();
    const totalPrice = batchOrders.reduce((s, o) => s + (o.price || 0), 0);

    if (order.batch_id) {
      db.prepare(`
        UPDATE orders
        SET payment_method = 'cash',
            cash_otp = COALESCE(cash_otp, ?),
            cash_otp_used = COALESCE(cash_otp_used, 0),
            cash_otp_created_at = COALESCE(cash_otp_created_at, CURRENT_TIMESTAMP)
        WHERE batch_id = ? AND status = 'pending'
      `).run(cashOtp, order.batch_id);
    } else {
      db.prepare(`
        UPDATE orders
        SET payment_method = 'cash',
            cash_otp = COALESCE(cash_otp, ?),
            cash_otp_used = COALESCE(cash_otp_used, 0),
            cash_otp_created_at = COALESCE(cash_otp_created_at, CURRENT_TIMESTAMP)
        WHERE id = ? AND status = 'pending'
      `).run(cashOtp, req.params.id);
    }
    console.log(`Cash OTP ${cashOtp} issued for order ${req.params.id}. Awaiting counter verification.`);
    res.json({ success: true, status: order.status, cashOtp, price: totalPrice, message: 'Show code at counter & pay cash to start printing.' });
  } catch (err) {
    console.error('pay-cash error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});


// Razorpay: create an order for the total amount
app.post('/api/create-razorpay-order', (req, res) => {
  try {
    if (isShopClosed()) {
      return res.status(503).json({ error: 'Shop is temporarily closed / on break. Please wait before paying.' });
    }
    if (!razorpay) {
      return res.status(503).json({ error: 'Razorpay is not configured on this server' });
    }

    const { amount, orderIds } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Invalid amount' });

    const options = {
      amount: Math.round(amount * 100), // convert to paise
      currency: 'INR',
      receipt: 'order_' + Date.now(),
      payment_capture: 1
    };

    razorpay.orders.create(options, (err, order) => {
      if (err) {
        console.error('Razorpay create order error:', err);
        return res.status(500).json({ error: 'Failed to create Razorpay order' });
      }
      // Store razorpay_order_id on each order row for verification
      if (Array.isArray(orderIds)) {
        const stmt = db.prepare('UPDATE orders SET razorpay_order_id = ? WHERE id = ?');
        for (const oid of orderIds) {
          stmt.run(order.id, oid);
        }
      }
      // Log key status (without exposing the full key) for debugging
      console.log('Returning order ID:', order.id, '| key_id present:', !!RAZORPAY_KEY_ID);
      // Include key_id in response so frontend never needs hardcoded keys
      if (!RAZORPAY_KEY_ID) {
        return res.status(500).json({ error: 'Razorpay Key ID is not configured on the server' });
      }
      res.json({ razorpayOrderId: order.id, amount: options.amount, currency: options.currency, key_id: RAZORPAY_KEY_ID });
    });
  } catch (err) {
    console.error('Razorpay order error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Razorpay: verify payment signature and mark orders paid
app.post('/api/verify-razorpay-payment', async (req, res) => {
  try {
    if (!razorpay) {
      return res.status(503).json({ error: 'Razorpay is not configured on this server' });
    }

    const { razorpayOrderId, razorpayPaymentId, razorpaySignature, orderIds } = req.body;
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return res.status(400).json({ error: 'Missing payment details' });
    }

    // Verify payment signature using HMAC SHA256 with the key secret
    const body = razorpayOrderId + '|' + razorpayPaymentId;
    const expectedSig = crypto.createHmac('sha256', RAZORPAY_KEY_SECRET).update(body).digest('hex');

    if (expectedSig !== razorpaySignature) {
      // Signature does not match — mark orders as payment_failed
      if (Array.isArray(orderIds)) {
        for (const oid of orderIds) {
          db.prepare('UPDATE orders SET status = ? WHERE id = ? AND status = ?').run('payment_failed', oid, 'pending');
        }
      }
      return res.status(400).json({ error: 'Payment verification failed (signature mismatch)' });
    }

    // Signature verified — mark all associated orders as paid
    const BW_PRINTER = getActiveBwPrinterName();
    const COLOR_PRINTER = getActiveColorPrinterName();

    // Check auto-print setting
    const autoPrintRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('razorpay_autoprint_enabled');
    const autoPrintEnabled = autoPrintRow ? autoPrintRow.value === '1' : true; // default ON

    if (Array.isArray(orderIds)) {
      for (const oid of orderIds) {
        db.prepare('UPDATE orders SET status = ?, razorpay_order_id = ?, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ? AND status = ?').run('paid', razorpayOrderId, oid, 'pending');

        // Auto-accept and print only if enabled
        if (autoPrintEnabled) {
          const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(oid);
          if (order) {
            tracker.unmarkOrderPrinted(oid);
            db.prepare('UPDATE orders SET status = ?, is_printed = 0, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ?').run('accepted', oid);
            const printer = await resolvePrinterName(order.printer_name, order.print_type === 'color');
            db.prepare('UPDATE orders SET printer_name = ? WHERE id = ?').run(printer, oid);
            if (process.platform === 'win32') {
              try {
                const printers = await getPrintersHidden();
                const hasPrinter = printers.some(p => matchPrinter(p.name, printer));
                if (hasPrinter) {
                  tracker.markOrderPrinted(oid);
                  if (order.is_id_copy) {
                    const frontPath = path.join(__dirname, 'uploads', order.file_path);
                    const backPath = order.back_file_path ? path.join(__dirname, 'uploads', order.back_file_path) : '';
                    const combinedPath = path.join(__dirname, 'uploads', 'combined_' + order.file_path);
                    await runPsScript(path.join(__dirname, 'combine-idcopy.ps1'), { frontPath, backPath, outputPath: combinedPath });
                    await printFile(combinedPath, 'combined_' + order.file_name, printer, order.print_type, order.print_side, order.page_range, order.copies, order.orientation);
                  } else {
                    await printFile(path.join(__dirname, 'uploads', order.file_path), order.file_name, printer, order.print_type, order.print_side, order.page_range, order.copies, order.orientation);
                  }
                }
              } catch (e) {
                console.error('Razorpay auto-print error:', e.message);
              }
            }
          }
        }
      }
    }

    res.json({ success: true, message: autoPrintEnabled ? 'Payment verified. Printing started.' : 'Payment verified. Waiting for admin approval.' });
  } catch (err) {
    console.error('Razorpay verify error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Cashfree: create order & get payment_session_id
app.post('/api/create-cashfree-order', async (req, res) => {
  try {
    if (isShopClosed()) {
      return res.status(503).json({ error: 'Shop is temporarily closed / on break. Please wait before paying.' });
    }
    if (!CASHFREE_APP_ID || !CASHFREE_SECRET_KEY) {
      return res.status(503).json({ error: 'Cashfree Payment Gateway is not configured on this server' });
    }

    const { amount, orderIds, customerName, customerMobile } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Invalid amount' });

    const cashfreeOrderId = 'CF_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
    const amountVal = Number(amount).toFixed(2);

    const hostHeader = req.get('host') || 'localhost:3000';
    const isLocal = hostHeader.includes('localhost') || hostHeader.includes('127.0.0.1');
    const proto = isLocal ? (req.headers['x-forwarded-proto'] || 'http') : 'https';
    const baseUrl = `${proto}://${hostHeader}`;
    const returnUrl = `${baseUrl}/api/verify-cashfree-payment?order_id={order_id}`;

    const postData = JSON.stringify({
      order_id: cashfreeOrderId,
      order_amount: parseFloat(amountVal),
      order_currency: 'INR',
      customer_details: {
        customer_id: 'cust_' + Date.now(),
        customer_name: customerName || 'Customer',
        customer_phone: customerMobile && customerMobile.length >= 10 ? customerMobile : '9999999999'
      },
      order_meta: {
        return_url: returnUrl
      }
    });

    const host = CASHFREE_ENV === 'PROD' || CASHFREE_ENV === 'PRODUCTION' ? 'api.cashfree.com' : 'sandbox.cashfree.com';
    const options = {
      hostname: host,
      port: 443,
      path: '/pg/orders',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-client-id': CASHFREE_APP_ID,
        'x-client-secret': CASHFREE_SECRET_KEY,
        'x-api-version': '2023-08-01',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    const request = https.request(options, (response) => {
      let result = '';
      response.on('data', (chunk) => { result += chunk; });
      response.on('end', () => {
        try {
          const resObj = JSON.parse(result);
          if (resObj.payment_session_id) {
            if (Array.isArray(orderIds)) {
              const stmt = db.prepare('UPDATE orders SET cashfree_order_id = ?, payment_method = ? WHERE id = ?');
              for (const oid of orderIds) {
                stmt.run(cashfreeOrderId, 'cashfree', oid);
              }
            }
            return res.json({
              success: true,
              cashfreeOrderId: cashfreeOrderId,
              paymentSessionId: resObj.payment_session_id,
              environment: CASHFREE_ENV
            });
          } else {
            console.error('Cashfree order creation error:', result);
            return res.status(500).json({ error: resObj.message || 'Failed to create Cashfree order session' });
          }
        } catch (e) {
          console.error('Cashfree response parse error:', e);
          return res.status(500).json({ error: 'Invalid response from Cashfree API' });
        }
      });
    });

    request.on('error', (err) => {
      console.error('Cashfree request error:', err);
      return res.status(500).json({ error: 'Failed to communicate with Cashfree' });
    });

    request.write(postData);
    request.end();

  } catch (err) {
    console.error('Cashfree order error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// Cashfree: verify order status (supports both GET return_url browser redirect & POST API call)
app.all('/api/verify-cashfree-payment', async (req, res) => {
  try {
    if (!CASHFREE_APP_ID || !CASHFREE_SECRET_KEY) {
      return res.status(503).json({ error: 'Cashfree Payment Gateway is not configured on this server' });
    }

    const { cashfreeOrderId, orderIds } = req.body || {};
    const cfOrderId = cashfreeOrderId || req.query.order_id;

    if (!cfOrderId) {
      if (req.method === 'GET') return res.redirect('/?payment=failed&error=missing_order_id');
      return res.status(400).json({ error: 'Missing Cashfree Order ID' });
    }

    const host = CASHFREE_ENV === 'PROD' || CASHFREE_ENV === 'PRODUCTION' ? 'api.cashfree.com' : 'sandbox.cashfree.com';
    const options = {
      hostname: host,
      port: 443,
      path: `/pg/orders/${encodeURIComponent(cfOrderId)}`,
      method: 'GET',
      headers: {
        'x-client-id': CASHFREE_APP_ID,
        'x-client-secret': CASHFREE_SECRET_KEY,
        'x-api-version': '2023-08-01'
      }
    };

    const request = https.request(options, (response) => {
      let result = '';
      response.on('data', (chunk) => { result += chunk; });
      response.on('end', async () => {
        try {
          const resObj = JSON.parse(result);
          if (resObj.order_status === 'PAID') {
            const BW_PRINTER = getActiveBwPrinterName();
            const COLOR_PRINTER = getActiveColorPrinterName();

            const autoPrintRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('razorpay_autoprint_enabled');
            const autoPrintEnabled = autoPrintRow ? autoPrintRow.value === '1' : true;

            const targetOrderIds = Array.isArray(orderIds) && orderIds.length > 0 ? orderIds : [];
            if (targetOrderIds.length === 0) {
              const rows = db.prepare('SELECT id FROM orders WHERE cashfree_order_id = ?').all(cfOrderId);
              targetOrderIds.push(...rows.map(r => r.id));
            }

            for (const oid of targetOrderIds) {
              db.prepare('UPDATE orders SET status = ?, payment_method = ?, cashfree_order_id = ?, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ?')
                .run('paid', 'cashfree', cfOrderId, oid);

              if (autoPrintEnabled) {
                const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(oid);
                if (order) {
                  tracker.unmarkOrderPrinted(oid);
                  db.prepare('UPDATE orders SET status = ?, is_printed = 0, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ?').run('accepted', oid);
                  const printer = await resolvePrinterName(order.printer_name, order.print_type === 'color');
                  db.prepare('UPDATE orders SET printer_name = ? WHERE id = ?').run(printer, oid);
                  if (process.platform === 'win32') {
                    try {
                      const printers = await getPrintersHidden();
                      const hasPrinter = printers.some(p => matchPrinter(p.name, printer));
                      if (hasPrinter) {
                        tracker.markOrderPrinted(oid);
                        if (order.is_id_copy) {
                          const frontPath = path.join(__dirname, 'uploads', order.file_path);
                          const backPath = order.back_file_path ? path.join(__dirname, 'uploads', order.back_file_path) : '';
                          const combinedPath = path.join(__dirname, 'uploads', 'combined_' + order.file_path);
                          await runPsScript(path.join(__dirname, 'combine-idcopy.ps1'), { frontPath, backPath, outputPath: combinedPath });
                          await printFile(combinedPath, 'combined_' + order.file_name, printer, order.print_type, order.print_side, order.page_range, order.copies, order.orientation);
                        } else {
                          await printFile(path.join(__dirname, 'uploads', order.file_path), order.file_name, printer, order.print_type, order.print_side, order.page_range, order.copies, order.orientation);
                        }
                      }
                    } catch (e) {
                      console.error('Cashfree auto-print error:', e.message);
                    }
                  }
                }
              }
            }

            if (req.method === 'GET') {
              return res.redirect('/?payment=success&order_id=' + encodeURIComponent(cfOrderId));
            }
            return res.json({ success: true, message: autoPrintEnabled ? 'Cashfree payment verified. Printing started.' : 'Cashfree payment verified. Waiting for admin approval.' });
          } else {
            if (req.method === 'GET') {
              return res.redirect('/?payment=failed&status=' + encodeURIComponent(resObj.order_status || 'PENDING'));
            }
            return res.status(400).json({ error: 'Payment status is ' + (resObj.order_status || 'PENDING') });
          }
        } catch (e) {
          console.error('Cashfree verify parse error:', e);
          if (req.method === 'GET') return res.redirect('/?payment=failed&error=parse_error');
          return res.status(500).json({ error: 'Invalid response from Cashfree API' });
        }
      });
    });

    request.on('error', (err) => {
      console.error('Cashfree verify request error:', err);
      if (req.method === 'GET') return res.redirect('/?payment=failed&error=network_error');
      return res.status(500).json({ error: 'Failed to communicate with Cashfree' });
    });

    request.end();

  } catch (err) {
    console.error('Cashfree verify error:', err);
    if (req.method === 'GET') return res.redirect('/?payment=failed&error=server_error');
    res.status(500).json({ error: 'Server error' });
  }
});

// Background polling worker: Automatically verifies pending Cashfree payments every 8 seconds
// (Solves issue where customer closes tab/browser after UPI payment before JS callback fires)
function autoCheckPendingCashfreeOrders() {
  if (!CASHFREE_APP_ID || !CASHFREE_SECRET_KEY) return;
  try {
    const pendingOrders = db.prepare(`
      SELECT DISTINCT cashfree_order_id 
      FROM orders 
      WHERE status = 'pending' 
        AND cashfree_order_id IS NOT NULL 
        AND created_at >= datetime('now', '-30 minutes')
    `).all();

    for (const row of pendingOrders) {
      const cfOrderId = row.cashfree_order_id;
      if (!cfOrderId) continue;

      const host = (CASHFREE_ENV === 'PROD' || CASHFREE_ENV === 'PRODUCTION') ? 'api.cashfree.com' : 'sandbox.cashfree.com';
      const options = {
        hostname: host,
        port: 443,
        path: `/pg/orders/${encodeURIComponent(cfOrderId)}`,
        method: 'GET',
        headers: {
          'x-client-id': CASHFREE_APP_ID,
          'x-client-secret': CASHFREE_SECRET_KEY,
          'x-api-version': '2023-08-01'
        }
      };

      const req = https.request(options, (response) => {
        let result = '';
        response.on('data', (chunk) => { result += chunk; });
        response.on('end', async () => {
          try {
            const resObj = JSON.parse(result);
            if (resObj && resObj.order_status === 'PAID') {
              console.log(`[CASHFREE AUTO-POLL] Verified PAID order ${cfOrderId}. Auto-accepting & printing...`);

              const autoPrintRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('razorpay_autoprint_enabled');
              const autoPrintEnabled = autoPrintRow ? autoPrintRow.value === '1' : true;

              const targetOrders = db.prepare('SELECT * FROM orders WHERE cashfree_order_id = ? AND status = ?').all(cfOrderId, 'pending');

              for (const order of targetOrders) {
                db.prepare('UPDATE orders SET status = ?, payment_method = ?, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ?').run('paid', 'cashfree', order.id);

                if (autoPrintEnabled) {
                  tracker.unmarkOrderPrinted(order.id);
                  db.prepare('UPDATE orders SET status = ?, is_printed = 0, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ?').run('accepted', order.id);
                  const printer = await resolvePrinterName(order.printer_name, order.print_type === 'color');
                  db.prepare('UPDATE orders SET printer_name = ? WHERE id = ?').run(printer, order.id);
                  if (process.platform === 'win32') {
                    try {
                      const printers = await getPrintersHidden();
                      const hasPrinter = printers.some(p => matchPrinter(p.name, printer));
                      if (hasPrinter) {
                        tracker.markOrderPrinted(order.id);
                        if (order.is_id_copy) {
                          const frontPath = path.join(__dirname, 'uploads', order.file_path);
                          const backPath = order.back_file_path ? path.join(__dirname, 'uploads', order.back_file_path) : '';
                          const combinedPath = path.join(__dirname, 'uploads', 'combined_' + order.file_path);
                          await runPsScript(path.join(__dirname, 'combine-idcopy.ps1'), { frontPath, backPath, outputPath: combinedPath });
                          await printFile(combinedPath, 'combined_' + order.file_name, printer, order.print_type, order.print_side, order.page_range, order.copies, order.orientation);
                        } else {
                          await printFile(path.join(__dirname, 'uploads', order.file_path), order.file_name, printer, order.print_type, order.print_side, order.page_range, order.copies, order.orientation);
                        }
                      }
                    } catch (e) {
                      console.error('Cashfree auto-poll print error:', e.message);
                    }
                  }
                }
              }
            }
          } catch (e) { }
        });
      });
      req.on('error', () => { });
      req.end();
    }
  } catch (e) { }
}

setInterval(autoCheckPendingCashfreeOrders, 2000);

// ---------------------------------------------------------------------------
// Public /api/admin/* endpoints (accessible without admin token — for
// local-printer.js agent and Razorpay auto-print setting)
// ---------------------------------------------------------------------------
app.get('/api/admin/orders', (req, res) => {
  try {
    const { status, unprinted, limit } = req.query;
    const isAgentQueuePoll = status === 'accepted' && (unprinted === '1' || unprinted === 'true');
    const isAgentPredownloadPoll = status === 'pending' && limit === '15' && !req.headers['x-admin-token'];
    if (isAgentQueuePoll || isAgentPredownloadPoll) {
      markPrintAgentAlive();
    }
    if (isAgentQueuePoll && isKioskPrintPaused()) {
      return res.json([]);
    }
    let query = 'SELECT * FROM orders WHERE 1=1';
    const params = [];

    if (status) {
      query += ' AND status = ?';
      params.push(status);
    }
    if (unprinted === '1' || unprinted === 'true') {
      query += ' AND (is_printed = 0 OR is_printed IS NULL)';
    }
    if (unprinted === '1' || unprinted === 'true' || req.query.order === 'asc') {
      query += ' ORDER BY COALESCE(paid_at, created_at) ASC, rowid ASC';
    } else {
      query += ' ORDER BY COALESCE(paid_at, created_at) DESC, rowid DESC';
    }
    if (limit) {
      query += ' LIMIT ?';
      params.push(parseInt(limit, 10));
    }

    const orders = db.prepare(query).all(...params);
    res.json(orders);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/admin/autoprint', (req, res) => {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('razorpay_autoprint_enabled');
    res.json({ enabled: row ? row.value === '1' : true });
  } catch (err) {
    res.json({ enabled: true });
  }
});

app.post('/api/admin/autoprint', (req, res) => {
  try {
    const { enabled } = req.body;
    const val = enabled ? '1' : '0';
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('razorpay_autoprint_enabled', val);
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('autoprint_enabled', val);
    res.json({ success: true, enabled: !!enabled });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/admin/printer-config', (req, res) => {
  try {
    const bwPrinter = getActiveBwPrinterName();
    const colorPrinter = getActiveColorPrinterName();
    res.json({ bwPrinter, colorPrinter });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/admin/select-printer', (req, res) => {
  try {
    const { bwPrinter, colorPrinter } = req.body;
    const cfg = updatePrinterConfigFile({ bwPrinter, colorPrinter });
    console.log('[PRINTER] Printer config updated:', cfg);
    res.json({ success: true, ...cfg });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update printer config' });
  }
});

let lastPrinterHeartbeat = { timestamp: 0, printers: [] };
let lastAgentPollAt = 0;

function markPrintAgentAlive() {
  lastAgentPollAt = Date.now();
}

function getPrintAgentLastSeenMs() {
  return Math.max(lastPrinterHeartbeat.timestamp || 0, lastAgentPollAt || 0);
}

app.post('/api/printer-heartbeat', (req, res) => {
  try {
    const { printers } = req.body;
    if (Array.isArray(printers)) {
      lastPrinterHeartbeat = {
        timestamp: Date.now(),
        printers: printers
      };
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Heartbeat failed' });
  }
});

app.get('/api/admin/razorpay-autoprint', (req, res) => {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('razorpay_autoprint_enabled');
    res.json({ enabled: row ? row.value === '1' : true });
  } catch (err) {
    res.json({ enabled: true });
  }
});

app.post('/api/admin/razorpay-autoprint', (req, res) => {
  try {
    const { enabled } = req.body;
    const val = enabled ? '1' : '0';
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('razorpay_autoprint_enabled', val);
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('autoprint_enabled', val);
    res.json({ success: true, enabled: !!enabled });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
// Admin Auth Middleware — protects all remaining /api/admin/* routes.
// Login, verify, logout, and the public endpoints above are exempt.
// ---------------------------------------------------------------------------
app.use('/api/admin', (req, res, next) => {
  if (req.path === '/login' || req.path === '/verify' || req.path === '/logout') {
    return next();
  }
  const token = req.headers['x-admin-token'];
  if (!token || !activeAdminTokens.has(token)) {
    return res.status(401).json({ error: 'Not authenticated. Please log in.' });
  }
  next();
});

async function printFile(filePath, fileName, printer, printType, printSide, pageRange, copies, orientation) {
  const ext = path.extname(fileName).toLowerCase();
  const isPdf = ext === '.pdf';
  const isImage = ['.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp', '.bmp'].includes(ext);
  const copyNum = Math.max(1, parseInt(copies) || 1);
  const orient = (orientation || 'portrait').toLowerCase();
  if (isPdf) {
    const opts = {
      printer,
      monochrome: printType === 'bw',
      side: printSide === 'both' ? 'duplex' : 'simplex',
      copies: copyNum,
      orientation: orient,
      paperSize: 'A4'
    };
    const cleanRange = sanitizePageRange(pageRange);
    if (cleanRange && cleanRange !== 'all') opts.pages = cleanRange;
    console.log(`[PRINT] File: ${fileName} | Type: ${printType} | Side: ${printSide} | Pages: ${cleanRange} | Copies: ${copyNum} | Orientation: ${orient}`);
    const sigPrep = await prepareVerifiedPdfPathServer(filePath, fileName);
    try {
      await printPdfSilent(sigPrep.path, opts);
    } finally {
      if (sigPrep.tempVerifiedPath && fs.existsSync(sigPrep.tempVerifiedPath)) {
        try { fs.unlinkSync(sigPrep.tempVerifiedPath); } catch (e) {}
      }
    }
  } else if (isImage) {
    let targetImgPath = filePath;
    let tempHeicJpg = null;
    if (ext === '.heic' || ext === '.heif' || heicHelper.isHeicFile(filePath)) {
      const hRes = await heicHelper.ensurePrintableImagePath(filePath, filePath + '_' + Date.now() + '.heic.jpg');
      targetImgPath = hRes.path;
      tempHeicJpg = hRes.convertedTempPath;
    }
    try {
      const imgParams = { filePath: targetImgPath, printerName: printer, copies: copyNum, orientation: orient };
      await runPsScript(path.join(__dirname, 'print-image.ps1'), imgParams);
    } finally {
      if (tempHeicJpg && fs.existsSync(tempHeicJpg)) {
        try { fs.unlinkSync(tempHeicJpg); } catch (e) {}
      }
    }
  } else {
    await execP('print /D:"' + printer + '" "' + filePath + '"');
  }
}

async function acceptAndPrintBatchOrders(batchOrders, payMethod, explicitPrinter) {
  let count = 0;
  const acceptedList = [];
  for (const bOrder of batchOrders) {
    if (['paid', 'payment_failed', 'pending', 'created'].includes(bOrder.status)) {
      tracker.unmarkOrderPrinted(bOrder.id);
      const finalPayMethod = (['payment_failed', 'pending', 'created'].includes(bOrder.status)) ? payMethod : (bOrder.payment_method || payMethod);
      db.prepare("UPDATE orders SET status = 'accepted', payment_method = ?, cash_otp_used = 1, is_printed = 0, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ?").run(finalPayMethod, bOrder.id);

      const printer = await resolvePrinterName(explicitPrinter || bOrder.printer_name, bOrder.print_type === 'color');
      db.prepare('UPDATE orders SET printer_name = ? WHERE id = ?').run(printer, bOrder.id);
      bOrder.resolvedPrinter = printer;
      acceptedList.push(bOrder);
      count++;
    }
  }

  if (process.env.DISABLE_PHYSICAL_PRINT === '1') {
    return count;
  }

  try {
    const printers = await getPrintersHidden();
    const printerGroups = new Map();
    for (const bOrder of acceptedList) {
      const hasPrinter = printers.some(p => matchPrinter(p.name, bOrder.resolvedPrinter));
      if (hasPrinter) {
        if (!printerGroups.has(bOrder.resolvedPrinter)) {
          printerGroups.set(bOrder.resolvedPrinter, []);
        }
        printerGroups.get(bOrder.resolvedPrinter).push(bOrder);
      }
    }

    for (const [printer, groupOrders] of printerGroups.entries()) {
      if (groupOrders.length === 1) {
        const bOrder = groupOrders[0];
        tracker.markOrderPrinted(bOrder.id);
        if (bOrder.is_id_copy) {
          const frontPath = path.join(__dirname, 'uploads', bOrder.file_path);
          const backPath = bOrder.back_file_path ? path.join(__dirname, 'uploads', bOrder.back_file_path) : '';
          const combinedPath = path.join(__dirname, 'uploads', 'combined_' + bOrder.file_path);
          await runPsScript(path.join(__dirname, 'combine-idcopy.ps1'), { frontPath, backPath, outputPath: combinedPath });
          await printFile(combinedPath, 'combined_' + bOrder.file_name, printer, bOrder.print_type, bOrder.print_side, bOrder.page_range, bOrder.copies, bOrder.orientation);
        } else {
          await printFile(path.join(__dirname, 'uploads', bOrder.file_path), bOrder.file_name, printer, bOrder.print_type, bOrder.print_side, bOrder.page_range, bOrder.copies, bOrder.orientation);
        }
      } else if (groupOrders.length > 1) {
        // COMBINE MULTI-FILE ORDER INTO A SINGLE CONTINUOUS PRINT JOB!
        groupOrders.forEach(o => tracker.markOrderPrinted(o.id));
        const itemsToCombine = [];
        const tempVerifiedFiles = [];
        for (const bOrder of groupOrders) {
          let itemPath = path.join(__dirname, 'uploads', bOrder.file_path);
          let backPath = bOrder.back_file_path ? path.join(__dirname, 'uploads', bOrder.back_file_path) : '';
          const itemExt = path.extname(bOrder.file_name).toLowerCase();
          if (itemExt === '.pdf') {
            const sPrep = await prepareVerifiedPdfPathServer(itemPath, bOrder.id);
            if (sPrep.tempVerifiedPath) {
              itemPath = sPrep.path;
              tempVerifiedFiles.push(sPrep.tempVerifiedPath);
            }
          }
          itemsToCombine.push({
            filePath: itemPath,
            fileName: bOrder.file_name,
            ext: itemExt,
            isIdCopy: !!bOrder.is_id_copy,
            runIdCombine: !!bOrder.is_id_copy,
            backFilePath: backPath,
            pageRange: bOrder.page_range,
            orientation: (bOrder.orientation || 'portrait').toLowerCase()
          });
        }

        const firstOrder = groupOrders[0];
        const isDuplex = groupOrders.some(o => o.print_side === 'both');
        const mergedPdfPath = path.join(__dirname, 'uploads', `merged_batch_${Date.now()}_${uuidv4().substring(0, 8)}.pdf`);

        await combiner.combineBatchFilesToPdf(itemsToCombine, mergedPdfPath, { isDuplex });
        for (const tvf of tempVerifiedFiles) {
          if (fs.existsSync(tvf)) {
            try { fs.unlinkSync(tvf); } catch (e) {}
          }
        }
        const copyNum = Math.max(1, parseInt(firstOrder.copies) || 1);
        const orient = (firstOrder.orientation || 'portrait').toLowerCase();

        const opts = {
          printer,
          monochrome: firstOrder.print_type === 'bw',
          side: isDuplex ? 'duplex' : 'simplex',
          copies: copyNum,
          orientation: orient,
          paperSize: 'A4',
          pagesPerSheet: firstOrder.pages_per_sheet || 1
        };
        console.log(`[SERVER BATCH PRINT] Printing merged customer batch (${groupOrders.length} files) to ${printer}`);
        await printPdfSilent(mergedPdfPath, opts);
        if (fs.existsSync(mergedPdfPath)) {
          try { fs.unlinkSync(mergedPdfPath); } catch (e) { }
        }
      }
    }
  } catch (e) {
    console.error('Accept direct print error:', e.message);
  }
  return count;
}

app.post('/api/admin/orders/:id/accept', async (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    let batchOrders = [order];
    if (order.batch_id) {
      batchOrders = db.prepare('SELECT * FROM orders WHERE batch_id = ?').all(order.batch_id);
    } else if (order.cashfree_order_id) {
      batchOrders = db.prepare('SELECT * FROM orders WHERE cashfree_order_id = ?').all(order.cashfree_order_id);
    } else if (order.razorpay_order_id) {
      batchOrders = db.prepare('SELECT * FROM orders WHERE razorpay_order_id = ?').all(order.razorpay_order_id);
    }

    const payMethod = (req.body && req.body.paymentMethod) || 'cash';
    const explicitPrinter = req.body && req.body.printer;
    const count = await acceptAndPrintBatchOrders(batchOrders, payMethod, explicitPrinter);

    res.json({ success: true, message: `Accepted ${count} order file(s)` });
  } catch (err) {
    console.error('Accept batch error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
// Father's Cash OTP Verification APIs
// ---------------------------------------------------------------------------
function findCashBatchByOtp(rawOtp) {
  const otp = String(rawOtp || '').replace(/\D/g, '').trim();
  if (otp.length !== 4) return { error: 'Enter 4-digit code', status: 400 };
  const rows = db.prepare(`
    SELECT * FROM orders
    WHERE cash_otp = ?
    ORDER BY created_at DESC, rowid DESC
  `).all(otp);
  if (!rows || rows.length === 0) {
    return { error: 'Wrong Code! Please check customer phone.', status: 404 };
  }
  const latest = rows[0];
  const latestKey = latest.batch_id || latest.id;
  const batchOrders = rows.filter(r => (r.batch_id || r.id) === latestKey);

  if (batchOrders.every(o => o.cash_otp_used === 1 || o.status === 'accepted')) {
    return { error: 'Already Printed! This code was already used.', alreadyUsed: true, status: 409, batchOrders };
  }
  if (batchOrders.some(o => o.status === 'rejected')) {
    return { error: 'This order was cancelled.', status: 410 };
  }
  // Expire unused OTP after 4 hours
  const createdMs = new Date((latest.cash_otp_created_at || latest.created_at || '') + 'Z').getTime();
  if (Number.isFinite(createdMs) && (Date.now() - createdMs) > 4 * 60 * 60 * 1000) {
    return { error: 'Code expired. Ask customer to re-upload.', status: 410 };
  }
  return { otp, batchOrders };
}

app.post('/api/cash/lookup-otp', (req, res) => {
  try {
    const found = findCashBatchByOtp(req.body && req.body.otp);
    if (found.error) {
      return res.status(found.status || 400).json({ error: found.error, alreadyUsed: !!found.alreadyUsed });
    }
    const { otp, batchOrders } = found;
    const first = batchOrders[0];
    const totalPrice = Math.round(batchOrders.reduce((s, o) => s + (o.price || 0), 0));
    const totalPages = batchOrders.reduce((s, o) => s + (Math.max(1, parseInt(o.effective_pages || o.page_count, 10) || 1) * Math.max(1, parseInt(o.copies, 10) || 1)), 0);
    const hasColor = batchOrders.some(o => o.print_type === 'color');
    const isDuplex = batchOrders.some(o => o.print_side === 'both');
    const activeBw = getActiveBwPrinterName().toLowerCase();
    const printerLabel = hasColor ? 'Color' : (activeBw.includes('konica') || activeBw.includes('205i') ? 'Konica' : 'Kyocera');
    return res.json({
      found: true,
      otp,
      customerName: first.customer_name || 'Customer',
      totalPrice,
      fileCount: batchOrders.length,
      totalPages,
      printType: hasColor ? 'Color' : 'B&W',
      isDuplex,
      printerLabel,
      createdAt: first.created_at
    });
  } catch (err) {
    console.error('Cash lookup error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/cash/confirm-otp', async (req, res) => {
  try {
    const found = findCashBatchByOtp(req.body && req.body.otp);
    if (found.error) {
      return res.status(found.status || 400).json({ error: found.error, alreadyUsed: !!found.alreadyUsed });
    }
    const { otp, batchOrders } = found;
    const first = batchOrders[0];
    const totalPrice = Math.round(batchOrders.reduce((s, o) => s + (o.price || 0), 0));
    const count = await acceptAndPrintBatchOrders(batchOrders, 'cash', null);
    const hasColor = batchOrders.some(o => o.print_type === 'color');
    const resolvedPrinter = first.resolvedPrinter || first.printer_name || (hasColor ? getActiveColorPrinterName() : getActiveBwPrinterName());
    console.log(`[CASH OTP] Verified #${otp} for "${first.customer_name}" (₹${totalPrice}, ${count} files) -> Accepted & Sent to Auto-Print`);
    return res.json({
      success: true,
      batchKey: first.batch_id || first.id,
      otp,
      customerName: first.customer_name || 'Customer',
      totalPrice,
      fileCount: batchOrders.length,
      acceptedCount: count,
      printType: hasColor ? 'color' : 'bw',
      printerName: resolvedPrinter
    });
  } catch (err) {
    console.error('Cash confirm error:', err);
    return res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

function groupCashOrderBatches(rows) {
  const groups = new Map();
  for (const r of rows) {
    const k = r.batch_id || r.id;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const list = [];
  for (const [batchKey, batch] of groups.entries()) {
    const first = batch[0];
    const isCash = first.payment_method === 'cash';
    list.push({
      batchKey,
      orderId: first.id,
      otp: first.cash_otp || '',
      customerName: first.customer_name || 'Customer',
      mobileNumber: first.mobile_number || '',
      fileName: batch.length > 1 ? `${batch.length} Files (${first.file_name})` : (first.file_name || 'Document'),
      fileUrl: first.file_path ? ('/uploads/' + encodeURIComponent(first.file_path)) : '',
      backFileUrl: first.back_file_path ? ('/uploads/' + encodeURIComponent(first.back_file_path)) : '',
      isIdCopy: !!first.is_id_copy,
      paymentMethod: isCash ? 'cash' : 'online',
      printType: batch.some(o => o.print_type === 'color') ? 'color' : 'bw',
      isPrinted: batch.every(o => o.is_printed === 1) ? 1 : 0,
      reprintCount: Math.max(...batch.map(o => o.reprint_count || 0)),
      totalPrice: Math.round(batch.reduce((s, o) => s + (o.price || 0), 0)),
      fileCount: batch.length,
      files: batch.map(o => ({
        id: o.id,
        fileName: o.file_name || 'Document',
        fileUrl: o.file_path ? ('/uploads/' + encodeURIComponent(o.file_path)) : '',
        backFileUrl: o.back_file_path ? ('/uploads/' + encodeURIComponent(o.back_file_path)) : '',
        isIdCopy: !!o.is_id_copy
      })),
      paidAt: first.paid_at || first.created_at,
      createdAt: first.created_at
    });
  }
  return list;
}

app.get('/api/cash/pending', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT * FROM orders
      WHERE payment_method = 'cash'
        AND status IN ('pending', 'paid')
        AND cash_otp IS NOT NULL
        AND cash_otp_used = 0
        AND COALESCE(cash_otp_created_at, created_at) >= datetime('now', '-4 hours')
      ORDER BY created_at DESC, rowid DESC
    `).all();
    res.json(groupCashOrderBatches(rows));
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/cash/transactions', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT * FROM orders
      WHERE status = 'accepted'
        AND date(COALESCE(paid_at, created_at), 'localtime') = date('now', 'localtime')
      ORDER BY COALESCE(paid_at, created_at) DESC, rowid DESC
      LIMIT 160
    `).all();
    const list = groupCashOrderBatches(rows);
    let totalCollected = 0;
    let onlineCollected = 0;
    let cashCount = 0;
    let onlineCount = 0;
    for (const item of list) {
      if (item.paymentMethod === 'cash') {
        totalCollected += item.totalPrice || 0;
        cashCount++;
      } else {
        onlineCollected += item.totalPrice || 0;
        onlineCount++;
      }
    }
    res.json({
      totalCollected,
      onlineCollected,
      combinedTotal: totalCollected + onlineCollected,
      cashCount,
      onlineCount,
      count: list.length,
      items: list
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Lightweight shop alert feed for Cash UI (so phone chimes & announces printer alerts just like Admin)
app.get('/api/cash/alerts', (req, res) => {
  try {
    const bwPrinter = getActiveBwPrinterName();
    const colorPrinter = getActiveColorPrinterName();
    const rows = db.prepare(`
      SELECT id, batch_id, customer_name, status, payment_method, print_type, printer_name, is_printed, reprint_count, price, cash_otp, created_at, paid_at
      FROM orders
      WHERE (
        status IN ('paid', 'accepted')
        OR (payment_method = 'cash' AND status = 'pending' AND cash_otp IS NOT NULL AND cash_otp_used = 0)
      )
      AND COALESCE(paid_at, created_at) >= datetime('now', '-20 minutes')
      ORDER BY COALESCE(paid_at, created_at) DESC, rowid DESC
      LIMIT 60
    `).all();

    const groups = new Map();
    for (const r of rows) {
      const k = r.batch_id || r.id;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }

    const alerts = [];
    for (const [batchKey, batch] of groups.entries()) {
      const first = batch[0];
      const hasColor = batch.some(o => o.print_type === 'color');
      const allAccepted = batch.every(o => o.status === 'accepted');
      const allPrinted = allAccepted && batch.every(o => o.is_printed === 1);
      const anyPaid = batch.some(o => o.status === 'paid' || o.status === 'accepted');
      const reprintCount = Math.max(...batch.map(o => o.reprint_count || 0));
      alerts.push({
        batchKey,
        customerName: first.customer_name || 'Customer',
        status: allAccepted ? 'accepted' : (anyPaid ? 'paid' : 'pending'),
        paymentMethod: first.payment_method || 'cashfree',
        printType: hasColor ? 'color' : 'bw',
        printerName: first.printer_name || (hasColor ? colorPrinter : bwPrinter),
        isPrinted: allPrinted ? 1 : 0,
        reprintCount,
        totalPrice: Math.round(batch.reduce((s, o) => s + (o.price || 0), 0))
      });
    }
    res.json(alerts);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

function summarizeBatchForKiosk(batch, bwPrinterName, colorPrinterName) {
  const first = batch[0];
  let totalPages = 0;
  let isColor = false;
  let isDuplex = false;
  let totalPrice = 0;
  for (const o of batch) {
    const copies = Math.max(1, parseInt(o.copies, 10) || 1);
    totalPages += Math.max(1, parseInt(o.effective_pages || o.page_count, 10) || 1) * copies;
    totalPrice += (o.price || 0);
    if (o.print_type === 'color') isColor = true;
    if (o.print_side === 'both') isDuplex = true;
  }
  const activeJobInfo = getActiveJobForOrders(batch);
  const rawPrinter = first.printer_name || (isColor ? colorPrinterName : bwPrinterName);
  const pLower = String(rawPrinter || '').toLowerCase();
  const printerLabel = isColor ? 'Color' : (pLower.includes('konica') || pLower.includes('205i') ? 'Konica' : 'Kyocera');
  const pagesPrinted = (activeJobInfo && activeJobInfo.pagesPrinted) || 0;
  const estTotal = (activeJobInfo && activeJobInfo.totalPages) || totalPages;
  return {
    batchKey: first.batch_id || first.id,
    orderId: first.id,
    customerName: first.customer_name || 'Customer',
    mobileNumber: first.mobile_number || '',
    status: first.status || 'pending',
    cashOtp: first.cash_otp || '',
    totalPrice: Math.round(totalPrice),
    fileName: batch.length > 1 ? `${batch.length} Files (${first.file_name})` : (first.file_name || 'Document'),
    fileUrl: first.file_path ? ('/uploads/' + encodeURIComponent(first.file_path)) : '',
    backFileUrl: first.back_file_path ? ('/uploads/' + encodeURIComponent(first.back_file_path)) : '',
    isIdCopy: !!first.is_id_copy,
    files: batch.map(o => ({
      id: o.id,
      fileName: o.file_name || 'Document',
      fileUrl: o.file_path ? ('/uploads/' + encodeURIComponent(o.file_path)) : '',
      backFileUrl: o.back_file_path ? ('/uploads/' + encodeURIComponent(o.back_file_path)) : '',
      isIdCopy: !!o.is_id_copy
    })),
    fileCount: batch.length,
    totalPages,
    printType: isColor ? 'color' : 'bw',
    isDuplex,
    printerLabel,
    paymentMethod: first.payment_method === 'cash' ? 'cash' : 'online',
    printingStarted: Boolean(activeJobInfo),
    pagesPrinted,
    percent: estTotal > 0 ? Math.min(100, Math.round((pagesPrinted / estTotal) * 100)) : 0,
    reason: first.order_notes || '',
    reprintCount: Math.max(...batch.map(o => o.reprint_count || 0)),
    paidAt: first.paid_at || first.created_at
  };
}

app.get('/api/cash/kiosk/status', (req, res) => {
  try {
    const bwPrinterFull = getActiveBwPrinterName();
    const colorPrinterFull = getActiveColorPrinterName();
    const bwLower = bwPrinterFull.toLowerCase();
    const bwKey = (bwLower.includes('konica') || bwLower.includes('205i')) ? 'konica' : 'kyocera';
    const paused = isKioskPrintPaused();
    const lastSeen = getPrintAgentLastSeenMs();
    const hbAgeMs = lastSeen ? (Date.now() - lastSeen) : null;
    const agentOnline = hbAgeMs !== null && hbAgeMs < 15000;

    const unprintedRows = db.prepare(`
      SELECT * FROM orders
      WHERE status = 'accepted' AND (is_printed = 0 OR is_printed IS NULL)
      ORDER BY COALESCE(paid_at, created_at) ASC, rowid ASC
    `).all();
    const unprintedMap = new Map();
    for (const r of unprintedRows) {
      const k = r.batch_id || r.id;
      if (!unprintedMap.has(k)) unprintedMap.set(k, []);
      unprintedMap.get(k).push(r);
    }
    const queueBatches = Array.from(unprintedMap.values()).map(b => summarizeBatchForKiosk(b, bwPrinterFull, colorPrinterFull));

    const pendingRows = db.prepare(`
      SELECT * FROM orders
      WHERE status IN ('pending', 'paid', 'payment_failed', 'created')
        AND created_at >= datetime('now', '-12 hours')
      ORDER BY created_at DESC, rowid DESC
      LIMIT 60
    `).all();
    const pendingMap = new Map();
    for (const r of pendingRows) {
      const k = r.batch_id || r.id;
      if (!pendingMap.has(k)) pendingMap.set(k, []);
      pendingMap.get(k).push(r);
    }
    const pendingOrders = Array.from(pendingMap.values()).map(b => summarizeBatchForKiosk(b, bwPrinterFull, colorPrinterFull));

    const errorRows = db.prepare(`
      SELECT * FROM orders
      WHERE status = 'printer_error'
      ORDER BY created_at DESC, rowid DESC
      LIMIT 20
    `).all();
    const errMap = new Map();
    for (const r of errorRows) {
      const k = r.batch_id || r.id;
      if (!errMap.has(k)) errMap.set(k, []);
      errMap.get(k).push(r);
    }
    const errors = Array.from(errMap.values()).map(b => summarizeBatchForKiosk(b, bwPrinterFull, colorPrinterFull));

    const printedRows = db.prepare(`
      SELECT * FROM orders
      WHERE status = 'accepted' AND is_printed = 1
        AND date(COALESCE(paid_at, created_at), 'localtime') = date('now', 'localtime')
      ORDER BY COALESCE(paid_at, created_at) DESC, rowid DESC
      LIMIT 40
    `).all();
    const printedMap = new Map();
    for (const r of printedRows) {
      const k = r.batch_id || r.id;
      if (!printedMap.has(k)) printedMap.set(k, []);
      printedMap.get(k).push(r);
    }
    const recentPrinted = Array.from(printedMap.values()).slice(0, 12).map(b => summarizeBatchForKiosk(b, bwPrinterFull, colorPrinterFull));

    const hbPrinters = Array.isArray(lastPrinterHeartbeat.printers) ? lastPrinterHeartbeat.printers : [];
    const hasHbPrinters = hbPrinters.length > 0;
    const printerHealth = {
      hasData: hasHbPrinters,
      kyocera: hasHbPrinters ? hbPrinters.some(p => p && p.name && matchPrinter(p.name, 'Kyocera ECOSYS MA4000x KX')) : null,
      konica: hasHbPrinters ? hbPrinters.some(p => p && p.name && matchPrinter(p.name, 'KONICA MINOLTA 205i(36:33:9E)')) : null,
      color: hasHbPrinters ? hbPrinters.some(p => p && p.name && matchPrinter(p.name, colorPrinterFull)) : null
    };

    res.json({
      agentOnline,
      lastHeartbeatAgoSec: hbAgeMs !== null ? Math.max(0, Math.round(hbAgeMs / 1000)) : null,
      paused,
      shopClosed: isShopClosed(),
      onlineAutoPrint: isOnlineAutoPrintEnabled(),
      bwPrinter: bwKey,
      bwPrinterName: bwKey === 'konica' ? 'Konica Minolta 205i' : 'Kyocera ECOSYS MA4000x',
      printerHealth,
      activeJob: queueBatches[0] || null,
      queue: queueBatches.slice(1),
      queueCount: queueBatches.length,
      pendingOrders,
      pendingCount: pendingOrders.length,
      errors,
      recentPrinted
    });
  } catch (err) {
    console.error('Cash kiosk status error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/cash/kiosk/pause', (req, res) => {
  try {
    const requested = req.body && typeof req.body.paused === 'boolean' ? req.body.paused : !isKioskPrintPaused();
    const paused = setKioskPrintPaused(requested);
    console.log(`[KIOSK] Auto-print queue ${paused ? 'PAUSED' : 'RESUMED'} from Cash App`);
    res.json({ success: true, paused });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update pause state' });
  }
});

app.post('/api/cash/kiosk/shop-status', (req, res) => {
  try {
    const requested = req.body && typeof req.body.closed === 'boolean' ? req.body.closed : !isShopClosed();
    const shopClosed = setShopClosed(requested);
    console.log(`[KIOSK] Shop status set to ${shopClosed ? 'CLOSED/BREAK' : 'OPEN'} from Cash App`);
    res.json({ success: true, shopClosed });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update shop status' });
  }
});

app.post('/api/cash/kiosk/bw-printer', (req, res) => {
  try {
    const which = req.body && String(req.body.printer || '').toLowerCase();
    if (which !== 'kyocera' && which !== 'konica') {
      return res.status(400).json({ error: 'Select kyocera or konica' });
    }
    const fullName = which === 'konica' ? 'KONICA MINOLTA 205i(36:33:9E)' : 'Kyocera ECOSYS MA4000x KX';
    updatePrinterConfigFile({ bwPrinter: fullName });
    console.log(`[KIOSK] Active B&W printer switched to ${fullName} from Cash App`);
    res.json({
      success: true,
      bwPrinter: which,
      bwPrinterName: which === 'konica' ? 'Konica Minolta 205i' : 'Kyocera ECOSYS MA4000x'
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to switch printer' });
  }
});

app.post('/api/cash/kiosk/resume-error', (req, res) => {
  try {
    const orderId = req.body && req.body.orderId;
    const expanded = expandBatchOrders([orderId]);
    if (expanded.length === 0) return res.status(404).json({ error: 'Order not found' });
    const upd = db.prepare(`UPDATE orders SET status = 'accepted', is_printed = 0, order_notes = NULL WHERE id = ?`);
    let count = 0;
    for (const o of expanded) {
      tracker.unmarkOrderPrinted(o.id);
      upd.run(o.id);
      count++;
    }
    console.log(`[KIOSK] Resumed ${count} error file(s) back into auto-print queue`);
    res.json({ success: true, count });
  } catch (err) {
    res.status(500).json({ error: 'Failed to resume order: ' + err.message });
  }
});

app.post('/api/cash/kiosk/reprint', (req, res) => {
  try {
    const orderId = req.body && req.body.orderId;
    const printer = req.body && req.body.printer;
    const result = requeueOrdersForReprint([orderId], printer);
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    console.log(`[KIOSK] Re-queued ${result.count} file(s) for reprint from Cash App`);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Reprint failed: ' + err.message });
  }
});

app.post('/api/cash/kiosk/online-autoprint', (req, res) => {
  try {
    const requested = req.body && typeof req.body.enabled === 'boolean' ? req.body.enabled : !isOnlineAutoPrintEnabled();
    const onlineAutoPrint = setOnlineAutoPrintEnabled(requested);
    console.log(`[KIOSK] Online auto-accept set to ${onlineAutoPrint ? 'ON' : 'MANUAL'} from Cash App`);
    res.json({ success: true, onlineAutoPrint });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update online auto-print' });
  }
});

app.post('/api/cash/kiosk/accept', async (req, res) => {
  try {
    const orderId = req.body && req.body.orderId;
    const printerChoice = req.body && req.body.printer;
    const collectedMethod = req.body && req.body.collectedMethod;
    const expanded = expandBatchOrders([orderId]);
    if (expanded.length === 0) return res.status(404).json({ error: 'Order not found' });
    const first = expanded[0];
    const hasColor = expanded.some(o => o.print_type === 'color');
    const resolved = resolveOperatorPrinterChoice(printerChoice, hasColor ? 'color' : 'bw');
    if (printerChoice && printerChoice !== 'auto') {
      const updType = db.prepare('UPDATE orders SET print_type = ? WHERE id = ?');
      for (const o of expanded) updType.run(resolved.targetType, o.id);
      expanded.forEach(o => { o.print_type = resolved.targetType; });
    }
    let payMethod;
    if (collectedMethod === 'cash') {
      payMethod = 'cash';
    } else if (collectedMethod === 'online') {
      payMethod = (first.payment_method && first.payment_method !== 'cash') ? first.payment_method : 'cashfree';
    } else {
      payMethod = (first.payment_method && first.payment_method !== 'cash') ? first.payment_method : 'cash';
    }
    const count = await acceptAndPrintBatchOrders(expanded, payMethod, resolved.resolvedPrinter);
    console.log(`[KIOSK] Operator accepted (${payMethod}) ${count} file(s) -> ${resolved.resolvedPrinter}`);
    res.json({ success: true, count, paymentMethod: payMethod, printerName: resolved.resolvedPrinter, printType: resolved.targetType });
  } catch (err) {
    res.status(500).json({ error: 'Accept failed: ' + err.message });
  }
});

app.post('/api/cash/kiosk/reject', (req, res) => {
  try {
    const orderId = req.body && req.body.orderId;
    const expanded = expandBatchOrders([orderId]);
    if (expanded.length === 0) return res.status(404).json({ error: 'Order not found' });
    const upd = db.prepare('UPDATE orders SET status = ? WHERE id = ?');
    for (const o of expanded) {
      const qKey = getQueueKey(o.print_type);
      if (activePrintingJobsByQueue[qKey] && activePrintingJobsByQueue[qKey].orderId === o.id) {
        activePrintingJobsByQueue[qKey] = null;
      }
      upd.run('rejected', o.id);
    }
    console.log(`[KIOSK] Operator rejected/cancelled ${expanded.length} file(s)`);
    res.json({ success: true, count: expanded.length });
  } catch (err) {
    res.status(500).json({ error: 'Cancel failed: ' + err.message });
  }
});

app.post('/api/cash/kiosk/mark-printed', (req, res) => {
  try {
    const orderId = req.body && req.body.orderId;
    const expanded = expandBatchOrders([orderId]);
    if (expanded.length === 0) return res.status(404).json({ error: 'Order not found' });
    const upd = db.prepare('UPDATE orders SET status = ?, is_printed = 1 WHERE id = ?');
    for (const o of expanded) {
      const qKey = getQueueKey(o.print_type);
      if (activePrintingJobsByQueue[qKey] && activePrintingJobsByQueue[qKey].orderId === o.id) {
        activePrintingJobsByQueue[qKey] = null;
      }
      batchActiveStartTimes.delete(o.batch_id || o.id);
      tracker.markOrderPrinted(o.id);
      upd.run('accepted', o.id);
      recordCompletedBatchIfDone(o);
    }
    console.log(`[KIOSK] Operator marked ${expanded.length} file(s) printed`);
    res.json({ success: true, count: expanded.length });
  } catch (err) {
    res.status(500).json({ error: 'Mark printed failed: ' + err.message });
  }
});

app.post('/api/cash/kiosk/merge-pdf', async (req, res) => {
  const orderId = req.body && req.body.orderId;
  return sendMergedPdfForOrders([orderId], res);
});

app.get('/api/cash/thumb', async (req, res) => {
  try {
    const raw = String((req.query && req.query.file) || '').trim();
    const safeName = path.basename(raw);
    if (!safeName || safeName !== raw || safeName.includes('..')) {
      return res.status(400).send('Invalid file');
    }
    const fp = path.join(__dirname, 'uploads', safeName);
    if (!fs.existsSync(fp)) {
      return res.status(404).send('Not found');
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    try {
      const sharp = require('sharp');
      const buf = await sharp(fp)
        .rotate()
        .resize({ width: 900, withoutEnlargement: true })
        .jpeg({ quality: 78, mozjpeg: true })
        .toBuffer();
      res.setHeader('Content-Type', 'image/jpeg');
      return res.send(buf);
    } catch (imgErr) {
      return res.sendFile(fp);
    }
  } catch (err) {
    return res.status(500).send('Thumbnail error');
  }
});

app.get('/api/cash/kiosk/qr', async (req, res) => {
  try {
    const hostHeader = req.get('host') || 'kadamxerox.co.in';
    const isLocal = hostHeader.includes('localhost') || hostHeader.includes('127.0.0.1');
    const proto = isLocal ? (req.headers['x-forwarded-proto'] || 'http') : 'https';
    const storeUrl = `${proto}://${hostHeader}`;
    const qr = await qrcode.toDataURL(storeUrl, { width: 320, margin: 2, color: { dark: '#0b192c', light: '#ffffff' } });
    res.json({ qr, url: storeUrl });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate QR' });
  }
});

app.post('/api/admin/orders/:id/reject', (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    let batchOrders = [order];
    if (order.batch_id) {
      batchOrders = db.prepare('SELECT * FROM orders WHERE batch_id = ?').all(order.batch_id);
    } else if (order.cashfree_order_id) {
      batchOrders = db.prepare('SELECT * FROM orders WHERE cashfree_order_id = ?').all(order.cashfree_order_id);
    } else if (order.razorpay_order_id) {
      batchOrders = db.prepare('SELECT * FROM orders WHERE razorpay_order_id = ?').all(order.razorpay_order_id);
    }

    for (const bOrder of batchOrders) {
      db.prepare('UPDATE orders SET status = ? WHERE id = ?').run('rejected', bOrder.id);
    }

    res.json({ success: true, message: `Rejected ${batchOrders.length} order file(s).` });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Report Machine/Printer Error for an Order
app.post('/api/admin/orders/:id/report-error', (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    const reason = req.body.reason || 'Paper Jam / Machine Error';
    db.prepare('UPDATE orders SET status = ?, order_notes = ? WHERE id = ?').run('printer_error', reason, req.params.id);
    console.log(`Machine error reported for order ${req.params.id}: ${reason}`);
    res.json({ success: true, message: 'Machine error reported. Order status updated.' });
  } catch (err) {
    console.error('report-error failure:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// Resume Order from Printer Error back to Paid/Accepted
app.post('/api/admin/orders/:id/resume', (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    db.prepare('UPDATE orders SET status = ?, paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id = ?').run('paid', req.params.id);
    console.log(`Order ${req.params.id} resumed from printer error back to paid.`);
    res.json({ success: true, message: 'Order resumed. Ready for admin accept/print.' });
  } catch (err) {
    console.error('resume order failure:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// Expand selected order IDs to full customer batches in deterministic FIFO order
function expandBatchOrders(seedIds) {
  if (!Array.isArray(seedIds) || seedIds.length === 0) return [];
  const seen = new Map();
  const findSiblings = db.prepare(`
    SELECT * FROM orders
    WHERE id = ?
       OR (? IS NOT NULL AND batch_id = ?)
       OR (? IS NOT NULL AND cashfree_order_id = ?)
       OR (? IS NOT NULL AND razorpay_order_id = ?)
  `);
  const getById = db.prepare('SELECT * FROM orders WHERE id = ?');
  for (const rawId of seedIds) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    const seed = getById.get(id);
    if (!seed) continue;
    const bId = seed.batch_id || null;
    const cfId = seed.cashfree_order_id || null;
    const rzId = seed.razorpay_order_id || null;
    const rows = findSiblings.all(id, bId, bId, cfId, cfId, rzId, rzId);
    for (const row of rows) {
      if (!seen.has(row.id)) seen.set(row.id, row);
    }
  }
  return Array.from(seen.values()).sort((a, b) => {
    const tA = new Date(a.paid_at || a.created_at).getTime() || 0;
    const tB = new Date(b.paid_at || b.created_at).getTime() || 0;
    return (tA - tB) || ((a.rowid || 0) - (b.rowid || 0));
  });
}

// Bulk Accept multiple pending/paid orders in 1 click (re-queues for local-printer.js)
app.post('/api/admin/orders/bulk-accept', async (req, res) => {
  try {
    const { orderIds, paymentMethod, printer } = req.body || {};
    const expanded = expandBatchOrders(orderIds);
    if (expanded.length === 0) {
      return res.status(400).json({ error: 'No valid orders selected' });
    }

    const payFallback = paymentMethod || 'cash';
    const updStmt = db.prepare(`
      UPDATE orders
      SET status = 'accepted',
          payment_method = ?,
          printer_name = ?,
          is_printed = 0,
          paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP)
      WHERE id = ?
    `);

    const acceptedIds = [];
    for (const o of expanded) {
      if (['paid', 'payment_failed', 'pending', 'created', 'printer_error'].includes(o.status)) {
        tracker.unmarkOrderPrinted(o.id);
        const finalPay = (['payment_failed', 'pending', 'created'].includes(o.status))
          ? payFallback
          : (o.payment_method || payFallback);
        const targetPrinter = await resolvePrinterName(printer && printer !== 'auto' ? printer : null, o.print_type === 'color');
        updStmt.run(finalPay, targetPrinter, o.id);
        acceptedIds.push(o.id);
      }
    }

    res.json({
      success: true,
      acceptedCount: acceptedIds.length,
      orderIds: acceptedIds,
      message: `Accepted ${acceptedIds.length} order file(s) into print queue`
    });
  } catch (err) {
    console.error('Bulk accept error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

function requeueOrdersForReprint(orderIds, printer) {
  const expanded = expandBatchOrders(orderIds);
  if (expanded.length === 0) {
    return { status: 400, error: 'No valid orders selected for reprint' };
  }

  const uploadsDir = path.join(__dirname, 'uploads');
  const override = (printer && printer !== 'auto') ? String(printer).trim() : '';
  const updStmt = db.prepare(`
    UPDATE orders
    SET status = 'accepted',
        is_printed = 0,
        reprint_count = COALESCE(reprint_count, 0) + 1,
        print_type = ?,
        printer_name = ?,
        paid_at = COALESCE(paid_at, CURRENT_TIMESTAMP)
    WHERE id = ?
  `);

  const queuedIds = [];
  const skippedMissing = [];
  for (const o of expanded) {
    if (o.status === 'rejected') continue;
    const fp = o.file_path ? path.join(uploadsDir, o.file_path) : '';
    if (!fp || !fs.existsSync(fp)) {
      skippedMissing.push(o.file_name || o.id);
      continue;
    }

    const { targetType, resolvedPrinter } = resolveOperatorPrinterChoice(override, o.print_type || 'bw');

    tracker.unmarkOrderPrinted(o.id);
    updStmt.run(targetType, resolvedPrinter, o.id);
    queuedIds.push(o.id);
  }

  if (queuedIds.length === 0) {
    return {
      status: 404,
      error: skippedMissing.length > 0
        ? `Files missing on server: ${skippedMissing.join(', ')}`
        : 'No printable orders found'
    };
  }

  return {
    success: true,
    count: queuedIds.length,
    skippedMissing,
    orderIds: queuedIds,
    message: `Queued ${queuedIds.length} file(s) for reprint`
  };
}

// Bulk / Single 1-Click Reprint: resets is_printed=0 & bumps reprint_count so local-printer.js picks it up immediately
app.post('/api/admin/orders/bulk-reprint', async (req, res) => {
  try {
    const { orderIds, printer } = req.body || {};
    const result = requeueOrdersForReprint(orderIds, printer);
    if (result.error) {
      return res.status(result.status || 400).json({ error: result.error });
    }
    res.json(result);
  } catch (err) {
    console.error('Bulk reprint error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// Combine selected orders / multi-file customer batches into 1 printable PDF for instant browser printing
async function sendMergedPdfForOrders(orderIds, res) {
  const tempVerifiedFiles = [];
  let mergedPdfPath = '';
  try {
    const expanded = expandBatchOrders(orderIds).filter(o => o.status !== 'rejected');
    if (expanded.length === 0) {
      return res.status(400).json({ error: 'No valid orders selected' });
    }

    const uploadsDir = path.join(__dirname, 'uploads');
    const itemsToCombine = [];
    const missingFiles = [];

    for (const o of expanded) {
      const fp = o.file_path ? path.join(uploadsDir, o.file_path) : '';
      if (!fp || !fs.existsSync(fp)) {
        missingFiles.push(o.file_name || o.id);
        continue;
      }
      const ext = path.extname(o.file_name || o.file_path).toLowerCase();
      let itemPath = fp;
      if (ext === '.pdf') {
        const sPrep = await prepareVerifiedPdfPathServer(fp, o.id);
        if (sPrep.tempVerifiedPath) {
          itemPath = sPrep.path;
          tempVerifiedFiles.push(sPrep.tempVerifiedPath);
        }
      }
      const backPath = o.back_file_path ? path.join(uploadsDir, o.back_file_path) : '';
      const copies = Math.min(50, Math.max(1, parseInt(o.copies, 10) || 1));
      for (let c = 0; c < copies; c++) {
        itemsToCombine.push({
          filePath: itemPath,
          fileName: o.file_name,
          ext,
          isIdCopy: !!o.is_id_copy,
          runIdCombine: false,
          backFilePath: (backPath && fs.existsSync(backPath)) ? backPath : '',
          pageRange: o.page_range || 'all',
          orientation: (o.orientation || 'portrait').toLowerCase()
        });
      }
    }

    if (itemsToCombine.length === 0) {
      return res.status(404).json({
        error: missingFiles.length > 0
          ? `Uploaded files not found on server: ${missingFiles.join(', ')}`
          : 'No printable files found in selection'
      });
    }

    mergedPdfPath = path.join(uploadsDir, `admin_merge_${Date.now()}_${uuidv4().substring(0, 8)}.pdf`);
    const result = await combiner.combineBatchFilesToPdf(itemsToCombine, mergedPdfPath, { isDuplex: false });
    const pdfBytes = fs.readFileSync(mergedPdfPath);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="KadamXerox_Batch_Reprint.pdf"');
    res.setHeader('X-Total-Pages', String(result.totalPages || 0));
    res.setHeader('X-Skipped-Count', String((result.skippedItems ? result.skippedItems.length : 0) + missingFiles.length));
    res.send(pdfBytes);
  } catch (err) {
    console.error('Merge-pdf error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Could not create merged PDF: ' + err.message });
    }
  } finally {
    for (const tvf of tempVerifiedFiles) {
      if (tvf && fs.existsSync(tvf)) {
        try { fs.unlinkSync(tvf); } catch (e) {}
      }
    }
    if (mergedPdfPath && fs.existsSync(mergedPdfPath)) {
      try { fs.unlinkSync(mergedPdfPath); } catch (e) {}
    }
  }
}

app.post('/api/admin/orders/merge-pdf', async (req, res) => {
  const { orderIds } = req.body || {};
  return sendMergedPdfForOrders(orderIds, res);
});

function deleteOrderFiles(order) {
  if (!order) return;
  const uploadsDir = path.join(__dirname, 'uploads');
  if (order.file_path) {
    const fp = path.join(uploadsDir, order.file_path);
    if (fs.existsSync(fp)) {
      try { fs.unlinkSync(fp); } catch (e) { console.error('Failed to delete file:', fp, e); }
    }
  }
  if (order.back_file_path) {
    const bp = path.join(uploadsDir, order.back_file_path);
    if (fs.existsSync(bp)) {
      try { fs.unlinkSync(bp); } catch (e) { console.error('Failed to delete back file:', bp, e); }
    }
  }
  if (order.file_path) {
    const cp = path.join(uploadsDir, 'combined_' + order.file_path);
    if (fs.existsSync(cp)) {
      try { fs.unlinkSync(cp); } catch (e) { console.error('Failed to delete combined file:', cp, e); }
    }
  }
}

app.delete('/api/admin/orders-all', (req, res) => {
  try {
    const orders = db.prepare('SELECT * FROM orders').all();
    for (const order of orders) {
      deleteOrderFiles(order);
    }
    db.prepare('DELETE FROM orders').run();

    const uploadsDir = path.join(__dirname, 'uploads');
    let deletedFileCount = 0;
    if (fs.existsSync(uploadsDir)) {
      const files = fs.readdirSync(uploadsDir);
      for (const file of files) {
        const filePath = path.join(uploadsDir, file);
        try { fs.unlinkSync(filePath); deletedFileCount++; } catch (e) { }
      }
    }

    res.json({ success: true, message: `Deleted all ${orders.length} orders and ${deletedFileCount} uploaded document files.` });
  } catch (err) {
    console.error('Delete all orders error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

app.delete('/api/admin/orders/:id', (req, res) => {
  try {
    if (req.params.id === 'all') {
      const orders = db.prepare('SELECT * FROM orders').all();
      for (const order of orders) {
        deleteOrderFiles(order);
      }
      db.prepare('DELETE FROM orders').run();

      const uploadsDir = path.join(__dirname, 'uploads');
      let deletedFileCount = 0;
      if (fs.existsSync(uploadsDir)) {
        const files = fs.readdirSync(uploadsDir);
        for (const file of files) {
          const filePath = path.join(uploadsDir, file);
          try { fs.unlinkSync(filePath); deletedFileCount++; } catch (e) { }
        }
      }

      return res.json({ success: true, message: `Deleted all ${orders.length} orders and ${deletedFileCount} uploaded document files.` });
    }

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    let batchOrders = [order];
    if (order.batch_id) {
      batchOrders = db.prepare('SELECT * FROM orders WHERE batch_id = ?').all(order.batch_id);
    } else if (order.cashfree_order_id) {
      batchOrders = db.prepare('SELECT * FROM orders WHERE cashfree_order_id = ?').all(order.cashfree_order_id);
    } else if (order.razorpay_order_id) {
      batchOrders = db.prepare('SELECT * FROM orders WHERE razorpay_order_id = ?').all(order.razorpay_order_id);
    }

    for (const bOrder of batchOrders) {
      deleteOrderFiles(bOrder);
      db.prepare('DELETE FROM orders WHERE id = ?').run(bOrder.id);
    }

    res.json({ success: true, message: `Deleted ${batchOrders.length} order file(s)` });
  } catch (err) {
    console.error('Delete order error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

app.post('/api/admin/cleanup-files', (req, res) => {
  try {
    const forceAll = req.body?.forceAll !== false;
    const retentionHours = parseInt(req.body?.retentionHours || process.env.PREVIEW_RETENTION_HOURS || '24', 10);
    const retentionMs = forceAll ? 0 : retentionHours * 60 * 60 * 1000;
    const cutoffDate = forceAll ? new Date(Date.now() + 86400000).toISOString() : new Date(Date.now() - retentionMs).toISOString();

    const oldOrders = db.prepare(`
      SELECT * FROM orders 
      WHERE created_at < ?
    `).all(cutoffDate);

    let deletedFilesCount = 0;
    for (const order of oldOrders) {
      deleteOrderFiles(order);
      deletedFilesCount++;
    }

    const uploadsDir = path.join(__dirname, 'uploads');
    let orphanCount = 0;
    if (fs.existsSync(uploadsDir)) {
      const files = fs.readdirSync(uploadsDir);
      const now = Date.now();
      for (const file of files) {
        const filePath = path.join(uploadsDir, file);
        try {
          const stat = fs.statSync(filePath);
          if (forceAll || (now - stat.mtimeMs > retentionMs)) {
            fs.unlinkSync(filePath);
            orphanCount++;
          }
        } catch (e) { }
      }
    }

    res.json({ success: true, message: `Successfully deleted customer uploaded files (${deletedFilesCount} orders cleaned, ${orphanCount} files deleted).` });
  } catch (err) {
    console.error('Cleanup error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

function autoCleanupUploadedDocuments() {
  try {
    const retentionHours = parseInt(process.env.PREVIEW_RETENTION_HOURS || '24', 10); // 1 day retention (24 hours) for admin preview
    const retentionMs = retentionHours * 60 * 60 * 1000;
    const cutoffDate = new Date(Date.now() - retentionMs).toISOString();

    const oldOrders = db.prepare(`
      SELECT * FROM orders 
      WHERE created_at < ? AND status IN ('accepted', 'rejected', 'payment_failed')
    `).all(cutoffDate);

    for (const order of oldOrders) {
      deleteOrderFiles(order);
    }

    const uploadsDir = path.join(__dirname, 'uploads');
    if (fs.existsSync(uploadsDir)) {
      const files = fs.readdirSync(uploadsDir);
      const now = Date.now();
      for (const file of files) {
        const filePath = path.join(uploadsDir, file);
        try {
          const stat = fs.statSync(filePath);
          if (now - stat.mtimeMs > retentionMs) {
            fs.unlinkSync(filePath);
          }
        } catch (e) { }
      }
    }
  } catch (err) {
    console.error('Auto cleanup error:', err);
  }
}
autoCleanupUploadedDocuments();
setInterval(autoCleanupUploadedDocuments, 60 * 60 * 1000);


app.get('/api/admin/printers', async (req, res) => {
  try {
    if (lastPrinterHeartbeat.printers && lastPrinterHeartbeat.printers.length > 0) {
      return res.json(lastPrinterHeartbeat.printers);
    }
    if (cachedPrinters) {
      return res.json(cachedPrinters);
    }
    res.json([]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to get printers' });
  }
});

app.post('/api/admin/print/:id', async (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const printer = await resolvePrinterName(req.body.printer, order.print_type === 'color');
    tracker.markOrderPrinted(order.id);

    if (order.is_id_copy) {
      const frontPath = path.join(__dirname, 'uploads', order.file_path);
      const backPath = order.back_file_path ? path.join(__dirname, 'uploads', order.back_file_path) : '';
      const combinedPath = path.join(__dirname, 'uploads', 'combined_' + order.file_path);
      await runPsScript(path.join(__dirname, 'combine-idcopy.ps1'), { frontPath, backPath, outputPath: combinedPath });
      await printFile(combinedPath, 'combined_' + order.file_name, printer, order.print_type, order.print_side, order.page_range, order.copies, order.orientation);
    } else {
      const frontPath = path.join(__dirname, 'uploads', order.file_path);
      await printFile(frontPath, order.file_name, printer, order.print_type, order.print_side, order.page_range, order.copies, order.orientation);
    }

    res.json({ success: true, message: `Sent to printer: ${printer}` });
  } catch (err) {
    console.error('Print error:', err);
    res.status(500).json({ error: 'Print failed: ' + err.message });
  }
});

app.get('/print/:id', async (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).send('Order not found');

    const name = escapeHtml(order.customer_name);

    const fileUrl = `/uploads/${order.file_path}`;
    const ext = path.extname(order.file_name).toLowerCase();
    const isImage = ['.jpg', '.jpeg', '.png'].includes(ext);
    const isPdf = ext === '.pdf';

    // For ID Copy, generate combined A4 image if possible
    var combinedImgUrl = '';
    var hasCombined = false;
    if (order.is_id_copy && order.back_file_path) {
      var combinedName = 'combined_' + order.file_path;
      var combinedPath = path.join(__dirname, 'uploads', combinedName);
      combinedImgUrl = '/uploads/' + combinedName;
      if (!fs.existsSync(combinedPath)) {
        try {
          var frontP = path.join(__dirname, 'uploads', order.file_path);
          var backP = path.join(__dirname, 'uploads', order.back_file_path);
          await runPsScript(path.join(__dirname, 'combine-idcopy.ps1'), { frontPath: frontP, backPath: backP, outputPath: combinedPath });
        } catch (e) { }
      }
      hasCombined = fs.existsSync(combinedPath);
    }

    var contentHtml = '';
    if (isPdf) {
      contentHtml = `<embed src="${fileUrl}#view=FitH" type="application/pdf" width="100%" height="100%" id="docEmbed">`;
    } else if (isImage) {
      if (hasCombined) {
        contentHtml = `<div class="a4page"><img src="${combinedImgUrl}" class="a4img"></div>`;
      } else if (order.is_id_copy && order.back_file_path) {
        contentHtml = `<div class="idcard-page"><img src="${fileUrl}" id="docImg" class="idcard-img"><div class="idcard-gap"></div><img src="/uploads/${order.back_file_path}" style="display:block;margin:12px auto 0;max-width:86mm;height:auto;"></div>`;
      } else {
        contentHtml = `<img src="${fileUrl}" id="docImg" style="max-width:100%;max-height:100vh;display:block;margin:auto">`;
      }
    } else {
      contentHtml = `<iframe src="${fileUrl}" width="100%" height="100%" frameborder="0"></iframe>`;
    }

    var printStyles = '.content{flex:1;overflow:auto}embed,img,iframe{border:none}';
    if (hasCombined) {
      printStyles += `
.a4page{width:100%;height:100%;display:flex;align-items:center;justify-content:center;}
.a4img{max-width:100%;max-height:100%;display:block;}
@media print{@page{size:A4;margin:0}body{margin:0}.header{display:none}.content{position:fixed;top:0;left:0;width:100%;height:100%}}`;
    } else if (order.is_id_copy && order.back_file_path) {
      printStyles += `
.idcard-page{width:210mm;height:297mm;margin:0 auto;padding:25mm 0;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;}
.idcard-img{max-width:86mm;height:auto;display:block;}
.idcard-gap{height:30mm;}
@media print{@page{size:A4;margin:0}body{margin:0}.header{display:none}.content{overflow:visible}}`;
    } else {
      printStyles += `@media print{.header{display:none}.content{position:fixed;top:0;left:0;width:100%;height:100%}}`;
    }

    res.send(`<!DOCTYPE html>
<html><head><title>Print - ${escapeHtml(order.file_name)}</title>
<style>*{margin:0;padding:0}body{height:100vh;display:flex;flex-direction:column}
.header{padding:10px;background:#f0f2f5;border-bottom:1px solid #ddd;font-family:sans-serif;font-size:14px;display:flex;justify-content:space-between;align-items:center}
.btn-print{padding:8px 20px;background:#1a73e8;color:white;border:none;border-radius:6px;cursor:pointer;font-size:14px}
${printStyles}
</style></head>
<body>
<div class="header"><span>Customer: <strong>${name}</strong> | ${order.print_type === 'bw' ? 'B&W' : 'Color'} | ${order.print_side === 'both' ? 'Both Sides' : 'Single Side'} | ₹${order.price}</span>
<button class="btn-print" onclick="window.print()">Print</button>
</div>
<div class="content">${contentHtml}</div>
<script>
var statusEl = document.querySelector('.header span');
statusEl.innerHTML += ' | <span style="color:#28a745">Sent to printer</span>';
</script>
</body></html>`);
  } catch (err) {
    res.status(500).send('Server error');
  }
});

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, function (m) {
    if (m === '&') return '&amp;';
    if (m === '<') return '&lt;';
    if (m === '>') return '&gt;';
    if (m === '"') return '&quot;';
    return '&#039;';
  });
}

app.get('/api/qr', async (req, res) => {
  try {
    const baseUrl = req.query.url || `${req.protocol}://${req.get('host')}`;
    const qrDataUrl = await qrcode.toDataURL(baseUrl, { width: 300, margin: 2 });
    res.json({ qr: qrDataUrl, url: baseUrl });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate QR' });
  }
});

// ---------------------------------------------------------------------------
// KIOSK STATUS API — Real-time active job, countdown timer, queue & printer info
// ---------------------------------------------------------------------------
app.get('/api/kiosk/status', async (req, res) => {
  try {
    const bwPrinter = getActiveBwPrinterName();
    const colorPrinter = getActiveColorPrinterName();

    function getFriendlyName(pName) {
      const s = String(pName || '').toLowerCase();
      if (s.includes('kyocera')) return 'Kyocera ECOSYS MA4000x';
      if (s.includes('konica') || s.includes('205i')) return 'Konica Minolta bizhub 205i';
      if (s.includes('epson') || s.includes('l6370')) return 'Epson L6370';
      if (s.includes('hp') || s.includes('smart tank')) return 'HP Smart Tank 580';
      return pName || 'Kyocera ECOSYS MA4000x';
    }

    function getPrinterSpeed(pName) {
      const s = String(pName || '').toLowerCase();
      if (s.includes('kyocera')) return '40 PPM / 20 Duplex (Laser)';
      if (s.includes('konica') || s.includes('205i')) return '20 PPM / 15 Duplex (Laser)';
      if (s.includes('epson') || s.includes('l6370')) return '9 PPM / 5 Duplex (Color)';
      if (s.includes('hp')) return '12 PPM (Color)';
      return '40 PPM / 20 Duplex (Laser)';
    }

    // Auto-clean stale accepted orders older than 1 hour (heals any missed physical print acknowledgements)
    try {
      db.prepare(`
        UPDATE orders SET is_printed = 1
        WHERE status = 'accepted' AND (is_printed = 0 OR is_printed IS NULL)
          AND created_at < datetime('now', '-1 hour')
      `).run();
    } catch (e) { }

    const unprintedOrders = db.prepare(`
      SELECT * FROM orders
      WHERE status = 'accepted' AND (is_printed = 0 OR is_printed IS NULL)
      ORDER BY COALESCE(paid_at, created_at) ASC, rowid ASC
    `).all();

    const enriched = unprintedOrders.map(enrichOrderForCustomer);

    const distinctBatches = [];
    const batchMap = new Map();
    for (const ord of enriched) {
      const bId = ord.batch_id || ord.id;
      if (!batchMap.has(bId)) {
        batchMap.set(bId, []);
        distinctBatches.push(bId);
      }
      batchMap.get(bId).push(ord);
    }

    let activeJob = null;
    const queue = [];

    if (distinctBatches.length > 0) {
      const headOrders = batchMap.get(distinctBatches[0]);
      const first = headOrders[0];
      const isColor = first.print_type === 'color';
      const headQueueKey = getQueueKey(first.print_type);
      const machine = isColor ? colorPrinter : bwPrinter;

      let totalPdfPages = 0;
      let totalPrice = 0;
      for (const o of headOrders) {
        const c = Math.max(1, parseInt(o.copies, 10) || 1);
        totalPdfPages += Math.max(1, parseInt(o.effective_pages || o.page_count, 10) || 1) * c;
        totalPrice += Number(o.price) || 0;
      }

      const headActiveJob = getActiveJobForOrders(headOrders);
      const pagesPrinted = (headActiveJob && headActiveJob.pagesPrinted) || 0;
      const totalPages = (headActiveJob && headActiveJob.totalPages) || totalPdfPages;
      const percent = totalPages > 0 ? Math.min(100, Math.round((pagesPrinted / totalPages) * 100)) : 0;

      const isJobDuplex = headOrders.some(o => o.print_side === 'both');
      const jobOrientation = (first.orientation || 'portrait').toLowerCase();
      const jobUsedMagic = headOrders.some(o => o.used_magic === 1 || o.used_magic === true);
      const jobPpm = first.printer_ppm || (machine.toLowerCase().includes('konica') ? (isJobDuplex ? 15 : 20) : (isJobDuplex ? 20 : 40));
      const headPrintingStarted = Boolean(headActiveJob);
      const headHoldUntil = interCustomerHoldByQueue[headQueueKey] || 0;
      var holdRemainingSec = (headHoldUntil > Date.now() && !headPrintingStarted)
        ? Math.max(0, Math.ceil((headHoldUntil - Date.now()) / 1000))
        : 0;

      activeJob = {
        batchId: distinctBatches[0],
        id: first.id,
        customerName: first.customer_name || 'Customer',
        fileName: headOrders.length > 1 ? `${headOrders.length} Files (${headOrders[0].file_name})` : first.file_name,
        fileCount: headOrders.length,
        copies: first.copies || 1,
        pageCount: first.page_count || 1,
        totalPdfPages: totalPdfPages,
        totalPrice: Math.round(totalPrice),
        printType: first.print_type,
        printSide: isJobDuplex ? 'both' : 'single',
        isDuplex: isJobDuplex,
        orientation: jobOrientation,
        usedMagic: jobUsedMagic,
        ppm: jobPpm,
        speedText: `${jobPpm} PPM`,
        printerName: getFriendlyName(first.printer_name || machine),
        printerModel: machine,
        warmupSec: (totalPdfPages >= 5) ? 8.5 : 10.0,
        remainingPrintSec: (first.estimated_print_time_sec != null) ? first.estimated_print_time_sec : Math.max(2, Math.round((totalPdfPages / jobPpm) * 60)),
        printingStarted: headPrintingStarted,
        pagesPrinted: pagesPrinted,
        totalPages: totalPages,
        percent: percent
      };

      // remainingPrintSec already includes head warmupSec; add real inter-customer hold + 15s pickup safety delay before queued job
      let runningWaitSec = Math.max(2, activeJob.remainingPrintSec || 12) + holdRemainingSec + 15;
      for (let i = 1; i < distinctBatches.length; i++) {
        const qOrders = batchMap.get(distinctBatches[i]);
        const qFirst = qOrders[0];
        let qPages = 0;
        let qPrice = 0;
        let isDuplex = false;
        let isColor = false;
        for (const qo of qOrders) {
          const qc = Math.max(1, parseInt(qo.copies, 10) || 1);
          qPages += Math.max(1, parseInt(qo.effective_pages || qo.page_count, 10) || 1) * qc;
          qPrice += Number(qo.price) || 0;
          if (qo.print_side === 'both') isDuplex = true;
          if (qo.print_type === 'color') isColor = true;
        }
        const qMachine = isColor ? colorPrinter : bwPrinter;
        const qPpm = qFirst.printer_ppm || (qMachine.toLowerCase().includes('konica') ? (isDuplex ? 15 : 20) : (isDuplex ? 20 : 40));
        const thisJobSec = Math.max(3, Math.round((qPages / qPpm) * 60));
        const qWarmup = (qPages >= 5) ? 8.5 : 10;

        queue.push({
          batchId: distinctBatches[i],
          customerName: qFirst.customer_name || 'Customer',
          fileCount: qOrders.length,
          fileName: qOrders.length > 1 ? `${qOrders.length} Files (${qFirst.file_name})` : qFirst.file_name,
          printType: isColor ? 'color' : 'bw',
          isDuplex: isDuplex,
          copies: qFirst.copies || 1,
          pages: qPages,
          totalPrice: Math.round(qPrice),
          estimatedWaitSec: runningWaitSec
        });
        runningWaitSec += (thisJobSec + qWarmup + 15);
      }
    }

    const rawCompleted = db.prepare(`
      SELECT id, batch_id, customer_name, file_name, print_type, copies, created_at, paid_at
      FROM orders
      WHERE is_printed = 1
      ORDER BY rowid DESC
      LIMIT 15
    `).all();
    const completedBatchSeen = new Set();
    const recentlyCompleted = [];
    // Prioritize actual completion-order ring buffer (catches older uploaded orders that finish after newer ones)
    for (const cOrd of recentCompletedBatches) {
      const cKey = cOrd.batch_id || cOrd.id;
      if (completedBatchSeen.has(cKey)) continue;
      completedBatchSeen.add(cKey);
      recentlyCompleted.push(cOrd);
      if (recentlyCompleted.length >= 3) break;
    }
    if (recentlyCompleted.length < 3) {
      for (const cOrd of rawCompleted) {
        const cKey = cOrd.batch_id || cOrd.id;
        if (completedBatchSeen.has(cKey)) continue;
        completedBatchSeen.add(cKey);
        recentlyCompleted.push(cOrd);
        if (recentlyCompleted.length >= 3) break;
      }
    }

    // Deduplicated Pending Payment (uploaded, awaiting payment on phone)
    let pendingPayment = [];
    try {
      const rawPending = db.prepare(`
        SELECT id, batch_id, customer_name, file_name, print_type, print_side, orientation, copies, page_count, used_magic, created_at
        FROM orders
        WHERE status IN ('pending', 'created')
          AND (
            created_at >= datetime('now', '-30 minutes')
            OR created_at >= datetime('now', 'localtime', '-30 minutes')
          )
        ORDER BY rowid DESC
      `).all();

      const pendingMap = new Map();
      for (const p of rawPending) {
        const cName = (p.customer_name || 'Customer').trim();
        const cKey = cName.toLowerCase();
        const copies = Math.max(1, parseInt(p.copies, 10) || 1);
        const side = (p.print_side === 'both') ? 'both' : 'single';
        const orient = (p.orientation || 'portrait').toLowerCase();
        const magic = (p.used_magic === 1 || p.used_magic === true);
        if (!pendingMap.has(cKey)) {
          pendingMap.set(cKey, {
            id: p.id,
            customerName: cName,
            fileCount: 0,
            pages: 0,
            firstFileName: p.file_name || 'Uploaded Document',
            printType: p.print_type || 'bw',
            printSide: side,
            isDuplex: side === 'both',
            orientation: orient,
            copies: copies,
            usedMagic: magic,
            created_at: p.created_at
          });
        }
        const item = pendingMap.get(cKey);
        item.fileCount += 1;
        item.pages += Math.max(1, parseInt(p.page_count, 10) || 1) * copies;
        if (side === 'both') {
          item.printSide = 'both';
          item.isDuplex = true;
        }
        if (magic) item.usedMagic = true;
      }

      pendingPayment = Array.from(pendingMap.values()).slice(0, 6).map(item => ({
        id: item.id,
        customerName: item.customerName,
        fileCount: item.fileCount,
        fileName: item.fileCount > 1 ? `${item.fileCount} Files (${item.firstFileName})` : item.firstFileName,
        printType: item.printType,
        printSide: item.printSide,
        isDuplex: item.isDuplex,
        orientation: item.orientation,
        copies: item.copies,
        usedMagic: item.usedMagic,
        pages: item.pages,
        waitingSince: item.created_at
      }));
    } catch (e) {
      console.warn('Pending payment query error:', e.message);
    }

    const hostHeader = req.get('host') || 'localhost:3000';
    const isLocal = hostHeader.includes('localhost') || hostHeader.includes('127.0.0.1');
    const proto = isLocal ? (req.headers['x-forwarded-proto'] || 'http') : 'https';
    const baseUrl = `${proto}://${hostHeader}`;
    let qrDataUrl = '';
    try {
      qrDataUrl = await qrcode.toDataURL(baseUrl, { width: 360, margin: 2, color: { dark: '#0b192c', light: '#ffffff' } });
    } catch (e) { }

    res.json({
      printer: {
        bw: {
          raw: bwPrinter,
          name: getFriendlyName(bwPrinter),
          isKyocera: bwPrinter.toLowerCase().includes('kyocera'),
          speed: getPrinterSpeed(bwPrinter),
          status: 'online'
        },
        color: {
          raw: colorPrinter,
          name: getFriendlyName(colorPrinter),
          status: 'online'
        }
      },
      activePrinterName: getFriendlyName(bwPrinter),
      activePrinterSpeed: getPrinterSpeed(bwPrinter),
      activePrinterModel: bwPrinter,
      shopClosed: isShopClosed(),
      isCabinetKyoceraOnly: true,
      interCustomerHoldSec: (typeof holdRemainingSec === 'number') ? holdRemainingSec : 0,
      activeJob,
      queue,
      recentlyCompleted,
      pendingPayment,
      storeUrl: baseUrl,
      qrDataUrl
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.get('/api/upi-qr', async (req, res) => {
  try {
    const amount = req.query.amount || '';
    const name = req.query.name || 'ANITA SHIVAJI KADAM';
    const upiId = '8698411983@ibl';
    let upiLink = `upi://pay?pa=${upiId}&pn=${encodeURIComponent(name)}&tn=Printing%20Store`;
    if (amount) upiLink += `&am=${amount}`;
    const qrDataUrl = await qrcode.toDataURL(upiLink, { width: 300, margin: 2 });
    res.json({ qr: qrDataUrl, upiLink, upiId });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate UPI QR' });
  }
});

const idcUpload = multer({ storage, limits: { fileSize: 100 * 1024 * 1024 } }).fields([
  { name: 'front', maxCount: 1 },
  { name: 'back', maxCount: 1 }
]);

app.post('/api/upload-id-copy', (req, res) => {
  if (isShopClosed()) {
    return res.status(503).json({ error: 'Shop is temporarily closed / on break. Please wait before uploading.' });
  }
  idcUpload(req, res, async function (err) {
    if (err) {
      console.error('ID Copy multer error:', err.message);
      return res.status(400).json({ error: err.message });
    }
    try {
      const frontFile = req.files && req.files.front && req.files.front[0];
      if (!frontFile) return res.status(400).json({ error: 'Front image required' });

      const { customerName, printType, printSide, paymentMethod, backEnabled } = req.body;
      if (!customerName || !printType || !paymentMethod) {
        return res.status(400).json({ error: 'Missing required fields' });
      }

      const initialStatus = 'pending';
      const isBack = backEnabled === 'true' || backEnabled === true;
      const backFile = isBack && req.files && req.files.back && req.files.back[0] ? req.files.back[0] : null;

      const numCopies = Math.max(1, parseInt(req.body.copies) || 1);
      const pages = 1; // ID Copy is 1 sheet
      const price = (printType === 'bw' ? 5 : (printSide === 'both' ? 15 : 10)) * numCopies;

      const id = uuidv4();
      const cashOtp = (paymentMethod === 'cash') ? generateUniqueCashOtp() : null;
      const stmt = db.prepare(`
        INSERT INTO orders (id, customer_name, file_name, file_path, back_file_name, back_file_path, back_enabled, page_count, print_type, print_side, price, payment_method, status, is_id_copy, copies, used_magic, was_cropped, cash_otp, cash_otp_used, cash_otp_created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 1, ?, ?, CASE WHEN ? IS NOT NULL THEN CURRENT_TIMESTAMP ELSE NULL END)
      `);
      stmt.run(id, customerName, frontFile.originalname, frontFile.filename,
        backFile ? backFile.originalname : null,
        backFile ? backFile.filename : null,
        isBack ? 1 : 0,
        pages, printType, printSide || 'single', price, paymentMethod, initialStatus, numCopies, cashOtp, 0, cashOtp);


      res.json({ orderId: id, price, cashOtp: cashOtp || null, message: `ID Copy uploaded (${isBack ? 'Front+Back' : 'Front only'})` });
    } catch (err) {
      console.error('ID Copy upload error:', err);
      res.status(500).json({ error: 'Server error: ' + err.message });
    }
  });
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.message });
  }
  if (err.message) {
    return res.status(400).json({ error: err.message });
  }
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Printing Store Server running at http://localhost:${PORT}`);
  console.log(`Customer page: http://localhost:${PORT}`);
  console.log(`Admin login: http://localhost:${PORT}/admin-login.html`);
});

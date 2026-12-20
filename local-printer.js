const https = require('https');
const http = require('http');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { exec, spawn, execFile } = require('child_process');
const combiner = require('./print-batch-combiner');
const { PDFDocument } = require('pdf-lib');
const sigVerifier = require('./pdf-signature-verifier');
const heicHelper = require('./heic-helper');

async function prepareVerifiedPdfPath(pdfPath, prefixTag) {
  var destPath = path.join(DOWNLOAD_DIR, 'sigverified_' + String(prefixTag || 'job').replace(/[^a-zA-Z0-9_-]/g, '') + '_' + Date.now() + '.pdf');
  try {
    var res = await sigVerifier.createVerifiedPrintablePdf(pdfPath, destPath);
    if (res && res.signed) {
      console.log('[SIG-VERIFY]', prefixTag, 'signed=' + res.signed, 'verified=' + res.verified, 'reason=' + (res.reason || ''), res.signerName ? ('signer=' + res.signerName) : '', res.modifiedVisual ? ('cleanedWidgets=' + res.modifiedCount) : '');
    }
    if (res && res.verified && res.modifiedVisual && res.printablePath && res.printablePath !== pdfPath) {
      return { path: res.printablePath, tempVerifiedPath: res.printablePath };
    }
  } catch (sigErr) {
    console.error('[SIG-VERIFY] Warning for', prefixTag + ':', sigErr.message);
  }
  return { path: pdfPath, tempVerifiedPath: null };
}

// SINGLE-INSTANCE MUTEX LOCK: Prevents multiple local-printer.js processes from running concurrently and double-printing jobs
const LOCK_PORT = 39281;
const lockServer = net.createServer();
lockServer.once('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('\n❌ [ERROR] Another instance of local-printer.js is already running!');
    console.error('Exiting this instance immediately to prevent duplicate / double printing.\n');
    process.exit(1);
  }
});
lockServer.listen(LOCK_PORT, '127.0.0.1');

// Don't import getPrinters — it spawns Powershell.exe without windowsHide (causes the flash loop)
// We implement our own hidden version below
// SumatraPDF path bundled with pdf-to-printer
const SUMATRA = path.join(__dirname, 'node_modules', 'pdf-to-printer', 'dist', 'SumatraPDF-3.4.6-32.exe');

var cachedPrinters = null;
var lastPrinterCheck = 0;

// getPrinters replacement — runs WMI query directly via execFile (no cmd.exe shell flash) & caches for 5 minutes
function getPrintersHidden() {
  var now = Date.now();
  if (cachedPrinters && (now - lastPrinterCheck < 300000)) {
    return Promise.resolve(cachedPrinters);
  }
  return new Promise(function(resolve) {
    var args = [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-Command', 'Get-CimInstance Win32_Printer -Property DeviceID,Name,PrinterPaperNames | ForEach-Object { $_.Name }'
    ];
    execFile('powershell.exe', args, { windowsHide: true, timeout: 15000 }, function(err, stdout) {
      if (err || !stdout) return resolve(cachedPrinters || []);
      var names = stdout.split(/\r?\n/).map(function(l) { return l.trim(); }).filter(Boolean);
      cachedPrinters = names.map(function(n) { return { name: n }; });
      lastPrinterCheck = Date.now();
      resolve(cachedPrinters);
    });
  });
}

// Run a PowerShell script with named parameters, fully hidden via execFile (bypasses cmd.exe window)
function runPsScript(psFile, params) {
  return new Promise(function(resolve, reject) {
    var args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', psFile];
    if (params) {
      Object.entries(params).forEach(function(kv) {
        args.push('-' + kv[0], String(kv[1]));
      });
    }
    execFile('powershell.exe', args, { windowsHide: true, timeout: 60000 }, function(err, stdout, stderr) {
      if (err) {
        return reject(new Error((stderr && stderr.trim()) || err.message || 'PowerShell script failed'));
      }
      resolve({ stdout, stderr });
    });
  });
}

function sanitizePageRange(rangeStr) {
  if (!rangeStr || rangeStr === 'all') return 'all';
  var cleaned = String(rangeStr).replace(/[^0-9,-]/g, '').trim();
  cleaned = cleaned.replace(/^[,|-]+|[,|-]+$/g, '');
  return cleaned || 'all';
}

// Convert Word documents (.docx / .doc) to PDF silently via MS Word COM script
async function convertWordToPdf(docPath, outPdfPath) {
  var psScript = path.join(__dirname, 'convert-word.ps1');
  if (!fs.existsSync(psScript)) {
    throw new Error('convert-word.ps1 not found');
  }
  var res = await runPsScript(psScript, { DocPath: docPath, PdfPath: outPdfPath });
  if (!fs.existsSync(outPdfPath) || fs.statSync(outPdfPath).size === 0) {
    throw new Error('Word to PDF conversion failed: ' + ((res && (res.stderr || res.stdout)) || 'empty output'));
  }
  return outPdfPath;
}

var lastEpsonDuplexMode = null;

// Print PDF silently using SumatraPDF directly via spawn (no flash)
function printSinglePdfPage(filePath, opts) {
  return new Promise(async function(resolve, reject) {
    // For Epson Color Duplex printer: ensure driver duplex mode matches the customer's selection
    if (opts.printer && (opts.printer.toLowerCase().indexOf('epson') !== -1 || opts.printer.toLowerCase().indexOf('l6370') !== -1)) {
      var mode = opts.side === 'duplex' ? 'TwoSidedLongEdge' : 'OneSided';
      if (lastEpsonDuplexMode !== mode) {
        try {
          await new Promise(function(res) {
            exec('powershell.exe -NoProfile -Command "Set-PrintConfiguration -PrinterName \'' + opts.printer + '\' -DuplexingMode ' + mode + '"', { windowsHide: true, timeout: 5000 }, function() {
              lastEpsonDuplexMode = mode;
              res();
            });
          });
        } catch (e) {
          console.warn('[PRINT] Epson Duplex configuration warning:', e.message);
        }
      }
    }

    var sumatraArgs = [
      '-print-to', opts.printer,
      '-silent',
      '-exit-on-print'
    ];
    var settings = ['fit', 'paper=A4']; // fit = stretch content to printable area on A4 paper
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

    var cleanRange = sanitizePageRange(opts.pages);
    if (cleanRange && cleanRange !== 'all') settings.push(cleanRange);

    var pps = parseInt(opts.pagesPerSheet) || 1;
    if (pps === 2) {
      settings.push('2-up');
    } else if (pps === 4) {
      settings.push('4-up');
    }

    if (settings.length) sumatraArgs.push('-print-settings', settings.join(','));
    sumatraArgs.push(filePath);

    console.log('[PRINT] SumatraPDF args:', sumatraArgs.join(' '));
    var child = spawn(SUMATRA, sumatraArgs, { windowsHide: true, detached: false });
    child.on('close', function(code) {
      if (code && code !== 0) {
        return reject(new Error('SumatraPDF failed with exit code ' + code + ' for ' + path.basename(filePath)));
      }
      resolve(code);
    });
    child.on('error', reject);
  });
}

async function printPdfSilent(filePath, opts) {
  var copyCount = Math.max(1, parseInt(opts.copies) || 1);
  console.log('[PRINT] Printing PDF:', filePath, '| Requested copies:', copyCount);
  for (var i = 0; i < copyCount; i++) {
    console.log('[PRINT] Printing set ' + (i + 1) + ' of ' + copyCount + ' to ' + opts.printer + '...');
    await printSinglePdfPage(filePath, opts);
  }
}

// Simple hidden exec (for non-PS commands)
function execP(cmd) {
  return new Promise(function(resolve, reject) {
    exec(cmd, { windowsHide: true }, function(err, stdout, stderr) {
      if (err) reject(err); else resolve({ stdout, stderr });
    });
  });
}

const RENDER_URL = 'https://kadamxerox.co.in';
const BW_PRINTER_DEFAULT = 'Kyocera ECOSYS MA4000x KX';
const COLOR_PRINTER_DEFAULT = 'EPSON L6370 Series';
const PRINTER_CONFIG = path.join(__dirname, 'printer-config.json');
var BW_PRINTER = BW_PRINTER_DEFAULT;
var COLOR_PRINTER = COLOR_PRINTER_DEFAULT;
if (fs.existsSync(PRINTER_CONFIG)) {
  try {
    var cfg = JSON.parse(fs.readFileSync(PRINTER_CONFIG, 'utf8'));
    BW_PRINTER = cfg.bwPrinter || BW_PRINTER;
    COLOR_PRINTER = cfg.colorPrinter || COLOR_PRINTER;
  } catch(e) {}
}
const tracker = require('./printer-tracker');
const TRACKING_FILE = path.join(__dirname, 'printed-orders.json');
const DOWNLOAD_DIR = path.join(__dirname, 'downloads');

let printed = {};
if (fs.existsSync(TRACKING_FILE)) {
  printed = JSON.parse(fs.readFileSync(TRACKING_FILE, 'utf8'));
}

function savePrinted() {
  fs.writeFileSync(TRACKING_FILE, JSON.stringify(printed, null, 2));
}

function fetchJson(url) {
  return new Promise(function(resolve, reject) {
    var mod = url.startsWith('https') ? https : http;
    mod.get(url, function(res) {
      var data = '';
      res.on('data', function(c) { data += c; });
      res.on('end', function() {
        try { resolve(JSON.parse(data)); } catch(e) { reject(e); }
      });
    }).on('error', reject);
  });
}

var activeDownloads = new Map();
var failedOrderAttempts = new Map();

function headFileMeta(url) {
  return new Promise(function(resolve) {
    try {
      var mod = url.startsWith('https') ? https : http;
      var parsed = new URL(url);
      var req = mod.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        method: 'HEAD',
        timeout: 6000
      }, function(res) {
        res.resume();
        var len = parseInt(res.headers['content-length'], 10);
        var ranges = String(res.headers['accept-ranges'] || '').toLowerCase();
        resolve({ statusCode: res.statusCode, length: isNaN(len) ? 0 : len, acceptRanges: ranges === 'bytes' });
      });
      req.on('timeout', function() { req.destroy(); resolve(null); });
      req.on('error', function() { resolve(null); });
      req.end();
    } catch (e) {
      resolve(null);
    }
  });
}

function downloadRangeChunk(url, start, end, fd) {
  return new Promise(function(resolve, reject) {
    var mod = url.startsWith('https') ? https : http;
    var parsed = new URL(url);
    var settled = false;
    var req = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || undefined,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: { Range: 'bytes=' + start + '-' + end },
      timeout: 45000
    }, function(res) {
      if (res.statusCode !== 206) {
        res.resume();
        return reject(new Error('Expected 206 Partial Content, got ' + res.statusCode));
      }
      var writeOffset = start;
      var expectedBytes = (end - start) + 1;
      var receivedBytes = 0;
      res.on('data', function(chunk) {
        try {
          fs.writeSync(fd, chunk, 0, chunk.length, writeOffset);
          writeOffset += chunk.length;
          receivedBytes += chunk.length;
        } catch (wErr) {
          if (!settled) { settled = true; reject(wErr); }
          res.destroy();
        }
      });
      res.on('end', function() {
        if (settled) return;
        if (!res.complete || receivedBytes !== expectedBytes) {
          settled = true;
          return reject(new Error('Chunk mismatch (' + receivedBytes + '/' + expectedBytes + ')'));
        }
        settled = true;
        resolve(receivedBytes);
      });
      res.on('error', function(err) {
        if (!settled) { settled = true; reject(err); }
      });
    });
    req.on('timeout', function() {
      req.destroy(new Error('Chunk timeout'));
    });
    req.on('error', function(err) {
      if (!settled) { settled = true; reject(err); }
    });
    req.end();
  });
}

async function downloadFileParallel4(url, dest, totalLen) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  var partPath = dest + '.part4_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  var fd = fs.openSync(partPath, 'w+');
  var closed = false;
  try {
    var chunkCount = 4;
    var chunkSize = Math.ceil(totalLen / chunkCount);
    var jobs = [];
    for (var i = 0; i < chunkCount; i++) {
      var s = i * chunkSize;
      var e = Math.min(totalLen - 1, (i + 1) * chunkSize - 1);
      if (s <= e) jobs.push(downloadRangeChunk(url, s, e, fd));
    }
    var counts = await Promise.all(jobs);
    var gotTotal = counts.reduce(function(acc, n) { return acc + n; }, 0);
    if (gotTotal !== totalLen) {
      throw new Error('Parallel size mismatch (' + gotTotal + '/' + totalLen + ')');
    }
    fs.closeSync(fd);
    closed = true;
    try { fs.renameSync(partPath, dest); }
    catch (rnErr) {
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
        if (fs.existsSync(partPath)) try { fs.unlinkSync(partPath); } catch(e){}
      } else {
        throw rnErr;
      }
    }
    return dest;
  } catch (err) {
    if (!closed) { try { fs.closeSync(fd); } catch (e) {} }
    if (fs.existsSync(partPath)) { try { fs.unlinkSync(partPath); } catch (e) {} }
    throw err;
  }
}

function downloadFileSingle(url, dest) {
  return new Promise(function(resolve, reject) {
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
    } catch(e){}
    var partPath = dest + '.part_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    var file = fs.createWriteStream(partPath);
    var settled = false;
    var mod = url.startsWith('https') ? https : http;

    function cleanupPart() {
      try { file.close(); } catch(e){}
      if (fs.existsSync(partPath)) try { fs.unlinkSync(partPath); } catch(e){}
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      cleanupPart();
      reject(err);
    }

    var req = mod.get(url, function(res) {
      if (res.statusCode !== 200) {
        res.resume();
        return fail(new Error('Failed to download ' + url + ' (HTTP Status ' + res.statusCode + ')'));
      }
      var expectedLen = parseInt(res.headers['content-length'], 10);
      var receivedBytes = 0;
      res.on('data', function(chunk) { receivedBytes += chunk.length; });
      res.on('aborted', function() {
        fail(new Error('Download stream aborted for ' + path.basename(dest)));
      });
      res.pipe(file);
      file.on('finish', function() {
        file.close(function() {
          if (settled) return;
          if (!res.complete) {
            return fail(new Error('Incomplete download stream for ' + path.basename(dest)));
          }
          if (!isNaN(expectedLen) && expectedLen > 0 && receivedBytes !== expectedLen) {
            return fail(new Error('Download size mismatch (' + receivedBytes + '/' + expectedLen + ') for ' + path.basename(dest)));
          }
          try {
            var stat = fs.statSync(partPath);
            if (!stat || stat.size <= 0) {
              return fail(new Error('Downloaded empty file for ' + path.basename(dest)));
            }
            try { fs.renameSync(partPath, dest); }
            catch (rnErr) {
              if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
                cleanupPart();
              } else {
                throw rnErr;
              }
            }
            settled = true;
            resolve(dest);
          } catch (err) {
            fail(err);
          }
        });
      });
    });

    req.setTimeout(60000, function() {
      req.destroy(new Error('Download timeout (60s) for ' + path.basename(dest)));
    });
    req.on('error', fail);
    file.on('error', fail);
  });
}

function downloadFile(url, dest) {
  try {
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
      return Promise.resolve(dest);
    }
  } catch (e) {}

  if (activeDownloads.has(dest)) {
    return activeDownloads.get(dest);
  }

  var p = (async function() {
    var t0 = Date.now();
    var meta = await headFileMeta(url);
    if (meta && meta.statusCode === 200 && meta.acceptRanges && meta.length >= 512 * 1024) {
      try {
        await downloadFileParallel4(url, dest, meta.length);
        var dtMs = Math.max(1, Date.now() - t0);
        console.log('[DL] 4xRange ' + path.basename(dest) + ' (' + Math.round(meta.length / 1024) + 'KB) in ' + dtMs + 'ms (' + Math.round(meta.length / dtMs) + ' KB/s)');
        return dest;
      } catch (pErr) {
        console.warn('[DL] Parallel fallback to single stream for ' + path.basename(dest) + ':', pErr.message);
      }
    }
    await downloadFileSingle(url, dest);
    var dt2 = Math.max(1, Date.now() - t0);
    try {
      var sz = fs.statSync(dest).size;
      if (sz >= 64 * 1024) {
        console.log('[DL] Single ' + path.basename(dest) + ' (' + Math.round(sz / 1024) + 'KB) in ' + dt2 + 'ms (' + Math.round(sz / dt2) + ' KB/s)');
      }
    } catch (e) {}
    return dest;
  })().finally(function() {
    activeDownloads.delete(dest);
  });

  activeDownloads.set(dest, p);
  return p;
}

async function waitForSpoolerCompletion(resolvedPrinter, printTimeMs, onProgress) {
  var jobStartTime = Date.now();
  var maxTimeoutMs = Math.max(15000, printTimeMs + 10000);

  // Wait for physical print duration while polling WMI every ~2s (skipping early warmup CPU spikes)
  while (Date.now() - jobStartTime < maxTimeoutMs) {
    var elapsedNow = Date.now() - jobStartTime;
    var stepMs = (elapsedNow < printTimeMs)
      ? Math.min(2000, Math.max(400, printTimeMs - elapsedNow))
      : 1500;
    await sleep(stepMs);

    var elapsed = Date.now() - jobStartTime;
    if (elapsed < 6000 && elapsed < printTimeMs) {
      continue;
    }
    var currentJobCheck = await checkWindowsPrintJob(resolvedPrinter);
    if (currentJobCheck && currentJobCheck.pagesPrinted > 0 && typeof onProgress === 'function') {
      onProgress(currentJobCheck);
    }
    if (elapsed >= printTimeMs && (!currentJobCheck || currentJobCheck.activeCount <= 0)) {
      break;
    }
  }
}

async function sendPrinterHeartbeat() {
  try {
    var printers = await getPrintersHidden();
    var payload = JSON.stringify({ printers: printers });
    var url = new URL(RENDER_URL + '/api/printer-heartbeat');
    var mod = url.protocol === 'https:' ? https : http;

    var req = mod.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, function(res) {});
    req.on('error', function(e) {});
    req.write(payload);
    req.end();
  } catch (e) {}
}

function matchPrinterName(pName, targetName) {
  if (!pName || !targetName) return false;
  if (pName === targetName) return true;
  var pLower = String(pName).toLowerCase();
  var tLower = String(targetName).toLowerCase();
  if (pLower.includes(tLower) || tLower.includes(pLower)) return true;
  if ((tLower.includes('205i') || tLower.includes('konica')) && (pLower.includes('205i') || pLower.includes('konica'))) return true;
  if (tLower.includes('kyocera') && pLower.includes('kyocera')) return true;
  if ((tLower.includes('epson') || tLower.includes('l6370')) && (pLower.includes('epson') || pLower.includes('l6370'))) return true;
  if ((tLower.includes('hp95224c') || tLower.includes('hp') || tLower.includes('smart tank')) && (pLower.includes('hp95224c') || pLower.includes('smart tank'))) return true;
  return false;
}

async function resolvePrinterName(targetName) {
  var activeBw = BW_PRINTER_DEFAULT;
  if (fs.existsSync(PRINTER_CONFIG)) {
    try { activeBw = JSON.parse(fs.readFileSync(PRINTER_CONFIG, 'utf8')).bwPrinter || activeBw; } catch(e) {}
  }
  var wanted = targetName || activeBw;
  var tName = String(wanted).toLowerCase();

  try {
    var printers = await getPrintersHidden();
    for (var i = 0; i < printers.length; i++) {
      var p = printers[i];
      if (p && p.name && matchPrinterName(p.name, wanted)) {
        return p.name;
      }
    }
  } catch (e) {}

  if (tName.includes('205i') || tName.includes('konica')) return 'KONICA MINOLTA 205i(36:33:9E)';
  if (tName.includes('kyocera')) return 'Kyocera ECOSYS MA4000x KX';
  if (tName.includes('epson') || tName.includes('l6370')) return COLOR_PRINTER;
  if (tName.includes('hp') || tName.includes('smart tank')) return COLOR_PRINTER;
  return activeBw;
}

const sleep = function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); };

function getPrinterTimingInfo(printerName, printType, isDuplex, pageCount) {
  var pName = String(printerName || '').toLowerCase();
  var isColor = printType === 'color' || pName.includes('epson') || pName.includes('l6370') || pName.includes('hp') || pName.includes('smart tank');
  if (isColor) {
    var duplex = !!isDuplex;
    return {
      name: COLOR_PRINTER,
      displayName: 'Epson L6370 (Duplex)',
      // Standard ISO speed: 9 ppm for single-sided (simplex), 5 ppm for double-sided (duplex)
      ppm: duplex ? 5 : 9,
      firstPrintSec: duplex ? 15.0 : 14.0,
      isBw: false
    };
  }
  var duplex = !!isDuplex;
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
  var pages = Math.max(1, parseInt(pageCount, 10) || 1);
  var warmupSec = (pages >= 5) ? 8.5 : 10.0;
  return {
    name: BW_PRINTER_DEFAULT,
    displayName: 'Kyocera ECOSYS MA4000x',
    ppm: duplex ? 20 : 40,
    firstPrintSec: warmupSec,
    isBw: true
  };
}

function calculateSheetCount(pageCount, printSide, copies) {
  var pages = Math.max(1, parseInt(pageCount, 10) || 1);
  var copyNum = Math.max(1, parseInt(copies, 10) || 1);
  var isDuplex = printSide === 'both';
  var sheetsPerCopy = isDuplex ? Math.ceil(pages / 2) : pages;
  return sheetsPerCopy * copyNum;
}

function checkWindowsPrintJob(printerName) {
  var p = (printerName || '').replace(/'/g, "''");
  var script = `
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

  return new Promise(function(resolve) {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, timeout: 10000 }, function(err, stdout) {
      if (err || !stdout) {
        return resolve({ activeCount: 0, pagesPrinted: 0, totalPages: 0 });
      }
      try {
        var parsed = JSON.parse(stdout.trim());
        resolve(parsed);
      } catch (e) {
        resolve({ activeCount: 0, pagesPrinted: 0, totalPages: 0 });
      }
    });
  });
}

function postJson(urlStr, data) {
  return new Promise(function(resolve, reject) {
    var url = new URL(urlStr);
    var mod = url.protocol === 'https:' ? https : http;
    var payload = JSON.stringify(data || {});
    var req = mod.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, function(res) {
      var d = '';
      res.on('data', function(c) { d += c; });
      res.on('end', function() {
        try { resolve(JSON.parse(d)); } catch(e) { resolve({}); }
      });
    });
    req.on('error', function(e) { resolve({}); });
    req.write(payload);
    req.end();
  });
}

var activePrints = new Set();
var printerConfigSyncCounter = 0;
var isBwProcessing = false;
var isColorProcessing = false;

async function printSingleOrder(order, resolvedPrinter, isColorQueue, logPrefix) {
  activePrints.add(order.id);
  var backLocal = '';
  var combinedPath = '';
  var localFile = '';
  var convertedWordPdf = '';
  var convertedHeicFile = '';
  var convertedBackHeicFile = '';
  var rawDownloadedFile = '';
  var verifiedTempFile = '';
  try {
    var fileUrl = RENDER_URL + '/uploads/' + order.file_path;
    console.log(logPrefix + ' New order:', order.file_name, '-', order.customer_name, '(copies:', order.copies, ')');
    console.log(logPrefix + ' Downloading:', fileUrl);
    var ext = path.extname(order.file_name).toLowerCase();
    localFile = path.join(DOWNLOAD_DIR, order.file_path);
    rawDownloadedFile = localFile;

    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
    var downloadTasks = [downloadFile(fileUrl, localFile)];
    if (order.is_id_copy && order.back_file_path) {
      var backUrl = RENDER_URL + '/uploads/' + order.back_file_path;
      backLocal = path.join(DOWNLOAD_DIR, order.back_file_path);
      downloadTasks.push(downloadFile(backUrl, backLocal));
    }
    await Promise.all(downloadTasks);

    // Auto-convert Word documents (.docx / .doc) to PDF
    if (ext === '.docx' || ext === '.doc') {
      try {
        var baseName = path.basename(order.file_path, ext);
        var targetPdf = path.join(DOWNLOAD_DIR, 'converted_' + baseName + '_' + Date.now() + '.pdf');
        console.log(logPrefix + ' Converting Word file to PDF:', order.file_name);
        await convertWordToPdf(localFile, targetPdf);
        convertedWordPdf = targetPdf;
        localFile = targetPdf;
        ext = '.pdf';
        console.log(logPrefix + ' Word successfully converted to PDF:', path.basename(targetPdf));
      } catch (wErr) {
        console.error(logPrefix + ' Word to PDF conversion error:', wErr.message);
      }
    }

    var isDuplex = (order.print_side === 'both');
    var copyNum = Math.max(1, parseInt(order.copies) || 1);
    var pdfPages = Math.max(1, parseInt(order.effective_pages || order.page_count) || 1) * copyNum;

    // If PDF (or converted from Word), calculate exact pages from document
    if (ext === '.pdf') {
      try {
        var pBytes = fs.readFileSync(localFile);
        var pDoc = await PDFDocument.load(pBytes, { ignoreEncryption: true });
        var realPageCount = pDoc.getPageCount();
        if (realPageCount > 0) {
          pdfPages = realPageCount * copyNum;
        }
      } catch (pe) {}
    }

    var printerInfo = getPrinterTimingInfo(resolvedPrinter, order.print_type, isDuplex, pdfPages);
    var printTimeSec = (pdfPages / printerInfo.ppm) * 60 + printerInfo.firstPrintSec;
    var printTimeMs = printTimeSec * 1000;

    console.log(logPrefix + ' Printing ' + pdfPages + ' pages to ' + resolvedPrinter + ' (est ' + Math.round(printTimeSec) + 's)...');
    var isPdf = ext === '.pdf';
    var isImage = ['.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp', '.bmp'].includes(ext);
    var orient = (order.orientation || 'portrait').toLowerCase();

    if (ext === '.heic' || ext === '.heif' || (!isPdf && heicHelper.isHeicFile(localFile))) {
      var hDest = path.join(DOWNLOAD_DIR, 'heic_' + path.basename(order.file_path, ext) + '_' + Date.now() + '.jpg');
      var hRes = await heicHelper.ensurePrintableImagePath(localFile, hDest);
      if (hRes.convertedTempPath) {
        convertedHeicFile = hRes.convertedTempPath;
        localFile = hRes.path;
        ext = '.jpg';
        isImage = true;
        console.log(logPrefix + ' Converted HEIC to printable JPEG:', path.basename(localFile));
      }
    }
    if (backLocal && (/\.(heic|heif)$/i.test(backLocal) || heicHelper.isHeicFile(backLocal))) {
      var hbDest = path.join(DOWNLOAD_DIR, 'heic_back_' + path.basename(order.back_file_path || 'back') + '_' + Date.now() + '.jpg');
      var hbRes = await heicHelper.ensurePrintableImagePath(backLocal, hbDest);
      if (hbRes.convertedTempPath) {
        convertedBackHeicFile = hbRes.convertedTempPath;
        backLocal = hbRes.path;
      }
    }

    if (order.is_id_copy) {
      combinedPath = path.join(DOWNLOAD_DIR, 'combined_' + order.file_path);
      var psParams = { frontPath: localFile, outputPath: combinedPath };
      if (backLocal) psParams.backPath = backLocal;
      await runPsScript(path.join(__dirname, 'combine-idcopy.ps1'), psParams);
      fetchJson(RENDER_URL + '/api/orders/' + order.id + '/start-printing').catch(function(){});
      var idPrintParams = { filePath: combinedPath, printerName: resolvedPrinter, copies: copyNum, orientation: orient };
      await runPsScript(path.join(__dirname, 'print-image.ps1'), idPrintParams);
      console.log(logPrefix + ' Printed combined ID copy to', resolvedPrinter);
    } else if (isPdf) {
      var sigPrep = await prepareVerifiedPdfPath(localFile, order.id);
      if (sigPrep.tempVerifiedPath) {
        verifiedTempFile = sigPrep.tempVerifiedPath;
      }
      var pdfOpts = { printer: resolvedPrinter, silent: true, monochrome: !isColorQueue, side: isDuplex ? 'duplex' : 'simplex', paperSize: 'A4', copies: copyNum, orientation: orient, pagesPerSheet: order.pages_per_sheet || 1 };
      if (order.page_range && order.page_range !== 'all') pdfOpts.pages = order.page_range;
      fetchJson(RENDER_URL + '/api/orders/' + order.id + '/start-printing').catch(function(){});
      await printPdfSilent(sigPrep.path, pdfOpts);
      console.log(logPrefix + ' Printed', copyNum, 'copy' + (copyNum > 1 ? 'ies' : '') + ' to', resolvedPrinter);
    } else if (isImage) {
      fetchJson(RENDER_URL + '/api/orders/' + order.id + '/start-printing').catch(function(){});
      var imgPrintParams = { filePath: localFile, printerName: resolvedPrinter, copies: copyNum, orientation: orient };
      await runPsScript(path.join(__dirname, 'print-image.ps1'), imgPrintParams);
    } else {
      fetchJson(RENDER_URL + '/api/orders/' + order.id + '/start-printing').catch(function(){});
      await execP('print /D:"' + resolvedPrinter + '" "' + localFile + '"');
    }

    await waitForSpoolerCompletion(resolvedPrinter, printTimeMs, function(currentJobCheck) {
      postJson(RENDER_URL + '/api/orders/' + order.id + '/progress', {
        pagesPrinted: currentJobCheck.pagesPrinted,
        totalPages: currentJobCheck.totalPages || pdfPages
      }).catch(function(){});
    });

    console.log(logPrefix + ' Printed:', order.file_name, 'to', resolvedPrinter);
    failedOrderAttempts.delete(order.id);
    tracker.markOrderPrinted(order.id, order.reprint_count || 0);
    for (var mr = 0; mr < 3; mr++) {
      try {
        await fetchJson(RENDER_URL + '/api/orders/' + order.id + '/mark-printed');
        break;
      } catch (mrErr) {
        if (mr < 2) await sleep(500);
      }
    }

    try {
      if (rawDownloadedFile && fs.existsSync(rawDownloadedFile)) { fs.unlinkSync(rawDownloadedFile); }
      if (convertedWordPdf && fs.existsSync(convertedWordPdf)) { fs.unlinkSync(convertedWordPdf); }
      if (convertedHeicFile && fs.existsSync(convertedHeicFile)) { fs.unlinkSync(convertedHeicFile); }
      if (convertedBackHeicFile && fs.existsSync(convertedBackHeicFile)) { fs.unlinkSync(convertedBackHeicFile); }
      if (verifiedTempFile && fs.existsSync(verifiedTempFile)) { fs.unlinkSync(verifiedTempFile); }
      if (localFile && localFile !== rawDownloadedFile && localFile !== convertedWordPdf && fs.existsSync(localFile)) { fs.unlinkSync(localFile); }
      if (backLocal && fs.existsSync(backLocal)) { fs.unlinkSync(backLocal); }
      if (combinedPath && fs.existsSync(combinedPath)) { fs.unlinkSync(combinedPath); }
    } catch(e) {}
  } catch(e) {
    console.error(logPrefix + ' Failed to print order ' + order.id + ':', e.message);
    if (rawDownloadedFile && fs.existsSync(rawDownloadedFile)) try { fs.unlinkSync(rawDownloadedFile); } catch(err){}
    if (verifiedTempFile && fs.existsSync(verifiedTempFile)) try { fs.unlinkSync(verifiedTempFile); } catch(err){}
    // Do not permanently mark order as printed when a local binary/file ENOENT error occurs
    if (e && (e.code === 'ENOENT' || /ENOENT/i.test(e.message))) {
      console.error(logPrefix + ' Local printer binary/file missing (ENOENT); keeping order unprinted for retry/alert.');
      try { tracker.unmarkOrderPrinted(order.id); } catch(err){}
    } else {
      var attempts = (failedOrderAttempts.get(order.id) || 0) + 1;
      failedOrderAttempts.set(order.id, attempts);
      if (attempts >= 2) {
        console.error(logPrefix + ' Order ' + order.id + ' failed ' + attempts + ' times; stopping auto-retries to protect queue.');
        tracker.markOrderPrinted(order.id, order.reprint_count || 0);
      } else {
        try { tracker.unmarkOrderPrinted(order.id); } catch(err){}
      }
    }
  } finally {
    activePrints.delete(order.id);
  }
}

async function printMergedBatch(batchFiles, resolvedPrinter, isColorQueue, currentBatchId, logPrefix) {
  batchFiles.forEach(function(o) { activePrints.add(o.id); });
  var downloadedItems = [];
  var mergedBatchPath = '';
  try {
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
    console.log(logPrefix + ' Customer: ' + batchFiles[0].customer_name + ' | Pre-loading ' + batchFiles.length + ' file(s) in parallel...');

    // Download all files across the batch in parallel
    var downloadTasks = [];
    for (var g = 0; g < batchFiles.length; g++) {
      var ord = batchFiles[g];
      var fileUrl = RENDER_URL + '/uploads/' + ord.file_path;
      var locFile = path.join(DOWNLOAD_DIR, ord.file_path);
      downloadTasks.push(downloadFile(fileUrl, locFile));

      if (ord.is_id_copy && ord.back_file_path) {
        var backUrl = RENDER_URL + '/uploads/' + ord.back_file_path;
        var backLoc = path.join(DOWNLOAD_DIR, ord.back_file_path);
        downloadTasks.push(downloadFile(backUrl, backLoc));
      }
    }
    await Promise.all(downloadTasks);

    for (var g = 0; g < batchFiles.length; g++) {
      var ord = batchFiles[g];
      var localFile = path.join(DOWNLOAD_DIR, ord.file_path);
      var backLocal = (ord.is_id_copy && ord.back_file_path) ? path.join(DOWNLOAD_DIR, ord.back_file_path) : '';

      var ext = path.extname(ord.file_name).toLowerCase();
      var rawDocFile = localFile;
      var convertedWordPdf = '';
      if (ext === '.docx' || ext === '.doc') {
        try {
          var baseName = path.basename(ord.file_path, ext);
          var targetPdf = path.join(DOWNLOAD_DIR, 'converted_' + baseName + '_' + Date.now() + '.pdf');
          console.log(logPrefix + ' Converting batch Word file to PDF:', ord.file_name);
          await convertWordToPdf(localFile, targetPdf);
          convertedWordPdf = targetPdf;
          localFile = targetPdf;
          ext = '.pdf';
          console.log(logPrefix + ' Batch Word file converted to PDF:', path.basename(targetPdf));
        } catch (wErr) {
          console.error(logPrefix + ' Batch Word conversion warning:', wErr.message);
        }
      }

      var convertedHeicPath = null;
      if (ext === '.heic' || ext === '.heif' || (ext !== '.pdf' && heicHelper.isHeicFile(localFile))) {
        try {
          var bhDest = path.join(DOWNLOAD_DIR, 'heic_batch_' + path.basename(ord.file_path, ext) + '_' + Date.now() + '.jpg');
          var bhRes = await heicHelper.ensurePrintableImagePath(localFile, bhDest);
          if (bhRes.convertedTempPath) {
            convertedHeicPath = bhRes.convertedTempPath;
            localFile = bhRes.path;
            ext = '.jpg';
            console.log(logPrefix + ' Converted batch HEIC to JPEG:', path.basename(localFile));
          }
        } catch (bhErr) {
          console.error(logPrefix + ' Batch HEIC conversion warning:', bhErr.message);
        }
      }

      var verifiedTempPdf = null;
      if (ext === '.pdf') {
        var vPrep = await prepareVerifiedPdfPath(localFile, ord.id);
        if (vPrep.tempVerifiedPath) {
          localFile = vPrep.path;
          verifiedTempPdf = vPrep.tempVerifiedPath;
        }
      }

      downloadedItems.push({
        order: ord,
        filePath: localFile,
        rawFilePath: rawDocFile,
        convertedPdfPath: convertedWordPdf,
        convertedHeicPath: convertedHeicPath,
        verifiedTempPath: verifiedTempPdf,
        fileName: ord.file_name,
        ext: ext,
        isIdCopy: !!ord.is_id_copy,
        runIdCombine: !!ord.is_id_copy,
        backFilePath: backLocal,
        pageRange: ord.page_range,
        orientation: (ord.orientation || 'portrait').toLowerCase()
      });
    }

    var firstOrder = batchFiles[0];
    var isDuplex = batchFiles.some(function(o) { return o.print_side === 'both'; });
    var copyNum = Math.max(1, parseInt(firstOrder.copies) || 1);
    var safeBatchTag = currentBatchId.replace(/[^a-zA-Z0-9_-]/g, '');
    mergedBatchPath = path.join(DOWNLOAD_DIR, 'batch_' + safeBatchTag + '_' + Date.now() + '.pdf');

    var combineRes = await combiner.combineBatchFilesToPdf(downloadedItems, mergedBatchPath, { isDuplex: isDuplex });
    var totalJobPages = combineRes.totalPages * copyNum;
    var printerInfo = getPrinterTimingInfo(resolvedPrinter, firstOrder.print_type, isDuplex, totalJobPages);

    var printTimeSec = (totalJobPages / printerInfo.ppm) * 60 + printerInfo.firstPrintSec;
    var printTimeMs = printTimeSec * 1000;

    console.log(logPrefix + ' Merged ' + batchFiles.length + ' files into ' + combineRes.totalPages + ' page PDF. Printing 1 continuous job to ' + resolvedPrinter + ' (' + totalJobPages + ' total pages, est ' + Math.round(printTimeSec) + 's)...');

    var pdfOpts = {
      printer: resolvedPrinter,
      silent: true,
      monochrome: !isColorQueue,
      side: isDuplex ? 'duplex' : 'simplex',
      paperSize: 'A4',
      copies: copyNum,
      orientation: (firstOrder.orientation || 'portrait').toLowerCase(),
      pagesPerSheet: firstOrder.pages_per_sheet || 1
    };

    fetchJson(RENDER_URL + '/api/orders/' + firstOrder.id + '/start-printing').catch(function(){});
    await printPdfSilent(mergedBatchPath, pdfOpts);

    await waitForSpoolerCompletion(resolvedPrinter, printTimeMs, function(currentJobCheck) {
      batchFiles.forEach(function(o) {
        postJson(RENDER_URL + '/api/orders/' + o.id + '/progress', {
          pagesPrinted: currentJobCheck.pagesPrinted,
          totalPages: currentJobCheck.totalPages || totalJobPages
        }).catch(function(){});
      });
    });

    // Mark all orders in batch as printed together cleanly with retry so kiosk never stalls mid-batch
    var markPromises = [];
    for (var item of downloadedItems) {
      var o = item.order;
      console.log(logPrefix + ' Printed batch item:', o.file_name, 'to', resolvedPrinter);
      tracker.markOrderPrinted(o.id, o.reprint_count || 0);
      markPromises.push((async function(ordId) {
        for (var rTry = 0; rTry < 3; rTry++) {
          try {
            await fetchJson(RENDER_URL + '/api/orders/' + ordId + '/mark-printed');
            return;
          } catch (mErr) {
            if (rTry < 2) await sleep(450);
          }
        }
      })(o.id));
      if (item.filePath && fs.existsSync(item.filePath)) try { fs.unlinkSync(item.filePath); } catch(e){}
      if (item.rawFilePath && item.rawFilePath !== item.filePath && fs.existsSync(item.rawFilePath)) try { fs.unlinkSync(item.rawFilePath); } catch(e){}
      if (item.convertedPdfPath && fs.existsSync(item.convertedPdfPath)) try { fs.unlinkSync(item.convertedPdfPath); } catch(e){}
      if (item.convertedHeicPath && fs.existsSync(item.convertedHeicPath)) try { fs.unlinkSync(item.convertedHeicPath); } catch(e){}
      if (item.verifiedTempPath && fs.existsSync(item.verifiedTempPath)) try { fs.unlinkSync(item.verifiedTempPath); } catch(e){}
      if (item.backFilePath && fs.existsSync(item.backFilePath)) try { fs.unlinkSync(item.backFilePath); } catch(e){}
    }
    await Promise.all(markPromises);
    batchFiles.forEach(function(o) { failedOrderAttempts.delete(o.id); });
    if (mergedBatchPath && fs.existsSync(mergedBatchPath)) try { fs.unlinkSync(mergedBatchPath); } catch(e){}
    console.log(logPrefix + ' Customer batch ' + currentBatchId + ' (' + batchFiles.length + ' files) successfully printed in 1 job!');
  } catch (e) {
    console.error(logPrefix + ' Error in batch print for ' + currentBatchId + ':', e.message);
    if (mergedBatchPath && fs.existsSync(mergedBatchPath)) try { fs.unlinkSync(mergedBatchPath); } catch(err){}
    downloadedItems.forEach(function(it) {
      if (it.convertedHeicPath && fs.existsSync(it.convertedHeicPath)) try { fs.unlinkSync(it.convertedHeicPath); } catch(err){}
      if (it.verifiedTempPath && fs.existsSync(it.verifiedTempPath)) try { fs.unlinkSync(it.verifiedTempPath); } catch(err){}
      if (it.convertedPdfPath && fs.existsSync(it.convertedPdfPath)) try { fs.unlinkSync(it.convertedPdfPath); } catch(err){}
    });
    if (e && (e.code === 'ENOENT' || /ENOENT/i.test(e.message))) {
      batchFiles.forEach(function(o) {
        try { tracker.unmarkOrderPrinted(o.id); } catch(err){}
      });
    } else {
      batchFiles.forEach(function(o) {
        var attempts = (failedOrderAttempts.get(o.id) || 0) + 1;
        failedOrderAttempts.set(o.id, attempts);
        if (attempts >= 2) {
          console.error(logPrefix + ' Batch order ' + o.id + ' failed ' + attempts + ' times; stopping auto-retries to protect queue.');
          tracker.markOrderPrinted(o.id, o.reprint_count || 0);
        } else {
          try { tracker.unmarkOrderPrinted(o.id); } catch(err){}
        }
      });
    }
  } finally {
    batchFiles.forEach(function(o) {
      activePrints.delete(o.id);
    });
  }
}

async function checkAndPrintQueue(queueType) {
  var isColorQueue = (queueType === 'color');
  var logPrefix = isColorQueue ? '[COLOR QUEUE]' : '[BW QUEUE]';

  if (isColorQueue) {
    if (isColorProcessing) return;
    isColorProcessing = true;
  } else {
    if (isBwProcessing) return;
    isBwProcessing = true;
  }

  try {
    // Sync active B&W printer selection occasionally
    if (!isColorQueue && printerConfigSyncCounter++ % 10 === 0) {
      try {
        var serverCfg = await fetchJson(RENDER_URL + '/api/admin/printer-config');
        if (serverCfg && serverCfg.bwPrinter) {
          fs.writeFileSync(PRINTER_CONFIG, JSON.stringify({ bwPrinter: serverCfg.bwPrinter }, null, 2));
        }
      } catch(e) {}
    }

    var orders = await fetchJson(RENDER_URL + '/api/admin/orders?status=accepted&unprinted=1');
    if (!Array.isArray(orders)) return;

    // Auto-heal: If server still thinks an order is unprinted, but local tracker already printed it, sync back to server!
    for (var oi = 0; oi < orders.length; oi++) {
      var ordToCheck = orders[oi];
      if (tracker.isOrderPrinted(ordToCheck.id, ordToCheck.reprint_count || 0)) {
        fetchJson(RENDER_URL + '/api/orders/' + ordToCheck.id + '/mark-printed').catch(function(){});
      }
    }

    // Filter strictly by queue type: B&W prints only B&W, Color prints only Color
    var acceptedOrders = orders.filter(function(o) {
      var isOrdColor = (o.print_type === 'color');
      if (isColorQueue ? !isOrdColor : isOrdColor) return false;
      return !tracker.isOrderPrinted(o.id, o.reprint_count || 0) && !activePrints.has(o.id);
    });

    if (acceptedOrders.length === 0) return;

    // Enforce FIFO order by payment timestamp (first to pay = first to print)
    acceptedOrders.sort(function(a, b) {
      var timeA = new Date(a.paid_at || a.created_at);
      var timeB = new Date(b.paid_at || b.created_at);
      return (timeA - timeB) || ((a.rowid || 0) - (b.rowid || 0));
    });

    // Group into batches for this queue
    var batchMap = new Map();
    var orderedBatchIds = [];
    for (var k = 0; k < acceptedOrders.length; k++) {
      var ord = acceptedOrders[k];
      var bId = ord.batch_id || ord.id;
      if (!batchMap.has(bId)) {
        batchMap.set(bId, []);
        orderedBatchIds.push(bId);
      }
      batchMap.get(bId).push(ord);
    }

    // Determine target printer for this queue
    var activeBw = BW_PRINTER_DEFAULT;
    if (fs.existsSync(PRINTER_CONFIG)) {
      try { activeBw = JSON.parse(fs.readFileSync(PRINTER_CONFIG, 'utf8')).bwPrinter || activeBw; } catch(e) {}
    }
    var requestedPrinter = isColorQueue ? COLOR_PRINTER : activeBw;
    var resolvedPrinter = await resolvePrinterName(requestedPrinter);

    for (var bIdx = 0; bIdx < orderedBatchIds.length; bIdx++) {
      var currentBatchId = orderedBatchIds[bIdx];
      var batchFiles = batchMap.get(currentBatchId) || [];
      batchFiles = batchFiles.filter(function(o) { return !tracker.isOrderPrinted(o.id, o.reprint_count || 0) && !activePrints.has(o.id); });
      if (batchFiles.length === 0) continue;

      var batchTargetPrinter = resolvedPrinter;
      if ((batchFiles[0].reprint_count || 0) > 0 && batchFiles[0].printer_name) {
        batchTargetPrinter = await resolvePrinterName(batchFiles[0].printer_name);
      }

      if (batchFiles.length === 1) {
        await printSingleOrder(batchFiles[0], batchTargetPrinter, isColorQueue, logPrefix);
      } else {
        await printMergedBatch(batchFiles, batchTargetPrinter, isColorQueue, currentBatchId, logPrefix);
      }

      // Check if ANOTHER customer batch is waiting IN THIS QUEUE (same printer tray)
      var latestOrders = await fetchJson(RENDER_URL + '/api/admin/orders?status=accepted&unprinted=1');
      var unprintedInQueue = Array.isArray(latestOrders) ? latestOrders.filter(function(o) {
        var isOrdColor = (o.print_type === 'color');
        if (isColorQueue ? !isOrdColor : isOrdColor) return false;
        return !tracker.isOrderPrinted(o.id, o.reprint_count || 0);
      }) : [];

      var hasDifferentBatchWaiting = unprintedInQueue.some(function(o) {
        return (o.batch_id || o.id) !== currentBatchId;
      });

      if (hasDifferentBatchWaiting) {
        console.log(logPrefix + ' Next customer waiting in ' + queueType.toUpperCase() + ' queue. Starting 15-second pickup safety buffer...');
        postJson(RENDER_URL + '/api/kiosk/hold', { queueType: queueType, holdSec: 15 }).catch(function(){});
        await sleep(15000);

        while (true) {
          var winCheck = await checkWindowsPrintJob(resolvedPrinter);
          if (winCheck.activeCount <= 0) {
            postJson(RENDER_URL + '/api/kiosk/hold', { queueType: queueType, holdSec: 0 }).catch(function(){});
            console.log(logPrefix + ' Windows print queue clear for ' + resolvedPrinter + '. Releasing next customer in ' + queueType.toUpperCase() + ' queue.');
            break;
          }
          postJson(RENDER_URL + '/api/kiosk/hold', { queueType: queueType, holdSec: 2 }).catch(function(){});
          console.log(logPrefix + ' Windows job still active on ' + resolvedPrinter + '. Waiting 2s...');
          await sleep(2000);
        }
      } else {
        postJson(RENDER_URL + '/api/kiosk/hold', { queueType: queueType, holdSec: 0 }).catch(function(){});
        console.log(logPrefix + ' Customer batch ' + currentBatchId + ' finished. No other customer waiting in ' + queueType.toUpperCase() + ' queue.');
      }
    }
  } catch (e) {
    console.error(logPrefix + ' Error:', e.message);
    if (e.stack) console.error(logPrefix + ' Stack:', e.stack.split('\n').slice(0,3).join('\n'));
  } finally {
    if (isColorQueue) isColorProcessing = false;
    else isBwProcessing = false;
  }
}

async function checkAndPrint() {
  // Fire both B&W and Color queues simultaneously in parallel
  checkAndPrintQueue('bw').catch(function(e) { console.error('[BW QUEUE ERROR]', e); });
  checkAndPrintQueue('color').catch(function(e) { console.error('[COLOR QUEUE ERROR]', e); });
}

var preDownloadedUrls = new Set();
var isPreDownloading = false;

async function preDownloadPendingOrders() {
  if (isPreDownloading) return;
  isPreDownloading = true;
  try {
    var pendingOrders = await fetchJson(RENDER_URL + '/api/admin/orders?status=pending&limit=15');
    if (!Array.isArray(pendingOrders) || pendingOrders.length === 0) return;

    var tasks = [];
    for (var i = 0; i < pendingOrders.length; i++) {
      var ord = pendingOrders[i];
      if (ord.file_path) {
        var fUrl = RENDER_URL + '/uploads/' + ord.file_path;
        var dest = path.join(DOWNLOAD_DIR, ord.file_path);
        if (!activeDownloads.has(dest) && !preDownloadedUrls.has(fUrl) && (!fs.existsSync(dest) || fs.statSync(dest).size === 0)) {
          preDownloadedUrls.add(fUrl);
          tasks.push(downloadFile(fUrl, dest).catch(function(e) { preDownloadedUrls.delete(fUrl); }));
        }
      }
      if (ord.is_id_copy && ord.back_file_path) {
        var bUrl = RENDER_URL + '/uploads/' + ord.back_file_path;
        var bDest = path.join(DOWNLOAD_DIR, ord.back_file_path);
        if (!activeDownloads.has(bDest) && !preDownloadedUrls.has(bUrl) && (!fs.existsSync(bDest) || fs.statSync(bDest).size === 0)) {
          preDownloadedUrls.add(bUrl);
          tasks.push(downloadFile(bUrl, bDest).catch(function(e) { preDownloadedUrls.delete(bUrl); }));
        }
      }
    }
    if (tasks.length > 0) {
      console.log('[PRE-DOWNLOAD] Pre-fetching ' + tasks.length + ' pending file(s) into local cache...');
      await Promise.all(tasks);
      console.log('[PRE-DOWNLOAD] Pre-fetch complete. Ready for instant print upon payment!');
    }
  } catch (e) {
  } finally {
    isPreDownloading = false;
  }
}

function cleanupStaleDownloads() {
  try {
    if (!fs.existsSync(DOWNLOAD_DIR)) return;
    var now = Date.now();
    var oneHourAgo = now - (60 * 60 * 1000);
    var twoMinAgo = now - (2 * 60 * 1000);
    var files = fs.readdirSync(DOWNLOAD_DIR);
    for (var f of files) {
      var fp = path.join(DOWNLOAD_DIR, f);
      try {
        var stat = fs.statSync(fp);
        var cutoff = f.indexOf('.part_') !== -1 ? twoMinAgo : oneHourAgo;
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(fp);
        }
      } catch(e) {}
    }
  } catch(e) {}
}

function startWorker() {
  console.log('Local printer agent started');
  console.log('Polling:', RENDER_URL);
  console.log('B&W printer:', BW_PRINTER);
  console.log('Color printer:', COLOR_PRINTER);
  console.log('Downloads dir:', DOWNLOAD_DIR);
  console.log('Tracking file:', TRACKING_FILE);
  console.log('Already printed:', Object.keys(printed).length, 'orders');
  if (!fs.existsSync(SUMATRA)) {
    console.error('❌ [CRITICAL] SumatraPDF executable missing at:', SUMATRA);
  } else {
    console.log('SumatraPDF binary ready:', SUMATRA);
  }
  try { fs.mkdirSync(DOWNLOAD_DIR, { recursive: true }); console.log('Downloads dir ready'); } catch(e) { console.error('Failed to create downloads dir:', e.message); }
  console.log('');
  console.log('IMPORTANT: If the BW printer prints extra copies, run this ONCE as Admin:');
  console.log('  Set-PrintConfiguration -PrinterName "' + BW_PRINTER + '" -CopyCount 1');
  console.log('');
  console.log('Checking queue every 700ms (Ultra-Fast Kiosk Mode)...');
  checkAndPrint();
  sendPrinterHeartbeat();
  setInterval(checkAndPrint, 700);
  setInterval(sendPrinterHeartbeat, 15000);
  setInterval(preDownloadPendingOrders, 3000);
  setInterval(cleanupStaleDownloads, 10 * 60 * 1000);
  preDownloadPendingOrders();
}

lockServer.once('listening', startWorker);


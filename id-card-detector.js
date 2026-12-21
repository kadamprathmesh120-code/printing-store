const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { execFile } = require('child_process');
const pdfParse = require('pdf-parse');
let sharp = null;
try { sharp = require('sharp'); } catch (e) {}

function fallbackExtractTextFromPdfStreams(buffer) {
  const raw = buffer.toString('latin1');
  const out = [];
  const inflatedChunks = [raw];
  let searchPos = 0;

  while (true) {
    const startIdx = raw.indexOf('stream', searchPos);
    if (startIdx === -1) break;
    // Skip 'endstream' and identifiers ending with 'stream'
    if (startIdx >= 1 && /[A-Za-z0-9]/.test(raw[startIdx - 1])) {
      searchPos = startIdx + 6;
      continue;
    }
    let bodyStart = startIdx + 6;
    if (raw[bodyStart] === '\r' && raw[bodyStart + 1] === '\n') bodyStart += 2;
    else if (raw[bodyStart] === '\n' || raw[bodyStart] === '\r') bodyStart += 1;
    else {
      searchPos = startIdx + 6;
      continue;
    }

    const endIdx = raw.indexOf('endstream', bodyStart);
    if (endIdx === -1) break;
    searchPos = endIdx + 9;

    const chunk = buffer.subarray(bodyStart, endIdx);
    let txt = '';
    try {
      txt = zlib.inflateSync(chunk).toString('latin1');
    } catch (e) {
      // Trim trailing newline if needed for inflate
      try {
        txt = zlib.inflateSync(chunk.subarray(0, Math.max(0, chunk.length - 1))).toString('latin1');
      } catch (e2) {
        txt = chunk.toString('latin1');
      }
    }
    inflatedChunks.push(txt);

    // 1. Extract literal strings (...) inside text blocks / general streams
    const litMatches = txt.match(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g);
    if (litMatches) {
      for (const m of litMatches) {
        const inner = m.slice(1, -1).replace(/\\([()\\])/g, '$1');
        if (/[a-zA-Z0-9]{2,}/.test(inner) && !/^D:\d{8}/.test(inner)) out.push(inner);
      }
    }

    // 2. Extract hex strings <...> inside BT ... ET text objects (used by pdf-lib StandardFonts)
    const btBlocks = txt.match(/\bBT\b[\s\S]*?\bET\b/g);
    if (btBlocks) {
      for (const block of btBlocks) {
        const hexMatches = block.match(/<([0-9A-Fa-f]{4,})>/g);
        if (hexMatches) {
          for (const hm of hexMatches) {
            const hex = hm.slice(1, -1);
            let decoded = '';
            // Handle UTF-16BE if FEFF prefix or null-padded bytes, else 1-byte WinAnsi/ASCII
            if (hex.startsWith('FEFF') && hex.length % 4 === 0) {
              for (let i = 4; i < hex.length; i += 4) {
                const code = parseInt(hex.slice(i, i + 4), 16);
                if (code >= 32 && code < 65535) decoded += String.fromCharCode(code);
              }
            } else {
              for (let i = 0; i < hex.length; i += 2) {
                const code = parseInt(hex.slice(i, i + 2), 16);
                if (code >= 32 && code <= 126) decoded += String.fromCharCode(code);
              }
            }
            if (/[a-zA-Z0-9]{2,}/.test(decoded)) out.push(decoded);
          }
        }
      }
    }
  }

  const combinedMeta = inflatedChunks.join('\n');
  const pageMatches = combinedMeta.match(/\/Type\s*\/Page(?![A-Za-z])/g);
  return {
    text: out.join(' '),
    pageCount: pageMatches ? Math.max(1, pageMatches.length) : 1
  };
}

function execFileAsync(cmd, args, timeoutMs = 9000, extraEnv = null) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, { OMP_THREAD_LIMIT: '1' }, extraEnv || {});
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 5 * 1024 * 1024, env }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

async function runWindowsOcr(imgPath) {
  const psScript = [
    "Add-Type -AssemblyName System.Runtime.WindowsRuntime;",
    "$null=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime];",
    "$null=[Windows.Storage.Streams.IRandomAccessStream,Windows.Storage,ContentType=WindowsRuntime];",
    "$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime];",
    "$null=[Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics,ContentType=WindowsRuntime];",
    "$null=[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime];",
    "$null=[Windows.Media.Ocr.OcrEngine,Windows.Media,ContentType=WindowsRuntime];",
    "$null=[Windows.Media.Ocr.OcrResult,Windows.Media,ContentType=WindowsRuntime];",
    "$asTaskGeneric=([System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'})[0];",
    "function Await($t,$r){$n=$asTaskGeneric.MakeGenericMethod($r).Invoke($null,@($t));$n.Wait(-1)|Out-Null;$n.Result};",
    "$f=Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:ID_OCR_IMG_PATH)) ([Windows.Storage.StorageFile]);",
    "$s=Await ($f.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]);",
    "$d=Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder]);",
    "$b=Await ($d.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]);",
    "$e=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages();",
    "if($e){$res=Await ($e.RecognizeAsync($b)) ([Windows.Media.Ocr.OcrResult]); if($res){Write-Output $res.Text}}"
  ].join(' ');
  const res = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], 8000, { ID_OCR_IMG_PATH: imgPath });
  return (res && res.stdout) ? res.stdout.trim() : '';
}

const NON_ID_DOCUMENT_TERMS = [
  'certificate of', 'bonafide', 'transfer certificate', 'leaving certificate',
  'income certificate', 'caste certificate', 'nationality and domicile',
  'marksheet', 'mark sheet', 'statement of marks', 'grade card',
  'application form', 'admission form', 'registration form', 'examination form',
  'hall ticket', 'admit card', 'tax invoice', 'fee receipt', 'salary slip',
  'curriculum vitae', 'resume', 'affidavit', 'declaration form', 'rent agreement',
  'bank statement', 'passbook', 'semester', 'cgpa', 'sgpa', 'syllabus'
];

const AADHAAR_FILENAME_RE = /(aadhar|aadhaar|eaadhaar|e_aadhaar|e-aadhaar|uidai)/i;
const PAN_FILENAME_RE = /((^|[^a-z])pan([^a-z]|$)|pancard|pan_card|pan-card|epancard|e_pan)/i;
const VOTER_FILENAME_RE = /(voter|epic_card|voterid|voter_id)/i;
const DL_FILENAME_RE = /(driving.?licen[cs]e|(^|[^a-z])dl([^a-z]|$))/i;

const AADHAAR_NUM_RE = /\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/;
const PAN_NUM_RE = /\b[A-Z]{5}\d{4}[A-Z]\b/;
const EPIC_NUM_RE = /\b[A-Z]{3}\d{7}\b/;

/**
 * Classifies extracted text + metadata into ID card type and layout ('card' vs 'full_page').
 */
function classifyIdDocument({ text = '', fileName = '', width = 0, height = 0, pageCount = 1, isPdf = false }) {
  const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
  const lower = cleanText.toLowerCase();
  const lowerName = String(fileName || '').toLowerCase();
  const words = cleanText ? cleanText.split(/\s+/).filter(Boolean) : [];
  const wordCount = words.length;

  // Multi-page documents (>2 pages) are regular documents, not ID cards
  if (pageCount > 2) {
    return { detected: false, reason: 'multi_page_document' };
  }

  // Filename keyword signals
  const cleanLowerName = lowerName.replace(/[_-]+/g, ' ');
  const nameHasAadhaar = AADHAAR_FILENAME_RE.test(lowerName);
  const nameHasPan = PAN_FILENAME_RE.test(lowerName);
  const nameHasVoter = VOTER_FILENAME_RE.test(lowerName);
  const nameHasDl = DL_FILENAME_RE.test(lowerName);

  const hasAadhaarNum = AADHAAR_NUM_RE.test(cleanText);
  const hasGovtIndia = lower.includes('government of india') || lower.includes('govt. of india') || lower.includes('govt of india');
  const hasPanNum = PAN_NUM_RE.test(cleanText.toUpperCase());

  // Suppress false positives for forms, certificates, marksheets, invoices, resumes, etc.
  const combinedForNonId = lower + ' ' + cleanLowerName;
  const nonIdMatchCount = NON_ID_DOCUMENT_TERMS.filter(t => combinedForNonId.includes(t)).length;
  if (nonIdMatchCount >= 1) {
    return { detected: false, reason: 'non_id_document_keyword' };
  }

  // Strong official card / letter markers (requires genuine issuer or card traits, not bare word mention)
  const hasUidaiStrong = (
    lower.includes('unique identification authority') ||
    lower.includes('identification authority of india') ||
    lower.includes('uidai.gov.in') ||
    lower.includes('uidai') ||
    lower.includes('help@uidai') ||
    lower.includes('myaadhaar') ||
    lower.includes('mera aadhaar') ||
    ((lower.includes('aadhaar') || lower.includes('aadhar')) && (
      hasAadhaarNum || hasGovtIndia || lower.includes('bharat sarkar') ||
      lower.includes('enrolment no') || lower.includes('enrollment no') || lower.includes('1947')
    ))
  );
  const hasPanStrong = (
    lower.includes('income tax department') ||
    lower.includes('permanent account number')
  );
  const hasVoterStrong = (
    lower.includes('election commission of india') ||
    lower.includes('elector photo identity') ||
    (lower.includes('identity card') && lower.includes('elector'))
  );
  const hasDlNum = /\b[A-Z]{2}\s?\d{2}\s?(?:19|20)\d{2}\d{6,7}\b/.test(cleanText.toUpperCase());
  const hasDlClasses = /\b(mcwg|lmv|hmv|trans|mcwog)\b/i.test(cleanText);
  const hasDlStrong = (
    lower.includes('driving licence') ||
    lower.includes('driving license') ||
    lower.includes('indian union driving') ||
    lower.includes('form 7 rule 16') ||
    (hasDlNum && (hasDlClasses || lower.includes('issuing authority') || lower.includes('badge no'))) ||
    (hasDlClasses && lower.includes('issuing authority'))
  );

  let cardType = null;
  let cardLabel = '';
  let confidence = 'none';

  const hasUidaiVid = /\b\d{4}[\s-]\d{4}[\s-]\d{4}[\s-]\d{4}\b/.test(cleanText);
  const hasDobDate = /\b\d{2}[\/\-]\d{2}[\/\-](19|20)\d{2}\b/.test(cleanText);
  const hasAadhaarTraits = (
    lower.includes('dob') ||
    lower.includes('year of birth') ||
    lower.includes('male') ||
    lower.includes('female') ||
    lower.includes('address') ||
    lower.includes('vid') ||
    lower.includes('1947') ||
    lower.includes('bharat sarkar') ||
    hasUidaiVid ||
    hasDobDate
  );

  if (hasUidaiStrong || (hasAadhaarNum && (hasGovtIndia || hasAadhaarTraits)) || (nameHasAadhaar && (hasAadhaarNum || hasAadhaarTraits || wordCount < 35))) {
    cardType = 'aadhaar';
    cardLabel = 'Aadhaar Card';
    confidence = hasUidaiStrong || hasAadhaarNum ? 'high' : 'medium';
  } else if (hasPanStrong || (hasPanNum && (hasGovtIndia || lower.includes('father') || lower.includes('signature') || nameHasPan)) || (nameHasPan && wordCount < 35)) {
    cardType = 'pan';
    cardLabel = 'PAN Card';
    confidence = hasPanStrong || hasPanNum ? 'high' : 'medium';
  } else if (hasVoterStrong || (EPIC_NUM_RE.test(cleanText.toUpperCase()) && (lower.includes('voter') || lower.includes('elector') || nameHasVoter)) || (nameHasVoter && wordCount < 35)) {
    cardType = 'voter_id';
    cardLabel = 'Voter ID Card';
    confidence = hasVoterStrong ? 'high' : 'medium';
  } else if (hasDlStrong || (lower.includes('authorisation to drive') || (nameHasDl && wordCount < 35))) {
    cardType = 'driving_license';
    cardLabel = 'Driving License';
    confidence = hasDlStrong ? 'high' : 'medium';
  }

  if (!cardType) {
    return { detected: false, reason: 'no_id_match' };
  }

  // Decide 'full_page' vs 'card'
  let layoutType = 'card';
  const ratio = (width > 0 && height > 0) ? (width / height) : 0;
  const isPortrait = ratio > 0 && ratio < 0.85;

  const strongFullPageCues = [
    'enrolment no', 'enrollment no', 'download date',
    'your aadhaar no', 'digitally signed', 'congratulations',
    'cut here', 'aadhaar generation', 'pan allotment', 'acknowledgement'
  ];
  const softFullPageCues = ['information', 'issue date', 'to,', 'instructions', 'letter'];
  const strongLetterCount = strongFullPageCues.filter(c => lower.includes(c)).length;
  const softLetterCount = softFullPageCues.filter(c => lower.includes(c)).length;
  const alphaWordsCount = words.filter(w => /^[a-zA-Z]{3,}$/.test(w)).length;
  const hasBothFrontAndBack = (
    (lower.includes('dob') || lower.includes('male') || lower.includes('female')) &&
    (lower.includes('address') || lower.includes('1947') || lower.includes('help@uidai'))
  );
  // Full Aadhaar sheets commonly contain multiple printed sections, repeated
  // Aadhaar numbers/issuer marks, and instruction text. Do NOT count single-card
  // back-side URLs (help@uidai.gov.in / www.uidai.gov.in) as multi-section!
  const textWithoutVid = cleanText.replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, ' ');
  const aadhaarNumberCount = (textWithoutVid.match(/\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g) || []).length;
  const cleanedForUidaiCount = lower.replace(/help@uidai\.gov\.in|www\.uidai\.gov\.in|uidai\.gov\.in/g, '');
  const uidaiMentionCount = (cleanedForUidaiCount.match(/aadhaar|aadhar|uidai|unique identification authority/g) || []).length;
  const hasMultiSectionAadhaar = cardType === 'aadhaar' && (
    aadhaarNumberCount >= 2 || (uidaiMentionCount >= 5 && alphaWordsCount >= 40)
  );

  if (isPdf) {
    // Official e-Aadhaar / e-PAN PDFs are full A4 pages unless tiny single cut card
    if (strongLetterCount >= 1 || softLetterCount >= 1 || alphaWordsCount >= 25 || hasBothFrontAndBack || (cardType === 'aadhaar' && (nameHasAadhaar || lower.includes('eaadhaar') || isPortrait))) {
      layoutType = 'full_page';
    }
  } else {
    // Image: vertical phone photos of a single cut card on a counter/desk are 'card',
    // while portrait full-page e-Aadhaar sheets (letter + front/back cutout) stay 'full_page' in normal mode.
    if (
      hasMultiSectionAadhaar ||
      strongLetterCount >= 2 ||
      (isPortrait && cardType === 'aadhaar' && (strongLetterCount >= 1 || (hasBothFrontAndBack && alphaWordsCount >= 45))) ||
      (strongLetterCount >= 1 && (hasBothFrontAndBack || (isPortrait && alphaWordsCount >= 30))) ||
      (isPortrait && hasBothFrontAndBack && alphaWordsCount >= 45 && softLetterCount >= 1)
    ) {
      layoutType = 'full_page';
    }
  }

  return {
    detected: true,
    cardType,
    cardLabel,
    layoutType,
    confidence,
    wordCount
  };
}

/**
 * Extracts text using pdf-parse (for PDF) or Tesseract CLI (for Image / scanned PDF) when available.
 */
async function extractTextFromBuffer(buffer, fileName, mimetype) {
  const ext = path.extname(fileName || '').toLowerCase();
  const isPdf = ext === '.pdf' || mimetype === 'application/pdf';
  let extractedText = '';
  let pageCount = 1;
  let detectedRotation = 0;

  // On Linux/VPS, prefer native poppler pdfinfo + pdftotext (fast, handles modern PDF 1.5/1.7 & UIDAI e-Aadhaar)
  if (isPdf && buffer && buffer.length > 0 && process.platform !== 'win32') {
    const tmpDir = os.tmpdir();
    const uid = 'idpdf_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const pdfTmp = path.join(tmpDir, uid + '.pdf');
    const imgPrefix = path.join(tmpDir, uid + '_pg');
    const tmpFiles = [pdfTmp];
    try {
      fs.writeFileSync(pdfTmp, buffer);
      const infoRes = await execFileAsync('pdfinfo', [pdfTmp], 3000);
      const mPages = (infoRes.stdout || '').match(/Pages:\s+(\d+)/i);
      if (mPages) pageCount = parseInt(mPages[1], 10) || 1;
      if (pageCount > 2) {
        return { text: '', pageCount, isPdf: true };
      }

      const txtRes = await execFileAsync('pdftotext', ['-f', '1', '-l', '2', pdfTmp, '-'], 4000);
      if (txtRes.stdout && txtRes.stdout.trim().length >= 25) {
        return { text: txtRes.stdout, pageCount, isPdf: true };
      }

      // Scanned PDF (image-only PDF): render page 1 and run tesseract OCR
      await execFileAsync('pdftoppm', ['-png', '-r', '130', '-f', '1', '-l', '1', pdfTmp, imgPrefix], 6000);
      const generated = fs.existsSync(imgPrefix + '-1.png') ? (imgPrefix + '-1.png') : (fs.existsSync(imgPrefix + '-01.png') ? (imgPrefix + '-01.png') : null);
      if (generated) {
        tmpFiles.push(generated);
        const res = await execFileAsync('tesseract', [generated, 'stdout', '--psm', '6'], 5000);
        if (res.stdout && res.stdout.trim().length > 0) {
          return { text: res.stdout, pageCount, isPdf: true };
        }
      }
    } catch (e) {
    } finally {
      for (const tf of tmpFiles) {
        try { if (fs.existsSync(tf)) fs.unlinkSync(tf); } catch (err) { }
      }
    }
  }

  if (isPdf && buffer && buffer.length > 0) {
    // Pure-JS compressed stream text extraction first (fast & immune to pdf-parse v1 ObjStm crashes)
    try {
      const fb = fallbackExtractTextFromPdfStreams(buffer);
      if (fb.pageCount > 2) {
        return { text: fb.text || '', pageCount: fb.pageCount, isPdf: true };
      }
      if (fb.text && fb.text.trim().length >= 25) {
        return { text: fb.text, pageCount: fb.pageCount || 1, isPdf: true };
      }
      extractedText = fb.text || '';
      pageCount = fb.pageCount || 1;
    } catch (e) { }

    try {
      const cleanBuf = Buffer.alloc(buffer.length);
      cleanBuf.set(buffer);
      const data = await pdfParse(cleanBuf);
      const pTxt = (data && data.text) ? data.text : '';
      const pPages = (data && data.numpages) ? data.numpages : pageCount;
      if (pTxt.trim().length > extractedText.trim().length) extractedText = pTxt;
      pageCount = pPages;
    } catch (e) { }

    return { text: extractedText, pageCount, isPdf: true };
  }

  // Image OCR via fast single-thread Tesseract (Linux/VPS) or WinRT OcrEngine (Windows localhost)
  if (buffer && buffer.length > 0 && !isPdf) {
    const tmpDir = os.tmpdir();
    const uid = 'idimg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const imgExt = ['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(ext) ? ext : '.jpg';
    const imgTmp = path.join(tmpDir, uid + imgExt);
    const rotTmps = [];
    const runOcrFile = async (fp, psm = '6', timeout = 4500) => {
      if (process.platform === 'win32') return await runWindowsOcr(fp);
      const res = await execFileAsync('tesseract', [fp, 'stdout', '--psm', psm], timeout);
      return (res && res.stdout) ? res.stdout.trim() : '';
    };
    try {
      // Resize + grayscale + normalize once for fast, high-contrast OCR (2-3x faster than full RGB)
      if (sharp) {
        await sharp(buffer).rotate().resize({ width: 920, height: 920, fit: 'inside', withoutEnlargement: true }).grayscale().normalize().jpeg({ quality: 88 }).toFile(imgTmp);
      } else {
        fs.writeFileSync(imgTmp, buffer);
      }
      extractedText = await runOcrFile(imgTmp, '6', 4500);
      let quickCheck = classifyIdDocument({ text: extractedText, fileName, isPdf: false });

      // If 0° missed, run 90° and 270° in parallel on 2 vCPUs (~2x faster than sequential)
      if (!quickCheck.detected && sharp) {
        const p90 = path.join(tmpDir, `${uid}_r90.jpg`);
        const p270 = path.join(tmpDir, `${uid}_r270.jpg`);
        rotTmps.push(p90, p270);
        await Promise.all([
          sharp(imgTmp).rotate(90).jpeg({ quality: 88 }).toFile(p90),
          sharp(imgTmp).rotate(270).jpeg({ quality: 88 }).toFile(p270)
        ]);
        const [t90, t270] = await Promise.all([runOcrFile(p90, '6', 4500), runOcrFile(p270, '6', 4500)]);
        const rotPairs = [{ deg: 90, txt: t90 }, { deg: 270, txt: t270 }];
        for (const rp of rotPairs) {
          if (!rp.txt) continue;
          const rc = classifyIdDocument({ text: rp.txt, fileName, isPdf: false });
          if (rc.detected) { extractedText = rp.txt; quickCheck = rc; detectedRotation = rp.deg; break; }
          extractedText = (extractedText ? extractedText + '\n' : '') + rp.txt;
        }
      }

      if (!quickCheck.detected && sharp) {
        const p180 = path.join(tmpDir, `${uid}_r180.jpg`);
        rotTmps.push(p180);
        await sharp(imgTmp).rotate(180).jpeg({ quality: 88 }).toFile(p180);
        const t180 = await runOcrFile(p180, '6', 4000);
        if (t180) {
          const rc180 = classifyIdDocument({ text: t180, fileName, isPdf: false });
          if (rc180.detected) { extractedText = t180; quickCheck = rc180; detectedRotation = 180; }
          else extractedText = (extractedText ? extractedText + '\n' : '') + t180;
        }
      }
    } catch (e) {
    } finally {
      try { if (fs.existsSync(imgTmp)) fs.unlinkSync(imgTmp); } catch (err) { }
      for (const rf of rotTmps) {
        try { if (fs.existsSync(rf)) fs.unlinkSync(rf); } catch (err) { }
      }
    }
  }

  return { text: extractedText, pageCount, isPdf, detectedRotation };
}

async function detectIdCard({ buffer = null, fileName = '', mimetype = '', clientText = '', width = 0, height = 0, pageCount = 1, isPdf = false }) {
  let text = clientText || '';
  let resolvedPages = parseInt(pageCount, 10) || 1;
  let resolvedIsPdf = !!isPdf || path.extname(fileName || '').toLowerCase() === '.pdf' || mimetype === 'application/pdf';
  let detectedRotation = 0;

  if (!text || text.trim().length < 20) {
    if (buffer && buffer.length > 0) {
      const extRes = await extractTextFromBuffer(buffer, fileName, mimetype);
      if (extRes.text) text = (text ? text + ' ' : '') + extRes.text;
      if (extRes.pageCount) resolvedPages = extRes.pageCount;
      resolvedIsPdf = extRes.isPdf;
      detectedRotation = extRes.detectedRotation || 0;
    }
  }

  const out = classifyIdDocument({
    text,
    fileName,
    width: parseInt(width, 10) || 0,
    height: parseInt(height, 10) || 0,
    pageCount: resolvedPages,
    isPdf: resolvedIsPdf
  });
  if (out && out.detected) {
    out.detectedRotation = detectedRotation;
  }
  return out;
}

module.exports = {
  classifyIdDocument,
  detectIdCard,
  extractTextFromBuffer
};

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');
const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRawStream, PDFRef } = require('pdf-lib');

const CA_DIR = path.join(__dirname, 'ca-roots');
const ROOTS_PEM_PATH = path.join(CA_DIR, 'india-cca-roots.pem');
const SUBCAS_PEM_PATH = path.join(CA_DIR, 'india-subcas.pem');
const AIA_CACHE_DIR = path.join(CA_DIR, 'aia-cache');

function findOpenSsl() {
  if (process.platform !== 'win32') return 'openssl';
  const candidates = [
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    'C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe',
    'openssl'
  ];
  for (const c of candidates) {
    if (c === 'openssl' || fs.existsSync(c)) return c;
  }
  return 'openssl';
}

function execOpenSsl(ossl, args, timeoutMs = 10000) {
  return spawnSync(ossl, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024
  });
}

function isSafeAiaUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (!h || h === 'localhost' || h.endsWith('.local') || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/.test(h)) {
      return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}

function fetchUrlBuffer(url, maxRedirects = 3) {
  return new Promise((resolve, reject) => {
    if (!isSafeAiaUrl(url)) return reject(new Error('Blocked AIA URL'));
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(url, { timeout: 6000, headers: { 'User-Agent': 'KadamXeroxSigVerifier/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).href;
        return fetchUrlBuffer(nextUrl, maxRedirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > 262144) {
          req.destroy();
          return reject(new Error('AIA cert too large'));
        }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Timeout'));
    });
  });
}

function convertAnyCertToPem(ossl, rawBuf, tmpDir) {
  const txt = rawBuf.toString('latin1');
  if (txt.includes('-----BEGIN CERTIFICATE-----')) {
    const blocks = txt.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
    const cleanPems = [];
    for (const blk of blocks) {
      const body = blk.replace(/-----[^-]+-----|[\r\n\s]+/g, '');
      const formatted = '-----BEGIN CERTIFICATE-----\n' + (body.match(/.{1,64}/g) || []).join('\n') + '\n-----END CERTIFICATE-----\n';
      cleanPems.push(formatted);
    }
    return cleanPems.join('\n');
  }
  // Try raw DER
  const derPath = path.join(tmpDir, 'conv_' + crypto.randomBytes(4).toString('hex') + '.der');
  fs.writeFileSync(derPath, rawBuf);
  const res = execOpenSsl(ossl, ['x509', '-inform', 'DER', '-in', derPath, '-outform', 'PEM']);
  if (res.status === 0 && res.stdout.includes('-----BEGIN CERTIFICATE-----')) {
    return res.stdout;
  }
  // Try raw base64 without headers
  const body = txt.replace(/[^A-Za-z0-9+/=]/g, '');
  if (body.length > 100) {
    const wrapped = '-----BEGIN CERTIFICATE-----\n' + (body.match(/.{1,64}/g) || []).join('\n') + '\n-----END CERTIFICATE-----\n';
    const pemPath = derPath + '.pem';
    fs.writeFileSync(pemPath, wrapped);
    const check = execOpenSsl(ossl, ['x509', '-in', pemPath, '-noout']);
    if (check.status === 0) return wrapped;
  }
  return '';
}

function extractAiaUrls(ossl, pemString, tmpDir) {
  const p = path.join(tmpDir, 'aia_' + crypto.randomBytes(4).toString('hex') + '.pem');
  fs.writeFileSync(p, pemString);
  const res = execOpenSsl(ossl, ['x509', '-in', p, '-noout', '-text']);
  if (res.status !== 0) return [];
  const urls = [];
  const matches = res.stdout.matchAll(/CA Issuers\s*-\s*URI:([^\s\r\n]+)/gi);
  for (const m of matches) {
    if (m[1]) urls.push(m[1].trim());
  }
  return urls;
}

async function resolveAiaChainPems(ossl, initialCertPems, tmpDir) {
  try { fs.mkdirSync(AIA_CACHE_DIR, { recursive: true }); } catch (e) {}
  const collected = [...initialCertPems];
  const seenUrls = new Set();
  let queue = [];
  for (const pem of initialCertPems) {
    queue.push(...extractAiaUrls(ossl, pem, tmpDir));
  }

  for (let depth = 0; depth < 3 && queue.length > 0; depth++) {
    const nextQueue = [];
    for (const url of queue) {
      if (seenUrls.has(url) || !isSafeAiaUrl(url)) continue;
      seenUrls.add(url);
      const cacheKey = crypto.createHash('sha1').update(url).digest('hex');
      const cacheFile = path.join(AIA_CACHE_DIR, cacheKey + '.pem');
      let pem = '';
      try {
        if (fs.existsSync(cacheFile)) {
          pem = fs.readFileSync(cacheFile, 'utf8');
        } else {
          const rawBuf = await fetchUrlBuffer(url);
          pem = convertAnyCertToPem(ossl, rawBuf, tmpDir);
          if (pem) fs.writeFileSync(cacheFile, pem, 'utf8');
        }
      } catch (e) {}
      if (pem) {
        collected.push(pem);
        nextQueue.push(...extractAiaUrls(ossl, pem, tmpDir));
      }
    }
    queue = nextQueue;
  }
  return collected;
}

function parseOpenSslSigningTime(cmsPrintOut) {
  // Prefer UTCTIME / GENERALIZEDTIME inside CMS signingTime signedAttr
  const m = cmsPrintOut.match(/object:\s*signingTime[\s\S]*?(?:UTCTIME|GENERALIZEDTIME):([A-Za-z0-9:\s]+GMT)/i);
  if (!m) return null;
  const d = new Date(m[1].trim());
  if (isNaN(d.getTime())) return null;
  // Sanity check: do not allow future signing times beyond 15 mins skew
  if (d.getTime() > Date.now() + 15 * 60 * 1000) return null;
  return d;
}

function parseRf2253Field(line, fieldName) {
  // Extract CN=... or O=... cleanly from OpenSSL -nameopt RFC2253 output
  const re = new RegExp(`(?:^|,\\s*)${fieldName}=((?:[^,\\\\]|\\\\.)+)`);
  const m = line.match(re);
  return m ? m[1].replace(/\\(.)/g, '$1').trim() : '';
}

function hasPdfSignatureTokens(pdfBuffer) {
  return Boolean(pdfBuffer && pdfBuffer.includes('/ByteRange') && pdfBuffer.includes('/Sig'));
}

function extractByteRangeSignatures(pdfBuffer) {
  const txt = pdfBuffer.toString('latin1');
  const sigs = [];
  const re = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;
  let m;
  while ((m = re.exec(txt)) !== null) {
    const b0 = parseInt(m[1], 10);
    const b1 = parseInt(m[2], 10);
    const b2 = parseInt(m[3], 10);
    const b3 = parseInt(m[4], 10);
    if (b0 !== 0 || b1 <= 0 || b2 <= (b0 + b1) || b3 <= 0 || (b2 + b3) > pdfBuffer.length) {
      return { validRanges: false, reason: 'INVALID_BYTERANGE_BOUNDS', sigs: [] };
    }
    const gap = txt.slice(b0 + b1, b2);
    const hm = gap.match(/<([0-9A-Fa-f\s]+)>/);
    if (!hm) return { validRanges: false, reason: 'MISSING_PKCS7_CONTENTS', sigs: [] };
    const hexStr = hm[1].replace(/\s+/g, '');
    if (hexStr.length < 32 || hexStr.length % 2 !== 0) {
      return { validRanges: false, reason: 'MALFORMED_PKCS7_HEX', sigs: [] };
    }
    sigs.push({
      b0, b1, b2, b3,
      signedBytes: Buffer.concat([pdfBuffer.subarray(b0, b0 + b1), pdfBuffer.subarray(b2, b2 + b3)]),
      derBytes: Buffer.from(hexStr, 'hex')
    });
  }
  if (sigs.length === 0) return { validRanges: false, reason: 'NO_SIGNATURES', sigs: [] };
  const lastSig = sigs[sigs.length - 1];
  if ((lastSig.b2 + lastSig.b3) !== pdfBuffer.length) {
    return { validRanges: false, reason: 'UNSIGNED_TRAILING_DATA_APPENDED', sigs: [] };
  }
  return { validRanges: true, sigs };
}

/**
 * Cryptographically verifies PDF PKCS#7/CMS digital signature(s) against pinned Indian CCA Root CAs.
 * Never trusts self-signed or tampered documents.
 */
async function verifyPdfSignatures(pdfPathOrBuffer) {
  const pdfBuffer = Buffer.isBuffer(pdfPathOrBuffer) ? pdfPathOrBuffer : fs.readFileSync(pdfPathOrBuffer);
  if (!hasPdfSignatureTokens(pdfBuffer)) {
    return { signed: false, verified: false, reason: 'NOT_SIGNED', signatures: [] };
  }
  if (!fs.existsSync(ROOTS_PEM_PATH)) {
    return { signed: true, verified: false, reason: 'MISSING_TRUST_ROOTS', signatures: [] };
  }

  const parsed = extractByteRangeSignatures(pdfBuffer);
  if (!parsed.validRanges) {
    return { signed: true, verified: false, reason: parsed.reason, signatures: [] };
  }

  const ossl = findOpenSsl();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-sig-'));
  try {
    const subCaBundle = fs.existsSync(SUBCAS_PEM_PATH) ? fs.readFileSync(SUBCAS_PEM_PATH, 'utf8') : '';
    const sigResults = [];

    for (let i = 0; i < parsed.sigs.length; i++) {
      const sig = parsed.sigs[i];
      const dataBin = path.join(tmpDir, `data_${i}.bin`);
      const derFile = path.join(tmpDir, `sig_${i}.der`);
      const outDummy = path.join(tmpDir, `out_${i}.bin`);
      const signerPem = path.join(tmpDir, `signer_${i}.pem`);
      const untrustedPem = path.join(tmpDir, `untrusted_${i}.pem`);

      fs.writeFileSync(dataBin, sig.signedBytes);
      fs.writeFileSync(derFile, sig.derBytes);

      // Step 1: Verify cryptographic PKCS#7 / CMS signature over exact ByteRange bytes
      const cmsVerify = execOpenSsl(ossl, [
        'cms', '-verify', '-binary', '-inform', 'DER',
        '-in', derFile, '-content', dataBin,
        '-noverify', '-signer', signerPem, '-out', outDummy
      ]);
      if (cmsVerify.status !== 0) {
        return {
          signed: true,
          verified: false,
          reason: 'CRYPTO_DIGEST_OR_SIGNATURE_INVALID',
          detail: (cmsVerify.stderr || '').trim().split('\n').pop(),
          signatures: sigResults
        };
      }

      // Extract embedded certificates & resolve AIA intermediate chain
      const pkcs7Out = execOpenSsl(ossl, ['pkcs7', '-inform', 'DER', '-in', derFile, '-print_certs']);
      const embeddedBlocks = (pkcs7Out.stdout || '').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
      const resolvedPems = await resolveAiaChainPems(ossl, embeddedBlocks, tmpDir);
      fs.writeFileSync(untrustedPem, [...resolvedPems, subCaBundle].filter(Boolean).join('\n'), 'utf8');

      // Extract optional CMS signingTime attribute (critical for 30-min Aadhaar/eMudhra eSign certs)
      const cmsPrint = execOpenSsl(ossl, ['cms', '-cmsout', '-print', '-inform', 'DER', '-in', derFile]);
      const signingTimeDate = parseOpenSslSigningTime(cmsPrint.stdout || '');
      const attimeArgs = signingTimeDate ? ['-attime', String(Math.floor(signingTimeDate.getTime() / 1000))] : [];

      // Step 2: Verify X.509 certificate trust chain strictly up to pinned Indian CCA Root CAs
      const chainRes = execOpenSsl(ossl, [
        'verify', '-CAfile', ROOTS_PEM_PATH, '-untrusted', untrustedPem,
        '-purpose', 'any', ...attimeArgs, signerPem
      ]);
      if (chainRes.status !== 0) {
        return {
          signed: true,
          verified: false,
          reason: 'UNTRUSTED_OR_EXPIRED_CHAIN',
          detail: ((chainRes.stdout || '') + (chainRes.stderr || '')).trim().split('\n').pop(),
          signatures: sigResults
        };
      }

      const xInfo = execOpenSsl(ossl, ['x509', '-in', signerPem, '-noout', '-subject', '-issuer', '-dates', '-nameopt', 'RFC2253']);
      const infoTxt = xInfo.stdout || '';
      const subjLine = (infoTxt.match(/subject=(.*)/) || [])[1] || '';
      const issLine = (infoTxt.match(/issuer=(.*)/) || [])[1] || '';
      sigResults.push({
        signerName: parseRf2253Field(subjLine, 'CN') || 'Verified Signer',
        organization: parseRf2253Field(subjLine, 'O') || '',
        issuerName: parseRf2253Field(issLine, 'CN') || 'CCA India Trusted CA',
        signedAt: signingTimeDate ? signingTimeDate.toISOString() : null
      });
    }

    return {
      signed: true,
      verified: sigResults.length > 0,
      reason: 'TRUSTED_CCA_VERIFIED',
      signerName: sigResults[0].signerName,
      organization: sigResults[0].organization,
      issuerName: sigResults[0].issuerName,
      signedAt: sigResults[0].signedAt,
      signatures: sigResults
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  }
}

// Clean [0 0 100 100] official Adobe-style vector Green Checkmark replacing legacy "% DSUnknown" "?" layer
const GREEN_CHECK_STREAM = Buffer.from(
  '% DSVerifiedCheck\n' +
  'q\n' +
  '0 J 0 j 4 M 1 i\n' +
  // Subtle dark drop shadow matching Adobe Reader valid signature stamp
  '0.12 0.12 0.12 rg\n' +
  '44.5 10.5 m 15.0 39.5 l 23.7 50.9 l 43.7 27.4 l 78.8 86.5 l 91.0 77.7 l h f\n' +
  // Bright Adobe green checkmark body + crisp dark outline
  '0.12 0.12 0.12 RG\n' +
  '0.000 0.702 0.231 rg\n' +
  '1.6 w\n' +
  '41.5 14.0 m 12.0 43.0 l 20.7 54.4 l 40.7 30.9 l 75.8 90.0 l 88.0 81.2 l h B\n' +
  'Q\n',
  'latin1'
);

function decodePdfStreamBytes(stream) {
  if (!stream || !stream.contents) return '';
  const filter = stream.dict && stream.dict.get(PDFName.of('Filter'));
  const isFlate = String(filter) === '/FlateDecode' || (filter instanceof PDFArray && String(filter.get(0)) === '/FlateDecode');
  try {
    const raw = isFlate ? zlib.inflateSync(Buffer.from(stream.contents)) : Buffer.from(stream.contents);
    return raw.toString('latin1');
  } catch (e) {
    return Buffer.from(stream.contents).toString('latin1');
  }
}

function replacePdfStreamBytes(doc, ref, oldStream, newBytesBuf) {
  const newDict = oldStream.dict.clone(doc.context);
  newDict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
  newDict.set(PDFName.of('Length'), doc.context.obj(0));
  const compressed = zlib.deflateSync(newBytesBuf);
  const newStream = PDFRawStream.of(newDict, compressed);
  doc.context.assign(ref, newStream);
}

/**
 * Replaces "% DSUnknown" (?) and "Signature Not Verified" text inside /Sig appearance streams
 * ONLY after cryptographic verification passes cleanly.
 */
async function createVerifiedPrintablePdfBuffer(srcBytes, precomputedVerification = null) {
  const buf = Buffer.isBuffer(srcBytes) ? srcBytes : Buffer.from(srcBytes);
  const verification = precomputedVerification || await verifyPdfSignatures(buf);
  if (!verification.signed || !verification.verified) {
    // Strictly refuse to stamp a checkmark on unsigned or invalid/untrusted signatures!
    return { ...verification, modifiedVisual: false, buffer: buf };
  }

  const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
  let modifiedCount = 0;
  const visitedRefs = new Set();

  function walkAndCleanXObjects(objOrRef, currentRef = null) {
    const target = (objOrRef instanceof PDFRef) ? doc.context.lookup(objOrRef) : objOrRef;
    const ref = (objOrRef instanceof PDFRef) ? objOrRef : currentRef;
    if (!target) return;
    if (ref) {
      const rk = ref.toString();
      if (visitedRefs.has(rk)) return;
      visitedRefs.add(rk);
    }

    if (target instanceof PDFRawStream) {
      const txt = decodePdfStreamBytes(target);
      if (txt.includes('% DSUnknown') && ref) {
        replacePdfStreamBytes(doc, ref, target, GREEN_CHECK_STREAM);
        modifiedCount++;
      } else if (/Signature\s+Not\s+Verified/i.test(txt) && ref) {
        // Replace "Signature Not Verified" cleanly with "Signature Valid" in emerald green
        const updatedTxt = txt
          .replace(/Signature\s+Not\s+Verified/gi, 'Signature Valid')
          .replace(/(\/F\d+\s+[\d.]+\s+Tf)/g, '$1 0.05 0.50 0.21 rg');
        replacePdfStreamBytes(doc, ref, target, Buffer.from(updatedTxt, 'latin1'));
        modifiedCount++;
      }
      const resDict = doc.context.lookup(target.dict.get(PDFName.of('Resources')));
      if (resDict instanceof PDFDict) walkAndCleanXObjects(resDict);
    } else if (target instanceof PDFDict) {
      const xobj = doc.context.lookup(target.get(PDFName.of('XObject')));
      if (xobj instanceof PDFDict) {
        for (const [, val] of xobj.entries()) {
          walkAndCleanXObjects(val);
        }
      }
    }
  }

  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const annotRef = annots.get(i);
      const annot = doc.context.lookup(annotRef);
      if (!(annot instanceof PDFDict)) continue;

      let isSig = String(annot.get(PDFName.of('FT'))) === '/Sig';
      if (!isSig && annot.get(PDFName.of('Parent'))) {
        const par = doc.context.lookup(annot.get(PDFName.of('Parent')));
        if (par instanceof PDFDict && String(par.get(PDFName.of('FT'))) === '/Sig') isSig = true;
      }
      if (!isSig) continue;

      // Ensure print visibility flag (Bit 3 = 4) is set on signature annotation
      annot.set(PDFName.of('F'), doc.context.obj(4));
      const ap = doc.context.lookup(annot.get(PDFName.of('AP')));
      if (ap instanceof PDFDict) {
        const apN = ap.get(PDFName.of('N'));
        if (apN) walkAndCleanXObjects(apN);
      }
    }
  }

  if (modifiedCount === 0) {
    return { ...verification, modifiedVisual: false, buffer: buf };
  }

  const outBytes = Buffer.from(await doc.save());
  return {
    ...verification,
    modifiedVisual: true,
    modifiedCount,
    buffer: outBytes
  };
}

/**
 * File-path wrapper for createVerifiedPrintablePdfBuffer; leaves srcPath untouched when no visual update is needed.
 */
async function createVerifiedPrintablePdf(srcPath, destPath) {
  const srcBytes = fs.readFileSync(srcPath);
  const res = await createVerifiedPrintablePdfBuffer(srcBytes);
  const { buffer, ...meta } = res;
  if (!meta.modifiedVisual) {
    return { ...meta, printablePath: srcPath };
  }
  fs.writeFileSync(destPath, buffer);
  return { ...meta, printablePath: destPath };
}

module.exports = {
  hasPdfSignatureTokens,
  verifyPdfSignatures,
  createVerifiedPrintablePdf,
  createVerifiedPrintablePdfBuffer
};

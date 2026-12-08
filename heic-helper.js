const fs = require('fs');
const path = require('path');

let heicConvert = null;
try {
  heicConvert = require('heic-convert');
} catch (e) {}

let sharp = null;
try {
  sharp = require('sharp');
} catch (e) {}

const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heif'];

function hasHeicMagicBytes(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf.toString('latin1', 4, 8) !== 'ftyp') return false;
  const brandSlice = buf.toString('latin1', 8, Math.min(buf.length, 32)).toLowerCase();
  return HEIC_BRANDS.some(b => brandSlice.includes(b));
}

function isHeicFile(filePathOrName, mimeType = '') {
  const s = String(filePathOrName || '').toLowerCase();
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('heic') || m.includes('heif')) return true;
  if (/\.(heic|heif)$/i.test(s)) return true;
  if (filePathOrName && fs.existsSync(filePathOrName)) {
    try {
      const fd = fs.openSync(filePathOrName, 'r');
      const head = Buffer.alloc(32);
      const bytesRead = fs.readSync(fd, head, 0, 32, 0);
      fs.closeSync(fd);
      return hasHeicMagicBytes(head.subarray(0, bytesRead));
    } catch (e) {}
  }
  return false;
}

async function convertHeicBufferToJpeg(srcBuf) {
  if (!heicConvert) {
    throw new Error('heic-convert package is not installed');
  }
  const input = Buffer.isBuffer(srcBuf) ? srcBuf : Buffer.from(srcBuf);
  const rawJpg = await heicConvert({
    buffer: input,
    format: 'JPEG',
    quality: 0.92
  });
  let outBuf = Buffer.from(rawJpg);
  if (sharp) {
    try {
      // Auto-orient EXIF rotation from iPhone/Samsung cameras cleanly into upright pixels
      outBuf = await sharp(outBuf).rotate().jpeg({ quality: 90, mozjpeg: false }).toBuffer();
    } catch (e) {}
  }
  return outBuf;
}

async function ensurePrintableImagePath(srcPath, destJpgPath) {
  if (!isHeicFile(srcPath)) {
    return { path: srcPath, convertedTempPath: null };
  }
  const srcBuf = fs.readFileSync(srcPath);
  const jpgBuf = await convertHeicBufferToJpeg(srcBuf);
  fs.mkdirSync(path.dirname(destJpgPath), { recursive: true });
  fs.writeFileSync(destJpgPath, jpgBuf);
  return { path: destJpgPath, convertedTempPath: destJpgPath };
}

module.exports = {
  hasHeicMagicBytes,
  isHeicFile,
  convertHeicBufferToJpeg,
  ensurePrintableImagePath
};

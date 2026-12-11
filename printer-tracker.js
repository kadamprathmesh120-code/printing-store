const fs = require('fs');
const path = require('path');

const TRACKING_FILE = path.join(__dirname, 'printed-orders.json');

function getPrintedOrders() {
  try {
    if (fs.existsSync(TRACKING_FILE)) {
      const content = fs.readFileSync(TRACKING_FILE, 'utf8');
      if (content.trim()) {
        return JSON.parse(content);
      }
    }
  } catch (e) {
    console.error('Error reading printed-orders.json:', e.message);
  }
  return {};
}

function isOrderPrinted(orderId, reprintCount) {
  if (!orderId) return false;
  const reqCount = Math.max(0, Number(reprintCount) || 0);
  const printed = getPrintedOrders();
  const entry = printed[orderId];
  if (typeof entry === 'number') {
    return entry >= reqCount;
  }
  if (entry === true) {
    return reqCount <= 0;
  }

  try {
    const db = require('./db');
    const row = db.prepare('SELECT is_printed, COALESCE(reprint_count, 0) AS reprint_count FROM orders WHERE id = ?').get(orderId);
    if (row && row.is_printed === 1 && (row.reprint_count || 0) >= reqCount) {
      printed[orderId] = reqCount > 0 ? reqCount : true;
      return true;
    }
  } catch (e) {}

  return false;
}

function markOrderPrinted(orderId, reprintCount) {
  if (!orderId) return;
  const reqCount = Math.max(0, Number(reprintCount) || 0);
  const printed = getPrintedOrders();
  printed[orderId] = reqCount > 0 ? reqCount : true;
  try {
    fs.writeFileSync(TRACKING_FILE, JSON.stringify(printed, null, 2));
  } catch (e) {
    console.error('Error writing printed-orders.json:', e.message);
  }

  try {
    const db = require('./db');
    db.prepare('UPDATE orders SET is_printed = 1 WHERE id = ?').run(orderId);
    // Document files are retained for Admin Preview and cleaned up by scheduled auto-cleanup (or manual delete).
  } catch (e) {
    console.error('Error updating printed status in DB:', e.message);
  }
}

function unmarkOrderPrinted(orderId) {
  if (!orderId) return;
  const printed = getPrintedOrders();
  delete printed[orderId];
  try {
    fs.writeFileSync(TRACKING_FILE, JSON.stringify(printed, null, 2));
  } catch (e) {
    console.error('Error writing printed-orders.json:', e.message);
  }

  try {
    const db = require('./db');
    db.prepare('UPDATE orders SET is_printed = 0 WHERE id = ?').run(orderId);
  } catch (e) {}
}

module.exports = {
  getPrintedOrders,
  isOrderPrinted,
  markOrderPrinted,
  unmarkOrderPrinted
};


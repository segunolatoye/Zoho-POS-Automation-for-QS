const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCRIPT_PATH = path.join(__dirname, '..', 'scripts', 'raw_printer.ps1');

function getInstalledPrinters() {
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_PATH, '-Action', 'list'], (err, stdout) => {
      if (err) {
        console.error('[PRINTER] Failed to query printers:', err.message);
        return resolve([]);
      }
      try {
        const text = (stdout || '').trim();
        if (!text) return resolve([]);
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        resolve(list);
      } catch (e) {
        console.error('[PRINTER] Failed to parse printer list:', e.message);
        resolve([]);
      }
    });
  });
}

function kickCashDrawer(printerName = '') {
  return new Promise((resolve, reject) => {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_PATH, '-Action', 'kick_drawer'];
    if (printerName) {
      args.push('-PrinterName', printerName);
    }
    execFile('powershell', args, (err, stdout, stderr) => {
      if (err) {
        console.error('[HARDWARE] Failed to kick cash drawer:', stderr || err.message);
        return resolve({ success: false, message: stderr || err.message });
      }
      console.log(`[HARDWARE] Cash drawer kick pulse sent successfully to printer "${printerName || 'Default'}".`);
      resolve({ success: true, message: 'Cash drawer opened' });
    });
  });
}

// ESC/POS Commands
const ESC = '\x1B';
const GS = '\x1D';

const CMD = {
  RESET: `${ESC}@`,
  ALIGN_LEFT: `${ESC}a\x00`,
  ALIGN_CENTER: `${ESC}a\x01`,
  ALIGN_RIGHT: `${ESC}a\x02`,
  BOLD_ON: `${ESC}E\x01`,
  BOLD_OFF: `${ESC}E\x00`,
  DOUBLE_WIDTH_ON: `${ESC}!\x20`,
  DOUBLE_HEIGHT_ON: `${ESC}!\x10`,
  DOUBLE_BOTH_ON: `${ESC}!\x30`,
  NORMAL_TEXT: `${ESC}!\x00`,
  FEED_AND_CUT: `${GS}V\x42\x01`,
  DRAWER_KICK: `${ESC}p\x00\x19\xFA${ESC}p\x01\x19\xFA`
};

function formatNaira(num) {
  const n = parseFloat(num) || 0;
  return 'NGN ' + n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function padRight(str, len) {
  const s = String(str || '');
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

function padLeft(str, len) {
  const s = String(str || '');
  return s.length >= len ? s.slice(0, len) : ' '.repeat(len - s.length) + s;
}

// Break text at spaces to fit a column. Only a word longer than the column is split.
function wrapText(str, len) {
  const lines = [];
  let line = '';
  for (let word of String(str || '').trim().split(/\s+/)) {
    if (line && line.length + 1 + word.length <= len) { line += ' ' + word; continue; }
    if (line) lines.push(line);
    while (word.length > len) { lines.push(word.slice(0, len)); word = word.slice(len); }
    line = word;
  }
  lines.push(line);
  return lines;
}

// Label on the left, value on the right. The value is never cut; it takes its own lines when both cannot fit.
function row(label, value, width) {
  const l = String(label), v = String(value);
  if (l.length + 1 + v.length <= width) return l + padLeft(v, width - l.length) + '\n';
  return l + '\n' + wrapText(v, width).map(x => padLeft(x, width) + '\n').join('');
}

// Rows of [name, ...figures]. Figure columns take the width they need and the name wraps in what is left.
function formatItemTable(head, rows, width) {
  const cols = head.slice(1).map((h, i) => 1 + Math.max(h.length, ...rows.map(r => r[i + 1].length)));
  const nameWidth = width - cols.reduce((a, b) => a + b, 0);
  const figures = r => cols.map((w, i) => padLeft(r[i + 1], w)).join('');
  // Very large figures on narrow paper: give the name the full width and put the figures below it.
  const stacked = nameWidth < 10;
  const print = r => {
    if (stacked) return wrapText(r[0], width).join('\n') + '\n' + r.slice(1).join('  ').padStart(width) + '\n';
    const [first, ...rest] = wrapText(r[0], nameWidth);
    return padRight(first, nameWidth) + figures(r) + '\n' + rest.map(x => x + '\n').join('');
  };
  return { head: print(head), rows: rows.map(print) };
}

// Store name, branch, address and phone, as set for this store. Anything not set is left out.
function storeHeader(options, width) {
  const lines = v => v ? wrapText(v, width).join('\n') + '\n' : '';
  return CMD.BOLD_ON + CMD.DOUBLE_HEIGHT_ON + lines(options.storeName || 'QUALITY SUPERSTORES') + CMD.NORMAL_TEXT
    + CMD.BOLD_ON + lines(String(options.storeBranch || '').toUpperCase()) + CMD.BOLD_OFF
    + lines(options.storeAddress)
    + (options.storePhones ? lines(`Tel: ${options.storePhones}`) : '');
}

function formatSingleEscPosReceipt(sale, options = {}) {
  const width = options.paper === '58' ? 32 : 42;
  const divider = '-'.repeat(width);
  const doubleDivider = '='.repeat(width);

  let p = '';
  p += CMD.RESET;

  // Drawer Kick pulse only if explicitly requested on the first copy
  if (options.kickDrawer === true && options.isFirstCopy) {
    p += CMD.DRAWER_KICK;
  }

  // Header
  p += CMD.ALIGN_CENTER;
  p += storeHeader(options, width);
  if (options.copyLabel) {
    p += CMD.BOLD_ON + `*** ${options.copyLabel} ***\n` + CMD.BOLD_OFF;
  }
  p += divider + '\n';

  // Sale Metadata
  p += CMD.ALIGN_LEFT;
  // Long values go onto their own line rather than off the edge of the paper.
  const field = (label, value) => {
    const lines = wrapText(value, width - 12);
    return String(value).length + 12 > width && !/\s/.test(String(value).trim())
      ? row(label, value, width)
      : padRight(label, 12) + lines.join('\n' + ' '.repeat(12)) + '\n';
  };
  p += field('Receipt #:', sale.receipt_number || sale.order_id || 'N/A');
  p += field('Date:', sale.date || new Date().toLocaleString());
  p += field('Tilled By:', sale.tilled_by || sale.salesperson || 'Staff');
  p += field('Customer:', sale.customer_name || 'Walk in Customer');
  if (sale.without_price) {
    p += CMD.BOLD_ON + `** DELIVERY NOTE / WAYBILL **\n` + CMD.BOLD_OFF;
  }
  p += doubleDivider + '\n';

  // Line Items
  const isNoPrice = !!sale.without_price;
  const table = formatItemTable(
    isNoPrice ? ['ITEM', 'QTY'] : ['ITEM', 'QTY', 'PRICE', 'TOTAL'],
    (sale.line_items || []).map(item => {
      const qty = item.quantity || 1;
      const price = parseFloat(item.unit_price || item.rate) || 0;
      const total = parseFloat(item.total || (qty * price)) || 0;
      const cells = [`${item.name || item.item_name || 'Item'} (${item.unit || 'PCS'})`, String(qty)];
      return isNoPrice ? cells : [...cells, price.toLocaleString('en-NG'), total.toLocaleString('en-NG')];
    }),
    width
  );
  p += CMD.BOLD_ON + table.head + CMD.BOLD_OFF;
  p += divider + '\n';
  p += table.rows.join('');

  p += divider + '\n';

  // Totals & Financials
  const subtotal = (sale.line_items || []).reduce((acc, i) => acc + (parseFloat(i.total || (i.quantity * (i.unit_price || i.rate))) || 0), 0);
  const discount = parseFloat(sale.discount || sale.disc) || 0;
  const grandTotal = parseFloat(sale.total) || (subtotal - discount);
  const isCredit = (sale.payment_mode || '').toLowerCase().includes('credit') || (sale.payment_mode || '').toLowerCase().includes('account') || sale.is_credit;

  if (!isNoPrice) {
    if (discount > 0) {
      p += row('Subtotal:', formatNaira(subtotal), width);
      p += row('Discount:', '-' + formatNaira(discount), width);
    }

    p += CMD.BOLD_ON + CMD.DOUBLE_HEIGHT_ON;
    p += row('TOTAL DUE:', formatNaira(grandTotal), width);
    p += CMD.NORMAL_TEXT;

    p += divider + '\n';
    const payMode = (sale.payment_mode || (isCredit ? 'CREDIT / ON ACCOUNT' : 'CASH')).toUpperCase();
    p += row('Payment Mode:', payMode, width);
    p += row(`Amount Paid:`, formatNaira(sale.amount_paid || (isCredit ? 0 : grandTotal)), width);

    if (isCredit) {
      p += CMD.BOLD_ON;
      p += row('BILLED TO ACCOUNT:', formatNaira(grandTotal), width);
      p += CMD.BOLD_OFF;
    } else if (payMode === 'CASH' || (sale.change && sale.change > 0)) {
      const change = parseFloat(sale.change) || 0;
      p += row('Change Due:', formatNaira(change), width);
    }
  } else {
    p += CMD.BOLD_ON;
    p += row('TOTAL ITEMS DELIVERED:', String((sale.line_items || []).length), width);
    if (isCredit) {
      p += row('STATUS:', 'ON ACCOUNT', width);
    }
    p += CMD.BOLD_OFF;
  }

  p += doubleDivider + '\n';

  // Footer
  p += CMD.ALIGN_CENTER;
  p += 'Thank you for shopping with us!\n';
  p += 'Goods sold in good condition\ncannot be returned.\n';

  // Cut Paper (Tight feed, no extra bottom spacing)
  p += CMD.FEED_AND_CUT;

  return Buffer.from(p, 'binary');
}

function formatEscPosReceipt(sale, options = {}) {
  const copies = parseInt(options.copies, 10) || 2;
  const buffers = [];
  const labels = copies === 2 ? ['CUSTOMER COPY', 'STORE COPY'] : [];

  for (let c = 0; c < copies; c++) {
    const copyLabel = labels[c] || (copies > 1 ? `COPY ${c + 1}` : '');
    buffers.push(formatSingleEscPosReceipt(sale, {
      ...options,
      copyLabel,
      isFirstCopy: c === 0
    }));
  }

  return Buffer.concat(buffers);
}

function formatSingleEscPosZReport(report, options = {}) {
  const width = options.paper === '58' ? 32 : 42;
  const divider = '-'.repeat(width);
  const doubleDivider = '='.repeat(width);

  let p = '';
  p += CMD.RESET;

  // Header
  p += CMD.ALIGN_CENTER;
  p += storeHeader(options, width);
  p += CMD.BOLD_ON;
  p += '*** SHIFT CLOSE / Z-REPORT ***\n';
  if (options.copyLabel) {
    p += `*** ${options.copyLabel} ***\n`;
  }
  p += CMD.BOLD_OFF;
  p += divider + '\n';

  // Metadata
  p += CMD.ALIGN_LEFT;
  p += `Report ID:    ${report.report_id || 'Z-' + Date.now().toString(36).toUpperCase()}\n`;
  p += `Terminal:     ${report.terminal_id || 'TERM-01'}\n`;
  p += `Cashier:      ${report.cashier_name || 'Staff'}\n`;
  p += `Shift Start:  ${report.opened_at || 'N/A'}\n`;
  p += `Shift Closed: ${report.closed_at || new Date().toLocaleString()}\n`;
  p += doubleDivider + '\n';

  // Sales Summary
  p += CMD.BOLD_ON;
  p += 'SALES REVENUE SUMMARY\n';
  p += CMD.BOLD_OFF;
  p += row('Total Completed Sales:', String(report.total_sales || 0), width);
  p += row('Gross Sales Revenue:', formatNaira(report.gross_revenue || 0), width);
  p += divider + '\n';

  // Payment Breakdown
  p += CMD.BOLD_ON;
  p += 'TENDER BREAKDOWN\n';
  p += CMD.BOLD_OFF;
  p += row(`Cash (${report.cash_count || 0} sales):`, formatNaira(report.cash_total || 0), width);
  p += row(`Moniepoint (${report.card_count || 0} sales):`, formatNaira(report.card_total || 0), width);
  p += row(`First Bank (${report.transfer_count || 0} sales):`, formatNaira(report.transfer_total || 0), width);
  if ((report.credit_total || 0) > 0) {
    p += row(`Credit/Debt (${report.credit_count || 0} sales):`, formatNaira(report.credit_total || 0), width);
  }
  p += doubleDivider + '\n';

  // Cash Drawer Balancing
  p += CMD.BOLD_ON;
  p += 'CASH RECONCILIATION\n';
  p += CMD.BOLD_OFF;
  p += row('Opening Cash Float:', formatNaira(report.opening_float || 0), width);
  p += row('(+) Cash Collected:', formatNaira(report.cash_total || 0), width);
  p += divider + '\n';
  const expectedCash = (report.opening_float || 0) + (report.cash_total || 0);
  p += CMD.BOLD_ON;
  p += row('EXPECTED CASH:', formatNaira(expectedCash), width);
  p += row('COUNTED CASH:', formatNaira(report.counted_cash || 0), width);
  p += CMD.BOLD_OFF;

  const variance = (report.counted_cash || 0) - expectedCash;
  let varLabel = 'BALANCED (₦0.00)';
  if (variance > 0) varLabel = `OVER (+${formatNaira(variance)})`;
  if (variance < 0) varLabel = `SHORT (-${formatNaira(Math.abs(variance))})`;

  p += CMD.BOLD_ON + CMD.DOUBLE_HEIGHT_ON;
  p += row('VARIANCE:', varLabel, width);
  p += CMD.NORMAL_TEXT;
  p += doubleDivider + '\n';

  // Signatures
  p += '\n';
  p += 'Cashier Signature:\n\n';
  p += '________________________________________\n\n';
  p += 'Store Manager Signature:\n\n';
  p += '________________________________________\n\n';

  p += CMD.ALIGN_CENTER;
  p += 'Shift officially closed and verified.\n';
  p += CMD.FEED_AND_CUT;

  return Buffer.from(p, 'binary');
}

function formatEscPosZReport(report, options = {}) {
  const copies = parseInt(options.copies, 10) || 2;
  const buffers = [];
  const labels = copies === 2 ? ['ORIGINAL COPY', 'OFFICE COPY'] : [];

  for (let c = 0; c < copies; c++) {
    const copyLabel = labels[c] || (copies > 1 ? `COPY ${c + 1}` : '');
    buffers.push(formatSingleEscPosZReport(report, {
      ...options,
      copyLabel,
      isFirstCopy: c === 0
    }));
  }

  return Buffer.concat(buffers);
}

function printDirect(printerName, buffer) {
  return new Promise((resolve) => {
    const base64 = buffer.toString('base64');
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_PATH, '-Action', 'print', '-Base64Data', base64];
    if (printerName) {
      args.push('-PrinterName', printerName);
    }
    execFile('powershell', args, (err, stdout, stderr) => {
      if (err) {
        console.error('[PRINTER] Direct print error:', stderr || err.message);
        return resolve({ success: false, message: stderr || err.message });
      }
      console.log(`[PRINTER] Print job dispatched successfully to "${printerName || 'Default'}".`);
      resolve({ success: true, message: 'Print job sent successfully' });
    });
  });
}

module.exports = {
  getInstalledPrinters,
  kickCashDrawer,
  formatEscPosReceipt,
  formatEscPosZReport,
  printDirect
};


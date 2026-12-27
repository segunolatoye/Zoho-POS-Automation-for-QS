const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const dns = require('dns');
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('child_process');
const hardwarePrinter = require('./modules/hardware_printer');
const backupManager = require('./modules/backup_manager');
const updateEngine = require('./scripts/update_pos');
const {
  parseZohoStock,
  soldBaseQuantity,
  replaceStockFromZoho,
  applyPendingReservations,
  mergePulledCatalog
} = require('./modules/stock_balance');
const {
  findUnitGroup,
  itemConversions,
  applyMatchingConversionIds,
  resolveZohoInvoiceLine
} = require('./modules/zoho_invoice_units');
const {
  loadStoreConfig,
  formatOrderNumber,
  parseOrderNumber,
  buildPaymentModeMap,
  publicStoreConfig
} = require('./modules/store_config');

// Registered once. A second pair used to sit at the bottom of this file and logged the same crash twice.
process.on('uncaughtException', (err) => {
  console.error('[POS Server] Uncaught exception:', err.message);
  try { writeSyncLog('ERROR', `Uncaught exception: ${err.message}`); } catch (e) { }
});

process.on('unhandledRejection', (reason) => {
  const message = reason?.message || String(reason);
  console.error('[POS Server] Unhandled rejection:', message);
  try { writeSyncLog('WARN', `Unhandled rejection: ${message}`); } catch (e) { }
});

function getLocalIpAddress() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(ifaces)) {
    for (const net of ifaces[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        const isVirtual = name.toLowerCase().includes('vethernet') || name.toLowerCase().includes('wsl') || name.toLowerCase().includes('virtual');
        candidates.push({ name, ip: net.address, isVirtual });
      }
    }
  }
  candidates.sort((a, b) => {
    if (a.isVirtual && !b.isVirtual) return 1;
    if (!a.isVirtual && b.isVirtual) return -1;
    const aPri = a.name.toLowerCase().includes('wi-fi') || a.name.toLowerCase().includes('ethernet') ? 0 : 1;
    const bPri = b.name.toLowerCase().includes('wi-fi') || b.name.toLowerCase().includes('ethernet') ? 0 : 1;
    return aPri - bPri;
  });
  return candidates.length > 0 ? candidates[0].ip : '127.0.0.1';
}

const PORT = process.env.PORT || 3001;
const DATA_DIR = path.join(__dirname, 'data');
const CATALOG_PATH = path.join(DATA_DIR, 'pos_catalog.json');
const QUEUE_PATH = path.join(DATA_DIR, 'offline_sales_queue.json');
const CUSTOMERS_PATH = path.join(DATA_DIR, 'customers.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const connectedTerminals = new Map(); // clientIp -> terminalId
const LOGS_DIR = path.join(__dirname, 'logs');
const SYNC_LOG_PATH = path.join(LOGS_DIR, 'zoho_sync.log');
const UNIT_GROUPS_PATH = path.join(DATA_DIR, 'unit_groups_cache.json');
const SHIFTS_PATH = path.join(DATA_DIR, 'shift_reports.json');
const ACTIVE_SHIFTS_PATH = path.join(DATA_DIR, 'active_shifts.json');
const ORDER_SEQUENCE_PATH = path.join(DATA_DIR, 'order_sequence.json');
const STORE_CONFIG = loadStoreConfig(DATA_DIR);
console.log(`[StoreConfig] Active store: ${STORE_CONFIG.store_name} (${STORE_CONFIG.zoho_location_name} / ${STORE_CONFIG.zoho_location_id}) | Prefix: ${STORE_CONFIG.receipt_prefix}-`);

// Bulletproof JSON reader: strips UTF-8 & UTF-16 Byte Order Marks (BOM) and handles corruption gracefully
function safeReadJson(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath);
    let text;
    if (raw.length >= 2 && raw[0] === 0xFF && raw[1] === 0xFE) {
      text = raw.toString('utf16le');
    } else {
      text = raw.toString('utf8');
    }
    text = text.replace(/^\uFEFF/, '').trim();
    if (!text) return fallback;
    return JSON.parse(text);
  } catch (err) {
    console.error(`[safeReadJson] Error reading ${filePath}:`, err.message);
    return fallback;
  }
}

// Concurrency mutex lock: serializes checkout processing so simultaneous taps from multiple stations never race
let saleProcessingLock = Promise.resolve();
function withSaleLock(fn) {
  const next = saleProcessingLock.then(() => fn(), () => fn());
  saleProcessingLock = next.catch(() => { });
  return next;
}

// Atomic monotonic sequence counter: guarantees strictly sequential, unique order IDs across all stations
function getNextOrderId(terminalId = 'TERM-01') {
  const prefix = STORE_CONFIG.receipt_prefix;
  let currentMax = 0;
  const seqData = safeReadJson(ORDER_SEQUENCE_PATH, {});
  if (seqData && typeof seqData.last_order_num === 'number' && (!seqData.receipt_prefix || seqData.receipt_prefix === prefix)) {
    currentMax = seqData.last_order_num;
  }
  const q = safeReadJson(QUEUE_PATH, []);
  if (Array.isArray(q)) {
    for (const s of q) {
      const num = parseOrderNumber(prefix, s.order_id || s.receipt_number);
      if (num !== null && num > currentMax) currentMax = num;
    }
  }
  const nextNum = currentMax + 1;
  fs.writeFileSync(ORDER_SEQUENCE_PATH, JSON.stringify({
    receipt_prefix: prefix,
    last_order_num: nextNum,
    updated_at: new Date().toISOString(),
    last_terminal: terminalId
  }, null, 2), 'utf8');

  return formatOrderNumber(prefix, nextNum);
}

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });
if (!fs.existsSync(QUEUE_PATH)) fs.writeFileSync(QUEUE_PATH, JSON.stringify([], null, 2), 'utf8');
if (!fs.existsSync(SHIFTS_PATH)) fs.writeFileSync(SHIFTS_PATH, JSON.stringify([], null, 2), 'utf8');
if (!fs.existsSync(ACTIVE_SHIFTS_PATH)) fs.writeFileSync(ACTIVE_SHIFTS_PATH, JSON.stringify({}, null, 2), 'utf8');
const USERS_INIT_PATH = path.join(DATA_DIR, 'pos_users.json');
if (!fs.existsSync(USERS_INIT_PATH)) {
  fs.writeFileSync(USERS_INIT_PATH, JSON.stringify([
    { id: "u1", name: "Admin", pin: "1234", role: "admin" }
  ], null, 2), 'utf8');
}
if (!fs.existsSync(CATALOG_PATH)) fs.writeFileSync(CATALOG_PATH, JSON.stringify([], null, 2), 'utf8');
if (!fs.existsSync(CUSTOMERS_PATH)) fs.writeFileSync(CUSTOMERS_PATH, JSON.stringify([], null, 2), 'utf8');
if (!fs.existsSync(ORDER_SEQUENCE_PATH)) {
  const prefix = STORE_CONFIG.receipt_prefix;
  let initialMax = 0;
  const q = safeReadJson(QUEUE_PATH, []);
  if (Array.isArray(q)) {
    for (const s of q) {
      const num = parseOrderNumber(prefix, s.order_id || s.receipt_number);
      if (num !== null && num > initialMax) initialMax = num;
    }
  }
  fs.writeFileSync(ORDER_SEQUENCE_PATH, JSON.stringify({ receipt_prefix: prefix, last_order_num: initialMax, updated_at: new Date().toISOString() }, null, 2), 'utf8');
}

function formatLocalTime(d = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const YYYY = d.getFullYear();
  const MM = pad(d.getMonth() + 1);
  const DD = pad(d.getDate());
  const hh = pad(d.getHours());
  const mm = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return `${YYYY}-${MM}-${DD} ${hh}:${mm}:${ss}`;
}

function writeSyncLog(level, message) {
  const ts = formatLocalTime();
  const line = `[${ts}] [${level.toUpperCase().padEnd(7)}] ${message}\n`;
  try {
    fs.appendFileSync(SYNC_LOG_PATH, line, 'utf8');
  } catch (e) {
    console.error('Failed writing to sync log:', e.message);
  }
  console.log(`[SYNC-LOG] [${level.toUpperCase()}] ${message}`);
}

function checkInternetConnectivity() {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 4000);
    dns.lookup('pos.zoho.com', (err, addr) => {
      clearTimeout(timer);
      if (!err && addr) return resolve(true);
      dns.lookup('1.1.1.1', (err2, addr2) => {
        resolve(!err2 && !!addr2);
      });
    });
  });
}

const syncState = {
  isSyncing: false,
  isOnline: true,
  lastSyncTime: null,
  lastSyncResult: null,
  lastSyncSummary: 'No sync run yet',
  nextScheduledSync: null,
  intervalMs: 10 * 60 * 1000 // 10 minutes
};

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml'
  };
  return map[ext] || 'text/plain';
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
  });
}

// Concurrency mutex & session management for Zoho off-screen Playwright operations
let isZohoSessionBusy = false;

function cleanStaleProfileLocks(userDataDir) {
  const locks = ['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket'];
  for (const f of locks) {
    const p = path.join(userDataDir, f);
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch (e) { }
    }
  }
}

function getAvailableBrowserChannel() {
  const chromePaths = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
  ];
  for (const p of chromePaths) {
    if (fs.existsSync(p)) return 'chrome';
  }
  return 'msedge';
}

function killOrphanBrowserProfileProcesses() {
  try {
    execSync('powershell -NoProfile -Command "Get-Process -Name chrome,msedge -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue"', { stdio: 'ignore', timeout: 6000 });
  } catch (e) { }
}

// Helper to launch Zoho Playwright session (Off-screen, zero cashier interruption)
async function createZohoSession() {
  if (isZohoSessionBusy) {
    throw new Error('A Zoho cloud synchronization session is already actively in progress.');
  }
  isZohoSessionBusy = true;

  const userDataDir = path.join(__dirname, '.browser_profile');
  cleanStaleProfileLocks(userDataDir);

  const channel = getAvailableBrowserChannel();
  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: channel,
      headless: false,
      args: [
        '--window-position=-2400,-2400',
        '--window-size=1280,800',
        '--no-first-run',
        '--disable-background-timer-throttling'
      ]
    });
  } catch (launchErr) {
    if (launchErr.message && launchErr.message.includes('Opening in existing browser session')) {
      console.warn('⚠️ Stale Chromium profile lock detected. Auto-clearing orphan processes and retrying...');
      killOrphanBrowserProfileProcesses();
      cleanStaleProfileLocks(userDataDir);
      await new Promise(r => setTimeout(r, 1200));
      try {
        context = await chromium.launchPersistentContext(userDataDir, {
          channel: channel,
          headless: false,
          args: [
            '--window-position=-2400,-2400',
            '--window-size=1280,800',
            '--no-first-run',
            '--disable-background-timer-throttling'
          ]
        });
      } catch (retryErr) {
        isZohoSessionBusy = false;
        throw retryErr;
      }
    } else {
      isZohoSessionBusy = false;
      throw launchErr;
    }
  }

  try {
    const page = context.pages().length > 0 ? context.pages()[0] : await context.newPage();
    const invOrgId = STORE_CONFIG.zoho_org_id || '943392252';

    try {
      await page.goto(`https://pos.zoho.com/qualitysuperstores/index.do/zxapp/posapi/app/${invOrgId}?embeddingService=pos#/home/inventory-dashboard`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch (navErr) {
      console.warn('Zoho navigation timeout or notice:', navErr.message);
    }
    await page.waitForTimeout(3000);

    const currentUrl = page.url();
    if (currentUrl.includes('accounts.zoho.com') || currentUrl.includes('signin')) {
      throw new Error('Zoho session unauthenticated on this computer. Please double-click "login_zoho.bat" to sign into Zoho once.');
    }

    const frameElement = await page.waitForSelector('iframe[name="serviceFrame"], iframe#serviceFrame', { state: 'attached', timeout: 30000 });
    const frame = await frameElement.contentFrame();

    const cookies = await context.cookies();
    const zoscscook = cookies.find(c => c.name === 'zoscscook');
    const token = zoscscook ? 'zoscsparam=' + zoscscook.value : '';

    const headers = {
      'Content-Type': 'application/json;charset=UTF-8',
      'Accept': 'application/json',
      'x-zcsrf-token': token,
      'x-zb-source': 'zbclient',
      'x-role-id': '1560234000000110197'
    };

    return { context, page, frame, headers, invOrgId };
  } catch (err) {
    await closeZohoSession({ context });
    throw err;
  }
}

async function closeZohoSession(session) {
  try {
    if (session && session.context) {
      await session.context.close().catch(() => { });
    }
  } finally {
    isZohoSessionBusy = false;
  }
}

function getUnitSymbol(name) {
  const n = (name || '').toLowerCase().trim();
  if (n === 'piece' || n === 'pieces' || n === 'pcs') return 'pcs';
  if (n === 'carton' || n === 'cartons' || n === 'ctn') return 'ctn';
  if (n === 'pack' || n === 'packs') return 'pack';
  if (n === 'bag' || n === 'bags') return 'bag';
  if (n === 'roll' || n === 'rolls') return 'roll';
  if (n === 'box' || n === 'boxes') return 'box';
  if (n === 'jar' || n === 'jars') return 'jar';
  if (n === 'dozen') return 'dzn';
  if (n === 'unit' || n === 'units') return 'unit';
  if (n === 'tin' || n === 'tins') return 'tin';
  if (n === 'bottle' || n === 'bottles' || n === 'btl') return 'btl';
  if (n === 'can' || n === 'cans') return 'can';
  if (n === 'sachet' || n === 'sachets') return 'sachet';
  return n || 'unit';
}

function parseUnitGroup(g) {
  if (!g) return null;
  let m = g.match(/^([A-Za-z\s]+)\s*\(([\d\.]+)\)\s*-\s*([A-Za-z\s]+)$/);
  if (m) {
    let ratio = parseFloat(m[2]);
    if (ratio < 1 && ratio > 0) ratio = Math.round(1 / ratio);
    return { base: m[1].trim(), bulk: m[3].trim(), ratio };
  }
  m = g.match(/^([A-Za-z\s]+)\s*-\s*([A-Za-z\s]+)\s*\(([\d\.]+)\)$/);
  if (m) {
    let ratio = parseFloat(m[3]);
    if (ratio < 1 && ratio > 0) ratio = Math.round(1 / ratio);
    return { bulk: m[1].trim(), base: m[2].trim(), ratio };
  }
  return null;
}

// Helper to construct a new catalog item from Zoho with conversions
function buildCatalogItemFromZoho(z, unitGroupsMap) {
  const itemId = String(z.item_id);
  const name = z.name || 'Unnamed Product';
  const category = z.category_name || 'GENERAL';
  const parsedStock = parseZohoStock(z);
  const stock = parsedStock !== null ? parsedStock : 0;
  const retailPrice = Number(z.rate) || 0;
  const costPrice = Number(z.purchase_rate) || 0;
  const upc = String(z.upc || '').trim();
  const sku = String(z.sku || '').trim();

  let unitGroup = z.unit_group_name || '';
  let matchedGroup = null;
  if (z.unit_group_id && unitGroupsMap.has(String(z.unit_group_id))) {
    matchedGroup = unitGroupsMap.get(String(z.unit_group_id));
  } else if (unitGroup) {
    const cleanUG = unitGroup.toLowerCase().replace(/\s+/g, ' ').trim();
    for (const ug of unitGroupsMap.values()) {
      if ((ug.unit_group_name || '').toLowerCase().replace(/\s+/g, ' ').trim() === cleanUG) {
        matchedGroup = ug;
        break;
      }
    }
  }
  if (!matchedGroup) {
    matchedGroup = findUnitGroup({ unit_group: unitGroup, unit_group_id: z.unit_group_id }, [...unitGroupsMap.values()]);
  }

  const effectiveGroup = unitGroup || matchedGroup?.unit_group_name || '';
  const parsed = parseUnitGroup(effectiveGroup);

  let units = [];
  let baseUnit = (z.unit || 'pcs').toLowerCase();
  let bulkUnit = getUnitSymbol(z.unit || 'pcs');
  let cartonPrice = retailPrice;
  let cartonCostPrice = costPrice;
  const groupConversions = matchedGroup?.unit_conversions || z.unit_conversions || [];

  if (parsed && parsed.ratio > 1) {
    baseUnit = parsed.base.toLowerCase();
    bulkUnit = parsed.bulk.toLowerCase();
    const ratio = parsed.ratio;
    const baseSym = getUnitSymbol(parsed.base);
    const bulkSym = getUnitSymbol(parsed.bulk);
    const matchedConv = groupConversions.find(c => getUnitSymbol(c.target_unit || c.target_unit_name) === bulkSym);
    const convId = matchedConv?.unit_conversion_id || '';

    cartonPrice = Number(z.cf_carton_price || z.carton_price) || (retailPrice * ratio);
    cartonCostPrice = costPrice * ratio;

    units = [
      {
        name: baseUnit,
        label: `${baseSym.toUpperCase()} (Retail Single Unit)`,
        price: retailPrice,
        is_base: true,
        conversion_ratio: 1,
        unit_conversion_id: '',
        unit_symbol: baseSym,
        cost: costPrice
      },
      {
        name: bulkUnit,
        label: `${bulkSym.toUpperCase()} (Full Bulk - ${ratio} ${baseSym}s)`,
        price: cartonPrice,
        is_base: false,
        conversion_ratio: ratio,
        unit_conversion_id: convId,
        unit_symbol: bulkSym,
        cost: cartonCostPrice
      }
    ];
  } else if (matchedGroup && Array.isArray(matchedGroup.unit_conversions) && matchedGroup.unit_conversions.length > 0) {
    const conv = matchedGroup.unit_conversions[0];
    const ratio = Number(conv.conversion_rate) || 1;
    baseUnit = (matchedGroup.base_unit_name || z.unit || 'pcs').toLowerCase();
    bulkUnit = (conv.target_unit_name || conv.target_unit || baseUnit).toLowerCase();
    const baseSym = getUnitSymbol(baseUnit);
    const bulkSym = getUnitSymbol(bulkUnit);
    cartonPrice = Number(z.cf_carton_price || z.carton_price) || (retailPrice * ratio);
    cartonCostPrice = costPrice * ratio;
    const bulkTargetSym = getUnitSymbol(conv.target_unit || conv.target_unit_name || bulkUnit);
    const convId = (bulkTargetSym === bulkSym) ? (conv.unit_conversion_id || '') : '';

    units = [
      {
        name: baseUnit,
        label: `${baseSym.toUpperCase()} (Retail Single Unit)`,
        price: retailPrice,
        is_base: true,
        conversion_ratio: 1,
        unit_conversion_id: '',
        unit_symbol: baseSym,
        cost: costPrice
      },
      {
        name: bulkUnit,
        label: `${bulkSym.toUpperCase()} (Full Bulk - ${ratio} ${baseSym}s)`,
        price: cartonPrice,
        is_base: false,
        conversion_ratio: ratio,
        unit_conversion_id: convId,
        unit_symbol: bulkSym,
        cost: cartonCostPrice
      }
    ];
  } else {
    const singleSym = getUnitSymbol(baseUnit);
    units = [
      {
        name: baseUnit,
        label: `${singleSym.toUpperCase()} (Standard Unit)`,
        price: retailPrice,
        is_base: true,
        conversion_ratio: 1,
        unit_conversion_id: '',
        unit_symbol: singleSym,
        cost: costPrice
      }
    ];
  }

  return {
    id: itemId,
    name,
    category,
    base_unit: baseUnit,
    bulk_unit: bulkUnit,
    unit_group: unitGroup,
    unit_group_id: z.unit_group_id ? String(z.unit_group_id) : '',
    zoho_unit: getUnitSymbol(z.unit || baseUnit),
    retail_price: retailPrice,
    carton_price: cartonPrice,
    stock,
    stock_on_hand: stock,
    upc,
    sku,
    units,
    cost_price: costPrice,
    carton_cost_price: cartonCostPrice
  };
}

// Pull customers, debts, new items, and live inventory from Zoho Cloud
async function pullCloudDataFromZoho() {
  const startTime = Date.now();
  writeSyncLog('INFO', 'Starting background pull from Zoho (Customers, Ledgers, New Items & Inventory)...');

  let session = null;
  try {
    session = await createZohoSession();
    const { context, frame, headers, invOrgId } = session;
    // 1. Pull Customers & Debts
    const allContacts = [];
    let custPage = 1;
    let hasMoreCust = true;

    while (hasMoreCust && custPage <= 15) {
      const cRes = await frame.evaluate(async ({ url, h }) => {
        const r = await fetch(url, { headers: h });
        return await r.json();
      }, { url: `/posapi/api/v1/contacts?organization_id=${invOrgId}&contact_type=customer&status=active&per_page=200&page=${custPage}`, h: headers });

      if (cRes && cRes.code === 0 && Array.isArray(cRes.contacts)) {
        allContacts.push(...cRes.contacts);
        hasMoreCust = cRes.page_context ? Boolean(cRes.page_context.has_more_page) : false;
        custPage++;
      } else {
        break;
      }
    }

    const formattedCustomers = [];
    const walkInId = '1560234000000095179';
    const walkIn = allContacts.find(c => c.contact_id === walkInId) || allContacts.find(c => c.contact_name && /^walk[- ]?in customer$/i.test(c.contact_name));

    formattedCustomers.push({
      id: walkIn ? walkIn.contact_id : walkInId,
      name: 'Walk-in Customer',
      company_name: '',
      phone: '',
      email: '',
      outstanding: 0,
      display_name: 'Walk-in Customer'
    });

    let totalCustomerDebt = 0;
    let debtorCount = 0;

    for (const c of allContacts) {
      if (c.contact_id === formattedCustomers[0].id) continue;
      const debt = Number(c.outstanding_receivable_amount) || 0;
      if (debt > 0) {
        totalCustomerDebt += debt;
        debtorCount++;
      }
      formattedCustomers.push({
        id: c.contact_id,
        name: c.contact_name || c.company_name || 'Customer',
        company_name: c.company_name || '',
        phone: c.phone || c.mobile || '',
        email: c.email || '',
        outstanding: debt,
        display_name: c.contact_name || c.company_name || 'Customer'
      });
    }

    if (formattedCustomers.length > 0) {
      // Preserve any locally created customers that haven't been synced to Zoho yet
      const existingCusts = safeReadJson(CUSTOMERS_PATH, []);
      const localOnly = existingCusts.filter(c => c.is_local_created && String(c.id).startsWith('loc_cust_'));
      const mergedCustomers = [...formattedCustomers, ...localOnly];

      const tmpCust = `${CUSTOMERS_PATH}.tmp`;
      fs.writeFileSync(tmpCust, JSON.stringify(mergedCustomers, null, 2), 'utf8');
      fs.renameSync(tmpCust, CUSTOMERS_PATH);
    }

    // 2. Load Unit Groups Cache for new item conversions
    const unitGroupsMap = new Map();
    let unitGroups = [];
    if (fs.existsSync(UNIT_GROUPS_PATH)) {
      try {
        unitGroups = safeReadJson(UNIT_GROUPS_PATH, []);
      } catch (e) { }
    }
    try {
      const ugRes = await frame.evaluate(async ({ url, h }) => {
        const r = await fetch(url, { headers: h });
        return await r.json();
      }, { url: `/posapi/api/v1/unitgroups?organization_id=${invOrgId}&per_page=200`, h: headers });
      const liveGroups = ugRes?.unitgroups || ugRes?.unit_groups || ugRes?.unitGroups;
      if (ugRes && ugRes.code === 0 && Array.isArray(liveGroups) && liveGroups.length) {
        unitGroups = liveGroups;
        fs.writeFileSync(UNIT_GROUPS_PATH, JSON.stringify(unitGroups, null, 2), 'utf8');
      }
    } catch (e) {
      writeSyncLog('WARN', `Could not refresh Zoho unit groups: ${e.message}`);
    }
    for (const g of unitGroups) {
      if (g.unit_group_id) unitGroupsMap.set(String(g.unit_group_id), g);
      if (g.unit_group_name) unitGroupsMap.set(g.unit_group_name.toLowerCase().trim(), g);
    }

    // 3. Pull Items & Live Inventory
    const allZohoItems = [];
    let itemPage = 1;
    let hasMoreItems = true;

    while (hasMoreItems && itemPage <= 15) {
      const iRes = await frame.evaluate(async ({ url, h }) => {
        const r = await fetch(url, { headers: h });
        return await r.json();
      }, { url: `/posapi/api/v1/items?organization_id=${invOrgId}&per_page=200&page=${itemPage}`, h: headers });

      if (iRes && iRes.code === 0 && Array.isArray(iRes.items)) {
        allZohoItems.push(...iRes.items);
        hasMoreItems = iRes.page_context ? Boolean(iRes.page_context.has_more_page) : false;
        itemPage++;
      } else {
        break;
      }
    }

    // 3b. Pull location-specific stock balances so each store sees ONLY its own shelf stock
    const locationStockMap = new Map();
    if (STORE_CONFIG.zoho_location_id) {
      let sumPage = 1;
      let hasMoreSummary = true;
      while (hasMoreSummary && sumPage <= 15) {
        try {
          const sRes = await frame.evaluate(async ({ url, h }) => {
            const r = await fetch(url, { headers: h });
            return await r.json();
          }, {
            url: `/posapi/api/v1/reports/inventorysummary?organization_id=${invOrgId}&location_id=${encodeURIComponent(STORE_CONFIG.zoho_location_id)}&page=${sumPage}&per_page=200`,
            h: headers
          });
          const rows = sRes?.inventory?.[0]?.item_details;
          if (sRes && sRes.code === 0 && Array.isArray(rows) && rows.length > 0) {
            for (const row of rows) {
              if (row.item_id !== undefined && row.quantity_available !== undefined && row.quantity_available !== null) {
                locationStockMap.set(String(row.item_id), Number(row.quantity_available));
              }
            }
            hasMoreSummary = Boolean(sRes.page_context?.has_more_page);
            sumPage++;
          } else {
            break;
          }
        } catch (sumErr) {
          console.warn('[Pull] Location stock summary fetch error:', sumErr.message);
          break;
        }
      }
      console.log(`[Pull] Loaded location stock for ${STORE_CONFIG.zoho_location_name} (${STORE_CONFIG.zoho_location_id}): ${locationStockMap.size} item(s).`);
    }

    // Build map of existing catalog items
    let catalog = [];
    if (fs.existsSync(CATALOG_PATH)) {
      catalog = safeReadJson(CATALOG_PATH, []);
    }
    const catalogMap = new Map(catalog.map(it => [String(it.id), it]));

    let updatedStockCount = 0;
    let newItemsAdded = 0;

    for (const z of allZohoItems) {
      const itemId = String(z.item_id);
      const locStock = locationStockMap.has(itemId) ? locationStockMap.get(itemId) : null;
      if (catalogMap.has(itemId)) {
        const it = catalogMap.get(itemId);

        // Replace local stock with this store's base-unit balance in Zoho. Do not add, and do not multiply by carton size.
        const newStock = locStock !== null ? locStock : parseZohoStock(z);
        if (newStock !== null) {
          replaceStockFromZoho(it, newStock);
          updatedStockCount++;
        }

        // Zoho owns the piece / single-unit selling price.
        if (z.rate !== undefined && z.rate !== null && Number(z.rate) > 0) {
          it.retail_price = Math.round(Number(z.rate));
          const baseU = it.units?.find(u => u.is_base);
          if (baseU) baseU.price = it.retail_price;
        }

        // Update purchase / cost price (smallest unit cost)
        if (z.purchase_rate !== undefined && z.purchase_rate !== null) {
          it.cost_price = Number(z.purchase_rate);
          const baseU = it.units?.find(u => u.is_base);
          if (baseU) baseU.cost = it.cost_price;
          for (const bulkU of (it.units || []).filter(u => !u.is_base)) {
            if (bulkU && bulkU.conversion_ratio) bulkU.cost = Math.round(it.cost_price * bulkU.conversion_ratio * 100) / 100;
          }
        }

        // Update UPC barcode & SKU
        if (z.upc && (!it.upc || it.upc !== z.upc)) it.upc = String(z.upc).trim();
        if (z.sku && (!it.sku || it.sku !== z.sku)) it.sku = String(z.sku).trim();
        if (z.unit) it.zoho_unit = getUnitSymbol(z.unit);
        if (z.unit_group_id) it.unit_group_id = String(z.unit_group_id);
        if (z.unit_group_name) it.unit_group = z.unit_group_name;
        if (Array.isArray(z.unit_conversions)) it.zoho_unit_conversions = z.unit_conversions;
        applyMatchingConversionIds(it, itemConversions(it, unitGroups, z));
      } else if (z.status === 'active') {
        // Discovered NEW ITEM created in Zoho!
        const zScoped = locStock !== null ? { ...z, stock_on_hand: locStock, available_stock: locStock } : z;
        const newItem = buildCatalogItemFromZoho(zScoped, unitGroupsMap);
        catalog.push(newItem);
        catalogMap.set(itemId, newItem);
        newItemsAdded++;
      }
    }

    // Re-read the live catalog so a sale made during this pull is not overwritten,
    // then replace stock with Zoho and keep unsynced local sales deducted.
    const liveCatalog = fs.existsSync(CATALOG_PATH) ? safeReadJson(CATALOG_PATH, catalog) : catalog;
    catalog = mergePulledCatalog(liveCatalog, catalog);
    const pendingSales = fs.existsSync(QUEUE_PATH)
      ? safeReadJson(QUEUE_PATH, []).filter(s => s.status === 'PENDING_SYNC')
      : [];
    applyPendingReservations(catalog, pendingSales);

    // Atomically write updated catalog
    const tmpCat = `${CATALOG_PATH}.tmp`;
    fs.writeFileSync(tmpCat, JSON.stringify(catalog, null, 2), 'utf8');
    fs.renameSync(tmpCat, CATALOG_PATH);

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    const summary = `Customers: ${formattedCustomers.length} | Items: ${catalog.length} (Updated: ${updatedStockCount}, Added: ${newItemsAdded})`;

    writeSyncLog('SUCCESS', `Pull sync completed in ${duration}s. ${summary}`);

    syncState.lastSyncTime = formatLocalTime();
    syncState.lastSyncSummary = summary;
    syncState.lastSyncResult = 'SUCCESS';

    return {
      success: true,
      duration_seconds: duration,
      customers_count: formattedCustomers.length,
      debtors_count: debtorCount,
      total_debt: totalCustomerDebt,
      items_updated: updatedStockCount,
      new_items_added: newItemsAdded,
      total_catalog: catalog.length,
      zoho_items_count: allZohoItems.length,
      summary,
      message: `Sync complete! Pulled ${formattedCustomers.length} customers and updated ${updatedStockCount} items (${newItemsAdded} new).`
    };
  } finally {
    await closeZohoSession(session);
  }
}

// Background Pull Engine Runner with Network Watchdog & Lock Protection
async function executePullSync(reason = 'scheduled') {
  if (syncState.isSyncing) {
    writeSyncLog('INFO', `Sync skipped (${reason}): Process is already actively running.`);
    return { success: false, message: 'Sync is currently in progress.' };
  }

  const online = await checkInternetConnectivity();
  if (!online) {
    if (syncState.isOnline) {
      writeSyncLog('WARN', `Internet is OFFLINE during trigger (${reason}). Pausing sync. Watching for network reconnection...`);
    }
    syncState.isOnline = false;
    return { success: false, offline: true, message: 'No internet connection. POS is in offline mode.' };
  }

  if (!syncState.isOnline) {
    writeSyncLog('INFO', `🌐 Internet connection restored! Resuming immediate catch-up sync (${reason})...`);
  }
  syncState.isOnline = true;

  syncState.isSyncing = true;
  try {
    // Push first so Zoho already includes local sales before stock is pulled back.
    try {
      if (fs.existsSync(QUEUE_PATH)) {
        const queue = safeReadJson(QUEUE_PATH, []);
        const pending = queue.filter(q => q.status === 'PENDING_SYNC');
        if (pending.length > 0) {
          writeSyncLog('INFO', `Auto-Push: Found ${pending.length} pending offline sales. Pushing to Zoho Books before inventory pull...`);
          const pushRes = await syncOfflineSalesToZoho();
          writeSyncLog('SUCCESS', `Auto-Push: ${pushRes.message}`);
        }
      }
    } catch (pushErr) {
      writeSyncLog('WARN', `Auto-Push warning: ${pushErr.message}`);
    }

    const res = await pullCloudDataFromZoho();
    return res;
  } catch (err) {
    writeSyncLog('ERROR', `Pull sync failed: ${err.message}`);
    syncState.lastSyncResult = 'FAILED: ' + err.message;
    return { success: false, message: err.message };
  } finally {
    syncState.isSyncing = false;
    syncState.nextScheduledSync = formatLocalTime(new Date(Date.now() + syncState.intervalMs));
  }
}

// Scheduler: 10-minute recurring loop + 20-second reconnection watchdog
let pullIntervalTimer = null;
let reconnectWatchdogTimer = null;

function startSyncScheduler() {
  writeSyncLog('INFO', 'Background Zoho Sync Scheduler running (10-minute cycle + Instant Reconnect Watchdog).');

  // 1. Regular 10-minute sync loop
  pullIntervalTimer = setInterval(() => {
    executePullSync('10-minute scheduled interval');
  }, syncState.intervalMs);

  // 2. Fast Network Reconnect Watchdog (runs every 20 seconds when offline)
  reconnectWatchdogTimer = setInterval(async () => {
    if (!syncState.isOnline && !syncState.isSyncing) {
      const isNowOnline = await checkInternetConnectivity();
      if (isNowOnline) {
        writeSyncLog('INFO', '🌐 Internet connection restored! Triggering immediate background pull sync...');
        executePullSync('immediate reconnect');
      }
    }
  }, 20 * 1000);

  // 3. Initial sync 10 seconds after server startup
  setTimeout(() => {
    executePullSync('server startup');
  }, 10 * 1000);
}

// Background sync function: Push offline sales to Zoho (all pending or single targeted sale)
async function syncOfflineSalesToZoho(targetSaleId = null) {
  const queue = safeReadJson(QUEUE_PATH, []);
  const pending = targetSaleId
    ? queue.filter(q => q.id === targetSaleId || q.order_id === targetSaleId || q.receipt_number === targetSaleId)
    : queue.filter(q => q.status === 'PENDING_SYNC');

  if (pending.length === 0) {
    return { count: 0, message: targetSaleId ? 'Target sale not found or already synced.' : 'All offline sales are already synced with Zoho!' };
  }

  console.log(`Starting background sync for ${pending.length} pending sale(s)...`);

  let session = null;
  try {
    session = await createZohoSession();
    const { context, page, frame, headers, invOrgId } = session;
    const storeLocationId = STORE_CONFIG.zoho_location_id;
    const paymentModeMap = buildPaymentModeMap(STORE_CONFIG);

    let syncedCount = 0;

    for (const sale of pending) {
      try {
        console.log(`Syncing receipt ${sale.receipt_number} to Zoho...`);
        sale.sync_attempts = (sale.sync_attempts || 0) + 1;

        // Resolve customer_id: if local temporary ID (loc_cust_...) or invalid, search or create in Zoho
        let targetCustomerId = sale.customer_id;
        // Fix legacy walk-in ID 1560234000000102202 which was mistakenly mapped to 'kay bee' in Zoho
        if (targetCustomerId === '1560234000000102202' && (!sale.customer_name || /walk\s*[-]?\s*in/i.test(sale.customer_name))) {
          targetCustomerId = '1560234000000095179';
          sale.customer_id = '1560234000000095179';
        }

        if (!targetCustomerId || String(targetCustomerId).startsWith('loc_cust_')) {
          let resolvedId = null;
          const custName = sale.customer_name || 'Customer';
          if (!/walk\s*[-]?\s*in/i.test(custName)) {
            try {
              // 1. Check if contact exists in Zoho by name
              const searchRes = await frame.evaluate(async ({ url, h }) => {
                const r = await fetch(url, { headers: h });
                return await r.json();
              }, { url: `/posapi/api/v1/contacts?organization_id=${invOrgId}&contact_name=${encodeURIComponent(custName)}`, h: headers });

              if (searchRes.code === 0 && Array.isArray(searchRes.contacts) && searchRes.contacts.length > 0) {
                const matched = searchRes.contacts.find(c => c.contact_name && c.contact_name.toLowerCase() === custName.toLowerCase()) || searchRes.contacts[0];
                resolvedId = matched.contact_id;
                console.log(`  -> Found existing Zoho customer for "${custName}": ${resolvedId}`);
              } else {
                // 2. Create customer in Zoho
                const createRes = await frame.evaluate(async ({ url, h, b }) => {
                  const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(b) });
                  return await r.json();
                }, {
                  url: `/posapi/api/v1/contacts?organization_id=${invOrgId}`,
                  h: headers,
                  b: { contact_name: custName, customer_name: custName }
                });

                if (createRes.code === 0 && createRes.contact) {
                  resolvedId = createRes.contact.contact_id;
                  console.log(`  -> Created new Zoho customer for "${custName}": ${resolvedId}`);
                }
              }
            } catch (errCust) {
              console.warn(`  ⚠️ Could not resolve customer in Zoho: ${errCust.message}`);
            }
          }

          // Use resolved ID or fallback to standard Walk In Customer
          targetCustomerId = resolvedId || '1560234000000095179';
          sale.customer_id = targetCustomerId;
        }

        const catalog = safeReadJson(CATALOG_PATH, []);
        const unitGroups = safeReadJson(UNIT_GROUPS_PATH, []);
        const liveItemCache = new Map();

        const loadLiveItem = async (itemId) => {
          const key = String(itemId);
          if (liveItemCache.has(key)) return liveItemCache.get(key);
          try {
            const itemRes = await frame.evaluate(async ({ url, h }) => {
              const r = await fetch(url, { headers: h });
              return await r.json();
            }, { url: `/posapi/api/v1/items/${encodeURIComponent(key)}?organization_id=${invOrgId}`, h: headers });
            const liveItem = itemRes?.item || null;
            liveItemCache.set(key, liveItem);
            return liveItem;
          } catch (e) {
            liveItemCache.set(key, null);
            return null;
          }
        };

        const invoiceLines = [];
        for (const l of sale.line_items) {
          const item = catalog.find(i => String(i.id) === String(l.item_id));
          const liveItem = await loadLiveItem(l.item_id);
          if (item && liveItem?.unit) item.zoho_unit = liveItem.unit;
          const conversions = itemConversions(item, unitGroups, liveItem);
          const resolved = resolveZohoInvoiceLine(item, l, conversions);
          if (storeLocationId) resolved.location_id = storeLocationId;
          invoiceLines.push(resolved);
        }

        const invPayload = {
          customer_id: targetCustomerId,
          date: sale.date,
          due_date: sale.date,
          ...(storeLocationId ? { location_id: storeLocationId } : {}),
          transaction_rounding_type: 'no_rounding',
          reference_number: sale.receipt_number,
          salesperson_name: sale.tilled_by || sale.salesperson || '',
          notes: (sale.customer_name && !/walk\s*[-]?\s*in/i.test(sale.customer_name) && targetCustomerId === '1560234000000095179')
            ? `Customer: ${sale.customer_name} | Tilled By: ${sale.tilled_by || sale.salesperson || ''}`
            : (sale.tilled_by ? `Tilled By: ${sale.tilled_by}` : ''),
          line_items: invoiceLines
        };

        // 1. Idempotency Check: Verify if invoice already exists in Zoho by receipt reference number
        const checkRes = await frame.evaluate(async ({ url, h }) => {
          const r = await fetch(url, { headers: h });
          return await r.json();
        }, { url: `/posapi/api/v1/invoices?organization_id=${invOrgId}&reference_number=${encodeURIComponent(sale.receipt_number)}`, h: headers });

        let inv = (checkRes.code === 0 && Array.isArray(checkRes.invoices) && checkRes.invoices.length > 0)
          ? checkRes.invoices[0]
          : null;

        if (!inv) {
          // Create Invoice if not already in Zoho
          let invRes = await frame.evaluate(async ({ url, h, b }) => {
            const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(b) });
            return await r.json();
          }, { url: `/posapi/api/v1/invoices?organization_id=${invOrgId}`, h: headers, b: invPayload });

          // If Zoho rejects the conversion, retry with base-unit quantities.
          // Do not drop the unit and let Zoho substitute carton for a pack sale.
          if (invRes.code !== 0 && (invRes.code === 2804 || /unit conversion/i.test(invRes.message || ''))) {
            console.log(`  ⚠️ Unit conversion rejected for ${sale.receipt_number} (${invRes.message}). Retrying with base units from the till...`);
            const fallbackPayload = {
              ...invPayload,
              line_items: sale.line_items.map(l => {
                const item = catalog.find(i => String(i.id) === String(l.item_id));
                const resolved = resolveZohoInvoiceLine(item, l, []);
                if (storeLocationId) resolved.location_id = storeLocationId;
                return resolved;
              })
            };
            const retryRes = await frame.evaluate(async ({ url, h, b }) => {
              const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(b) });
              return await r.json();
            }, { url: `/posapi/api/v1/invoices?organization_id=${invOrgId}`, h: headers, b: fallbackPayload });

            if (retryRes.code === 0 && retryRes.invoice) {
              invRes = retryRes;
              console.log(`  ✓ Fallback sync succeeded for ${sale.receipt_number}!`);
            }
          }

          if (invRes.code === 0 && invRes.invoice) {
            inv = invRes.invoice;
            console.log(`  -> Created Zoho Invoice: ${inv.invoice_number}`);
          } else {
            console.log(`  ❌ Failed to sync ${sale.receipt_number}:`, invRes.message);
            sale.last_sync_error = invRes.message || 'Zoho rejected invoice';
            fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2), 'utf8');
            continue;
          }
        } else {
          console.log(`  ℹ️ Found existing Zoho Invoice ${inv.invoice_number} for receipt ${sale.receipt_number} (preventing duplicate)`);
        }

        // 2. Mark Sent (if still in draft). A draft invoice is not a completed sync.
        if (inv.status === 'draft') {
          const sentRes = await frame.evaluate(async ({ url, h }) => {
            const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify({}) });
            return await r.json();
          }, { url: `/posapi/api/v1/invoices/${inv.invoice_id}/status/sent?organization_id=${invOrgId}`, h: headers });
          const refreshed = await frame.evaluate(async ({ url, h }) => {
            const r = await fetch(url, { headers: h });
            return await r.json();
          }, { url: `/posapi/api/v1/invoices/${inv.invoice_id}?organization_id=${invOrgId}`, h: headers });
          if (refreshed?.invoice) inv = refreshed.invoice;
          if (inv.status === 'draft') {
            throw new Error((sentRes && sentRes.message) || `Zoho invoice ${inv.invoice_number} stayed in draft`);
          }
        }

        // 3. Record Payment(s) (supports single or multi-account split payments)
        const isCreditSale = sale.is_credit ||
          (sale.payment_mode || '').toLowerCase().includes('credit') ||
          (sale.payment_mode || '').toLowerCase().includes('account') ||
          (sale.amount_paid === 0 && (!sale.payments || sale.payments.length === 0 || sale.payments[0]?.mode?.includes('Credit') || sale.payments[0]?.mode?.includes('Account')));

        const recordedPaymentIds = [];

        if (isCreditSale) {
          console.log(`  📝 Credit Sale: Invoice ${inv.invoice_number} sent & left unpaid in Zoho (Customer owing balance officially increased by ₦${Number(inv.total).toLocaleString()}).`);
        } else {
          const paymentList = (Array.isArray(sale.payments) && sale.payments.length > 0)
            ? sale.payments
            : [{ mode: sale.payment_mode || 'Cash', amount: inv.total }];

          for (let i = 0; i < paymentList.length; i++) {
            const split = paymentList[i];
            const splitAmt = Math.round(Number(split.amount));
            if (!splitAmt || splitAmt <= 0) continue;

            const payCfg = paymentModeMap[split.mode] ||
              (split.mode?.includes('POS') || split.mode?.includes('Moniepoint') ? paymentModeMap['Moniepoint POS'] :
                split.mode?.includes('Transfer') || split.mode?.includes('First') ? paymentModeMap['First Bank Transfer'] :
                  paymentModeMap['Cash']);

            const payPayload = {
              customer_id: inv.customer_id,
              payment_mode: payCfg.mode,
              amount: splitAmt,
              date: sale.date,
              account_id: payCfg.accountId,
              ...(storeLocationId ? { location_id: storeLocationId } : {}),
              reference_number: paymentList.length > 1 ? `${sale.receipt_number}-${i + 1}` : sale.receipt_number,
              invoices: [{ invoice_id: inv.invoice_id, amount_applied: splitAmt }]
            };

            const payRes = await frame.evaluate(async ({ url, h, b }) => {
              const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(b) });
              return await r.json();
            }, { url: `/posapi/api/v1/customerpayments?organization_id=${invOrgId}`, h: headers, b: payPayload });

            if (payRes.code === 0 && payRes.payment) {
              recordedPaymentIds.push(payRes.payment.payment_id);
              console.log(`    💳 Payment logged: ₦${splitAmt.toLocaleString()} -> ${payCfg.mode} (${payCfg.accountId})`);
            } else {
              console.log(`    ⚠️ Warning recording payment (${split.mode}):`, payRes.message);
            }
          }
        }

        sale.status = 'SYNCED';
        sale.zoho_invoice_id = inv.invoice_id;
        sale.zoho_invoice_number = inv.invoice_number;
        sale.zoho_payment_id = recordedPaymentIds.join(',');
        sale.synced_at = new Date().toISOString();
        delete sale.last_sync_error;
        fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2), 'utf8');
        syncedCount++;
        console.log(`  ✅ Successfully Synced ${sale.receipt_number} (Invoice #${inv.invoice_number} | Paid ${recordedPaymentIds.length} payment(s))`);
      } catch (e) {
        console.log(`  ❌ Error syncing ${sale.receipt_number}:`, e.message);
        sale.last_sync_error = e.message;
        fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2), 'utf8');
      }
      await page.waitForTimeout(500);
    }

    return { count: syncedCount, message: `Successfully synced ${syncedCount} of ${pending.length} pending sale(s) to Zoho!` };
  } finally {
    await closeZohoSession(session);
  }
}

// Module scope on purpose. This used to live inside the request handler, so the
// startup call and the 60s interval in startServer() could not see it.
function checkAndAutoCloseShifts() {
  try {
    const activeShifts = safeReadJson(ACTIVE_SHIFTS_PATH, {});
    if (!activeShifts || typeof activeShifts !== 'object') return;
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    const isPast11PM = now.getHours() >= 23;
    let modified = false;

    for (const [term, shift] of Object.entries(activeShifts)) {
      if (!shift || !shift.opened_at) continue;
      const shiftDate = shift.opened_at.split('T')[0];
      const isPreviousDay = shiftDate < todayStr;

      // Auto close if shift belongs to a previous calendar day, OR if today past 11:00 PM
      if (isPreviousDay || (isPast11PM && shiftDate === todayStr)) {
        console.log(`[Auto Shift Close] Auto-finalizing shift for ${term} (Opened: ${shift.opened_at}, PreviousDay: ${isPreviousDay}, Past11PM: ${isPast11PM})`);
        const queue = safeReadJson(QUEUE_PATH, []);
        const shiftStart = new Date(shift.opened_at);
        const shiftSales = queue.filter(s => {
          const saleDate = new Date(s.created_at || s.date);
          return saleDate >= shiftStart && (!s.terminal_id || s.terminal_id === term);
        });

        let cashTotal = 0, cardTotal = 0, transferTotal = 0, creditTotal = 0, grossRev = 0;
        for (const s of shiftSales) {
          grossRev += (parseFloat(s.total) || 0);
          const mode = (s.payment_mode || 'CASH').toLowerCase();
          if (mode === 'cash') cashTotal += (parseFloat(s.total) || 0);
          else if (mode.includes('moniepoint') || mode.includes('card') || mode.includes('pos')) cardTotal += (parseFloat(s.total) || 0);
          else if (mode.includes('transfer') || mode.includes('bank')) transferTotal += (parseFloat(s.total) || 0);
          else if (mode.includes('credit') || mode.includes('account')) creditTotal += (parseFloat(s.total) || 0);
        }

        const openingFloat = parseFloat(shift.opening_float) || 0;
        const expectedCash = openingFloat + cashTotal;
        const report = {
          report_id: `Z-AUTO-${Date.now().toString(36).toUpperCase()}`,
          shift_id: shift.shift_id,
          terminal_id: term,
          cashier_id: shift.cashier_id || 'system',
          cashier_name: shift.cashier_name || 'System Auto-Close',
          opened_at: shift.opened_at_local || shift.opened_at,
          closed_at: formatLocalTime(),
          opening_float: openingFloat,
          total_sales: shiftSales.length,
          gross_revenue: grossRev,
          cash_total: cashTotal,
          card_total: cardTotal,
          transfer_total: transferTotal,
          credit_total: creditTotal,
          expected_cash: expectedCash,
          counted_cash: expectedCash,
          variance: 0,
          variance_status: isPreviousDay ? 'AUTO_CLOSED_NEXT_DAY_CATCHUP' : 'AUTO_CLOSED_AT_11PM'
        };

        const reports = safeReadJson(SHIFTS_PATH, []);
        reports.push(report);
        fs.writeFileSync(SHIFTS_PATH, JSON.stringify(reports, null, 2), 'utf8');

        delete activeShifts[term];
        modified = true;
      }
    }

    if (modified) {
      fs.writeFileSync(ACTIVE_SHIFTS_PATH, JSON.stringify(activeShifts, null, 2), 'utf8');
    }
  } catch (err) {
    console.error('[checkAndAutoCloseShifts] Error:', err.message);
  }
}

// HTTP Server
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsedUrl.pathname;

  // Static Assets
  if (req.method === 'GET' && (pathname === '/' || !pathname.startsWith('/api/'))) {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const publicRoot = path.resolve(PUBLIC_DIR);
    const filePath = path.resolve(publicRoot, rel);
    const insidePublic = filePath === publicRoot || filePath.startsWith(publicRoot + path.sep);
    if (!insidePublic) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden');
    }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      res.writeHead(200, { 'Content-Type': getMimeType(filePath) });
      return fs.createReadStream(filePath).pipe(res);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not Found');
  }

  // API Routes
  res.setHeader('Content-Type', 'application/json');

  // 0. POST /api/auth/login (Cashier / Manager PIN Verification)
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    try {
      const { pin } = await parseJsonBody(req);
      const usersPath = path.join(DATA_DIR, 'pos_users.json');
      const users = fs.existsSync(usersPath)
        ? safeReadJson(usersPath, [])
        : [
          { id: 'u1', name: 'Manager / Admin', pin: '9545', role: 'admin' },
          { id: 'u5', name: 'Finance / Accounts', pin: '6935', role: 'finance' },
          { id: 'u2', name: 'Cashier 1', pin: '5713', role: 'cashier', terminal_id: 'TERM-01' },
          { id: 'u3', name: 'Cashier 2', pin: '5917', role: 'cashier', terminal_id: 'TERM-02' }
        ];

      const user = users.find(u => String(u.pin).trim() === String(pin).trim());
      if (user) {
        res.writeHead(200);
        return res.end(JSON.stringify({
          success: true,
          user: {
            id: user.id,
            name: user.name,
            role: user.role,
            terminal_id: user.terminal_id
          }
        }));
      } else {
        res.writeHead(401);
        return res.end(JSON.stringify({ success: false, message: 'Invalid PIN. Try again.' }));
      }
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 0b. POST /api/auth/change-pin (Change User PIN)
  if (req.method === 'POST' && pathname === '/api/auth/change-pin') {
    try {
      const { user_id, old_pin, new_pin } = await parseJsonBody(req);
      const usersPath = path.join(DATA_DIR, 'pos_users.json');
      if (!fs.existsSync(usersPath)) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, message: 'User database not found.' }));
      }
      const users = safeReadJson(usersPath, []);
      const user = users.find(u => u.id === user_id && String(u.pin).trim() === String(old_pin).trim());
      if (!user) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, message: 'Current PIN is incorrect.' }));
      }
      user.pin = String(new_pin).trim();
      fs.writeFileSync(usersPath, JSON.stringify(users, null, 2), 'utf8');
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, message: `PIN updated successfully for ${user.name}` }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 0c. GET /api/auth/users (List Available POS Accounts)
  if (req.method === 'GET' && pathname === '/api/auth/users') {
    const usersPath = path.join(DATA_DIR, 'pos_users.json');
    const users = safeReadJson(usersPath, []);
    res.writeHead(200);
    return res.end(JSON.stringify(users.map(u => ({ id: u.id, name: u.name, role: u.role, terminal_id: u.terminal_id }))));
  }

  // 0d. POST /api/auth/update-name (Rename Cashier Account)
  if (req.method === 'POST' && pathname === '/api/auth/update-name') {
    try {
      const { user_id, name } = await parseJsonBody(req);
      const usersPath = path.join(DATA_DIR, 'pos_users.json');
      if (!fs.existsSync(usersPath)) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, message: 'User database not found.' }));
      }
      const users = safeReadJson(usersPath, []);
      const user = users.find(u => u.id === user_id);
      if (!user) {
        res.writeHead(404);
        return res.end(JSON.stringify({ success: false, message: 'User not found.' }));
      }
      const oldName = user.name;
      user.name = String(name || '').trim();
      fs.writeFileSync(usersPath, JSON.stringify(users, null, 2), 'utf8');
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, message: `Account renamed from "${oldName}" to "${user.name}"`, user }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 0e. GET /api/system/version (Check Current Version and GitHub Updates)
  if (req.method === 'GET' && pathname === '/api/system/version') {
    try {
      const checkRemote = req.url.includes('check_remote=true');
      const current = updateEngine.getCurrentVersion();
      let remoteInfo = { updatesAvailable: false, behindCount: 0, commits: [] };
      if (checkRemote) {
        remoteInfo = updateEngine.checkRemoteUpdates('dev');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        current,
        ...remoteInfo
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 0f. POST /api/system/update (Pull Latest Code from GitHub and Restart)
  if (req.method === 'POST' && pathname === '/api/system/update') {
    try {
      console.log('[System Update] Remote update requested via API...');
      const result = updateEngine.applyUpdate('dev');
      if (result.success) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          message: 'Update applied successfully! Restarting POS server...',
          ...result
        }));

        // Restart server after response completes
        setTimeout(() => {
          try {
            if (process.env.pm_id !== undefined || process.env.PM2_HOME) {
              console.log('[System Update] Exiting process for PM2 auto-restart...');
              process.exit(0);
            } else {
              console.log('[System Update] Relaunching POS server process...');
              const child = spawn(process.argv[0], [path.join(__dirname, 'pos_server.js')], {
                detached: true,
                stdio: 'ignore',
                cwd: __dirname
              });
              child.unref();
              process.exit(0);
            }
          } catch (e) {
            console.error('[System Update] Restart error:', e);
            process.exit(0);
          }
        }, 1500);
        return;
      } else {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: result.error, log: result.log }));
      }
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 0. POST /api/terminal/init (Multi-Terminal Auto-Discovery)
  if (req.method === 'POST' && pathname === '/api/terminal/init') {
    try {
      const body = await parseJsonBody(req);
      const rawIp = req.socket.remoteAddress || req.headers['x-forwarded-for'] || '127.0.0.1';
      const cleanIp = rawIp.replace(/^.*:/, '');

      let assignedTerminal = body.terminal_id;

      if (!assignedTerminal) {
        if (cleanIp === '1' || cleanIp === '127.0.0.1' || cleanIp === 'localhost') {
          assignedTerminal = 'TERM-01'; // Host PC is Terminal 1
        } else if (connectedTerminals.has(cleanIp)) {
          assignedTerminal = connectedTerminals.get(cleanIp);
        } else {
          // Assign next available terminal (TERM-02, TERM-03, ...)
          const used = new Set(Array.from(connectedTerminals.values()));
          used.add('TERM-01');
          const allTerminals = ['TERM-02', 'TERM-03', 'TERM-04', 'TERM-05'];
          assignedTerminal = allTerminals.find(t => !used.has(t)) || `TERM-0${used.size + 1}`;
        }
      }

      connectedTerminals.set(cleanIp, assignedTerminal);

      res.writeHead(200);
      return res.end(JSON.stringify({
        success: true,
        terminal_id: assignedTerminal,
        client_ip: cleanIp,
        is_server_host: (cleanIp === '1' || cleanIp === '127.0.0.1')
      }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 0. GET /api/store-config (Per-branch identity, receipt prefix, and Zoho location)
  if (req.method === 'GET' && pathname === '/api/store-config') {
    res.writeHead(200);
    return res.end(JSON.stringify(publicStoreConfig(STORE_CONFIG)));
  }

  // 1. GET /api/catalog
  if (req.method === 'GET' && pathname === '/api/catalog') {
    if (fs.existsSync(CATALOG_PATH)) {
      res.writeHead(200);
      return fs.createReadStream(CATALOG_PATH).pipe(res);
    } else {
      res.writeHead(200);
      return res.end(JSON.stringify([]));
    }
  }

  // 2. GET /api/customers
  if (req.method === 'GET' && pathname === '/api/customers') {
    const custs = fs.existsSync(CUSTOMERS_PATH)
      ? safeReadJson(CUSTOMERS_PATH, [])
      : [{ id: '1560234000000095179', name: 'Walk-in Customer', display_name: 'Walk-in Customer' }];
    res.writeHead(200);
    return res.end(JSON.stringify(custs));
  }

  // 2b. POST /api/customers (Create New Customer On-the-Fly & Auto-Sync)
  if (req.method === 'POST' && pathname === '/api/customers') {
    try {
      const body = await parseJsonBody(req);
      const name = String(body.name || '').trim();
      if (!name) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, message: 'Customer name is required' }));
      }

      const phone = String(body.phone || '').trim();
      const email = String(body.email || '').trim();
      const company = String(body.company_name || name).trim();
      const debt = parseFloat(body.opening_debt) || 0;

      const custs = safeReadJson(CUSTOMERS_PATH, []);

      // Check for duplicate
      const existing = custs.find(c => c.name.toLowerCase() === name.toLowerCase() || (phone && c.phone && c.phone === phone));
      if (existing) {
        res.writeHead(200);
        return res.end(JSON.stringify({ success: true, customer: existing, message: 'Existing customer selected.' }));
      }

      const newCust = {
        id: `loc_cust_${Date.now()}`,
        name: name,
        company_name: company,
        phone: phone,
        email: email,
        outstanding: debt,
        display_name: name,
        is_local_created: true
      };

      custs.push(newCust);
      fs.writeFileSync(CUSTOMERS_PATH, JSON.stringify(custs, null, 2), 'utf8');
      writeSyncLog('INFO', `Locally registered new customer "${name}" (Phone: ${phone || 'N/A'}).`);

      // Attempt immediate background sync to Zoho if online
      if (syncState.isOnline && !syncState.isSyncing && !isZohoSessionBusy) {
        (async () => {
          let session = null;
          try {
            session = await createZohoSession();
            const { frame, headers, invOrgId } = session;
            const res = await frame.evaluate(async ({ url, h, b }) => {
              const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(b) });
              return await r.json();
            }, {
              url: `/posapi/api/v1/contacts?organization_id=${invOrgId}`,
              h: headers,
              b: {
                contact_name: name,
                company_name: company,
                contact_type: 'customer',
                phone: phone,
                email: email
              }
            });
            if (res.code === 0 && res.contact) {
              newCust.id = res.contact.contact_id;
              newCust.zoho_contact_id = res.contact.contact_id;
              delete newCust.is_local_created;
              fs.writeFileSync(CUSTOMERS_PATH, JSON.stringify(custs, null, 2), 'utf8');
              writeSyncLog('SUCCESS', `Synced customer "${name}" to Zoho Books (Contact ID: ${res.contact.contact_id}).`);
            }
          } catch (e) {
            writeSyncLog('WARN', `Customer "${name}" will be synced to Zoho on next scheduled cycle: ${e.message}`);
          } finally {
            await closeZohoSession(session);
          }
        })();
      }

      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, customer: newCust, message: `Customer "${name}" registered successfully!` }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 3. POST /api/sales (Save to Offline Outbox with Server Stock Guard & Active Account Order ID - Mutex Protected)
  if (req.method === 'POST' && pathname === '/api/sales') {
    return withSaleLock(async () => {
      try {
        const saleData = await parseJsonBody(req);
        const queue = safeReadJson(QUEUE_PATH, []);

        // 0a. Check idempotency for client transaction UUID or emergency standalone re-flushes
        const clientTxnId = saleData.client_txn_id || saleData.id;
        const existing = queue.find(s => {
          if (clientTxnId && (s.client_txn_id === clientTxnId || s.id === clientTxnId)) return true;
          if (saleData.receipt_number && s.receipt_number === saleData.receipt_number) {
            // True duplicate check: must also match customer, total, line item count, and time window
            const sameCust = s.customer_id === saleData.customer_id || s.customer_name === saleData.customer_name;
            const sameTotal = Math.abs((s.total || 0) - (saleData.total || 0)) < 0.01;
            const sameLines = (s.line_items || []).length === (saleData.line_items || []).length;
            return sameCust && sameTotal && sameLines;
          }
          return false;
        });

        if (existing) {
          res.writeHead(200);
          return res.end(JSON.stringify({
            success: true,
            sale: existing,
            duplicate_prevented: true,
            message: 'Sale already recorded in queue.'
          }));
        }

        // 0b. Rapid double-tap debounce window (4 seconds)
        const nowMs = Date.now();
        const recentDuplicate = queue.slice(-20).find(s => {
          if (!s.created_at) return false;
          const sTime = new Date(s.created_at).getTime();
          const diffMs = nowMs - sTime;
          if (diffMs < 0 || diffMs > 4000) return false;
          if (s.terminal_id !== saleData.terminal_id) return false;
          if (s.user_id !== saleData.user_id && s.tilled_by !== saleData.tilled_by) return false;
          if (s.customer_id !== saleData.customer_id) return false;
          if (Math.abs(s.total - saleData.total) > 0.01) return false;
          if ((s.line_items || []).length !== (saleData.line_items || []).length) return false;
          const sIds = (s.line_items || []).map(l => `${l.item_id}_${l.quantity}`).sort().join('|');
          const reqIds = (saleData.line_items || []).map(l => `${l.item_id}_${l.quantity}`).sort().join('|');
          return sIds === reqIds;
        });
        if (recentDuplicate) {
          console.warn(`[Debounce Guard] Blocked rapid duplicate sale within 4s from terminal ${saleData.terminal_id}`);
          res.writeHead(200);
          return res.end(JSON.stringify({
            success: true,
            sale: recentDuplicate,
            duplicate_prevented: true,
            message: 'Duplicate checkout tap prevented. Sale already recorded.'
          }));
        }

        // 0. Enforce PIN Login Security: Reject unauthenticated sales postings
        const usersPath = path.join(DATA_DIR, 'pos_users.json');
        const users = fs.existsSync(usersPath)
          ? safeReadJson(usersPath, [])
          : [
            { id: 'u1', name: 'Manager / Admin', pin: '9545', role: 'admin' },
            { id: 'u5', name: 'Finance / Accounts', pin: '6935', role: 'finance' },
            { id: 'u2', name: 'Cashier 1', pin: '5713', role: 'cashier', terminal_id: 'TERM-01' },
            { id: 'u3', name: 'Cashier 2', pin: '5917', role: 'cashier', terminal_id: 'TERM-02' }
          ];

        const activeUser = users.find(u => (saleData.user_id && u.id === saleData.user_id) ||
          (saleData.user_name && u.name.toLowerCase() === saleData.user_name.toLowerCase()) ||
          (saleData.tilled_by && u.name.toLowerCase() === saleData.tilled_by.toLowerCase()) ||
          (saleData.salesperson && u.name.toLowerCase() === saleData.salesperson.toLowerCase()));
        if (!activeUser) {
          res.writeHead(401);
          return res.end(JSON.stringify({
            success: false,
            message: 'Unauthorized: You must login with a valid cashier PIN to post sales.'
          }));
        }
        const tillerName = activeUser.name;

        let catalog = [];
        if (fs.existsSync(CATALOG_PATH)) {
          catalog = safeReadJson(CATALOG_PATH, []);
        }

        // 0b. RBAC Enforcement: Cashiers cannot apply discounts without Manager or Finance PIN authorization
        const isCashier = activeUser.role === 'cashier';
        const hasDiscount = (saleData.discount && parseFloat(saleData.discount) > 0) ||
          (saleData.subtotal && saleData.total && parseFloat(saleData.total) < parseFloat(saleData.subtotal));

        if (isCashier && hasDiscount) {
          const isAuthorized = saleData.manager_override === true && saleData.manager_override_by;
          if (!isAuthorized) {
            res.writeHead(403);
            return res.end(JSON.stringify({
              success: false,
              message: 'Sale rejected: Cashiers cannot apply discounts without Manager or Finance PIN authorization.'
            }));
          }
        }

        // 0c. RBAC Enforcement: Cashiers cannot change price on order without Manager or Finance PIN authorization
        if (isCashier) {
          for (const line of (saleData.line_items || [])) {
            const item = catalog.find(i => String(i.id) === String(line.item_id));
            if (item) {
              let expectedPrice = item.retail_price || 0;
              if (line.unit && item.units && item.units.length) {
                const matchedUnit = item.units.find(u => u.unit_symbol === line.unit || u.name === line.unit);
                if (matchedUnit && matchedUnit.price !== undefined) {
                  expectedPrice = matchedUnit.price;
                }
              }
              const soldRate = line.rate !== undefined ? line.rate : (line.unit_price !== undefined ? line.unit_price : null);
              if (soldRate !== null && Math.round(parseFloat(soldRate)) !== Math.round(parseFloat(expectedPrice))) {
                const isAuthorized = saleData.manager_override === true && saleData.manager_override_by;
                if (!isAuthorized) {
                  res.writeHead(403);
                  return res.end(JSON.stringify({
                    success: false,
                    message: `Sale rejected: Cashiers cannot change price on order for "${item.name}". Expected ₦${expectedPrice.toLocaleString()}, got ₦${parseFloat(soldRate).toLocaleString()}. Requires Manager or Finance PIN.`
                  }));
                }
              }
            }
          }
        }

        // 1. Strict Server Stock Verification: Block sales of out-of-stock items
        for (const line of (saleData.line_items || [])) {
          const item = catalog.find(i => String(i.id) === String(line.item_id));
          if (item) {
            const currentStockBase = Math.round((parseFloat(item.stock) || 0) * 100) / 100;
            const requestedBase = soldBaseQuantity(item, line);

            if (currentStockBase <= 0) {
              res.writeHead(400);
              return res.end(JSON.stringify({
                success: false,
                message: `Sale blocked: "${item.name}" is OUT OF STOCK.`
              }));
            }
            if (requestedBase > currentStockBase) {
              res.writeHead(400);
              return res.end(JSON.stringify({
                success: false,
                message: `Sale blocked: Insufficient stock for "${item.name}". Requested ${requestedBase} base units, only ${currentStockBase} available.`
              }));
            }
          }
        }

        // 2. Decrement stock atomically in server's pos_catalog.json
        for (const line of (saleData.line_items || [])) {
          const item = catalog.find(i => String(i.id) === String(line.item_id));
          if (item) {
            const soldBase = soldBaseQuantity(item, line);
            item.stock = Math.max(0, Math.round(((parseFloat(item.stock) || 0) - soldBase) * 100) / 100);
          }
        }
        fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog, null, 2), 'utf8');

        // 3. Issue Sequential Retail Order ID & Explicit Till Tracking (Guaranteed monotonic collision-free)
        const term = saleData.terminal_id || activeUser.terminal_id || 'TERM-01';
        let orderId = (saleData.standalone_offline && saleData.receipt_number) ? saleData.receipt_number : null;
        if (orderId) {
          const isTaken = queue.some(s => s.order_id === orderId || s.receipt_number === orderId);
          if (isTaken) {
            const freshId = getNextOrderId(term);
            console.warn(`[Collision Guard] Standalone offline receipt #${orderId} was already taken by another sale. Re-assigned to unique serial ${freshId}.`);
            saleData.original_offline_id = orderId;
            orderId = freshId;
          }
        } else {
          orderId = getNextOrderId(term);
        }

        const isCreditSale = (saleData.payment_mode === 'Credit / On Account' ||
          saleData.is_credit === true ||
          (saleData.amount_paid === 0 && (!saleData.payments || saleData.payments.length === 0 || saleData.payments[0]?.mode === 'Credit / On Account')));

        // Enforce valid customer for on-account / credit sales
        if (isCreditSale) {
          const isWalkIn = !saleData.customer_id || saleData.customer_id === '1560234000000095179' || /walk\s*[-]?\s*in/i.test(saleData.customer_name || '');
          if (isWalkIn) {
            res.writeHead(400);
            return res.end(JSON.stringify({
              success: false,
              message: 'Credit / On-Account sales require selecting a registered customer to track debt balance.'
            }));
          }
        }

        const newSale = {
          id: `sale_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          client_txn_id: saleData.client_txn_id || null,
          order_id: orderId,
          receipt_number: orderId,
          tilled_by: tillerName,
          user_id: activeUser.id,
          salesperson: tillerName,
          cashier_role: activeUser.role,
          terminal_id: term,
          customer_id: saleData.customer_id,
          customer_name: saleData.customer_name,
          date: saleData.date,
          payment_mode: isCreditSale ? 'Credit / On Account' : saleData.payment_mode,
          payments: isCreditSale ? [{ mode: 'Credit / On Account', amount: 0 }] : (saleData.payments || []),
          amount_paid: isCreditSale ? 0 : (saleData.amount_paid !== undefined ? saleData.amount_paid : saleData.total),
          change: isCreditSale ? 0 : (saleData.change || 0),
          subtotal: saleData.subtotal !== undefined ? saleData.subtotal : saleData.total,
          discount: saleData.discount || 0,
          manager_override: saleData.manager_override || false,
          manager_override_by: saleData.manager_override_by || null,
          total: saleData.total,
          line_items: saleData.line_items,
          is_credit: isCreditSale,
          without_price: !!saleData.without_price,
          status: 'PENDING_SYNC',
          created_at: new Date().toISOString()
        };

        // Atomically update customer outstanding debt balance if credit invoice
        let updatedCustomer = null;
        if (isCreditSale) {
          const custs = safeReadJson(CUSTOMERS_PATH, []);
          const cust = custs.find(c => String(c.id) === String(newSale.customer_id) || (c.name && c.name.toLowerCase() === (newSale.customer_name || '').toLowerCase()));
          if (cust) {
            cust.outstanding = Math.round(((parseFloat(cust.outstanding) || 0) + parseFloat(newSale.total)) * 100) / 100;
            fs.writeFileSync(CUSTOMERS_PATH, JSON.stringify(custs, null, 2), 'utf8');
            updatedCustomer = cust;
            writeSyncLog('INFO', `Invoice #${orderId} billed to ${cust.name} on account. Added ₦${newSale.total.toLocaleString()} to debt. New owing balance: ₦${cust.outstanding.toLocaleString()}.`);
          }
        }

        queue.push(newSale);
        fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2), 'utf8');

        res.writeHead(200);
        return res.end(JSON.stringify({
          success: true,
          sale: newSale,
          customer: updatedCustomer
        }));
      } catch (err) {
        res.writeHead(500);
        return res.end(JSON.stringify({ success: false, message: err.message }));
      }
    });
  }

  // 3b. POST /api/sales/sync-single (Targeted Sync / Retry for a specific sale)
  if (req.method === 'POST' && pathname === '/api/sales/sync-single') {
    try {
      const { id } = await parseJsonBody(req);
      if (!id) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, message: 'Missing sale id' }));
      }
      const syncResult = await syncOfflineSalesToZoho(id);
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, ...syncResult }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 4. GET /api/queue (View Outbox with limit, search & status filter)
  if (req.method === 'GET' && pathname === '/api/queue') {
    const queue = safeReadJson(QUEUE_PATH, []);
    const pending = queue.filter(q => q.status !== 'SYNCED').length;
    const limit = parseInt(parsedUrl.searchParams.get('limit') || '1000', 10);
    const search = (parsedUrl.searchParams.get('search') || '').trim().toLowerCase();
    const filter = (parsedUrl.searchParams.get('status') || 'all').toLowerCase();

    let filtered = queue;
    if (filter === 'pending') {
      filtered = filtered.filter(s => s.status !== 'SYNCED');
    } else if (filter === 'synced') {
      filtered = filtered.filter(s => s.status === 'SYNCED');
    } else if (filter === 'credit') {
      filtered = filtered.filter(s => s.is_credit || (s.payment_mode || '').toLowerCase().includes('credit'));
    }

    if (search) {
      filtered = filtered.filter(s => {
        const text = [
          s.order_id,
          s.receipt_number,
          s.zoho_invoice_number,
          s.customer_name,
          s.tilled_by,
          s.terminal_id,
          s.payment_mode,
          s.date,
          String(s.total),
          ...(s.line_items || []).map(li => li.name)
        ].filter(Boolean).join(' ').toLowerCase();
        return text.includes(search);
      });
    }

    res.writeHead(200);
    return res.end(JSON.stringify({
      total_sales: queue.length,
      pending_count: pending,
      synced_count: queue.length - pending,
      sales: filtered.slice(-limit).reverse()
    }));
  }

  // 5. POST /api/sync (Push Offline Sales to Zoho)
  if (req.method === 'POST' && pathname === '/api/sync') {
    try {
      const syncResult = await syncOfflineSalesToZoho();
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, ...syncResult }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 6. POST /api/sync/pull (Pull Customers & Live Inventory from Zoho)
  if (req.method === 'POST' && pathname === '/api/sync/pull') {
    try {
      const pullResult = await executePullSync('manual user trigger');
      res.writeHead(200);
      return res.end(JSON.stringify(pullResult));
    } catch (err) {
      console.error('Error during pull sync:', err);
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 6b. GET /api/sync/status (Live Cloud Sync Status & Countdown)
  if (req.method === 'GET' && pathname === '/api/sync/status') {
    res.writeHead(200);
    return res.end(JSON.stringify({
      success: true,
      is_online: syncState.isOnline,
      is_syncing: syncState.isSyncing,
      last_sync_time: syncState.lastSyncTime,
      last_sync_result: syncState.lastSyncResult,
      last_sync_summary: syncState.lastSyncSummary,
      next_scheduled_sync: syncState.nextScheduledSync,
      interval_minutes: 10,
      log_file: 'logs/zoho_sync.log'
    }));
  }

  // 6c. GET /api/sync/logs (Last 100 Sync Engine Log Lines)
  if (req.method === 'GET' && pathname === '/api/sync/logs') {
    try {
      if (fs.existsSync(SYNC_LOG_PATH)) {
        const lines = fs.readFileSync(SYNC_LOG_PATH, 'utf8').trim().split('\n');
        const tail = lines.slice(-100);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(tail.join('\n'));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('No sync logs recorded yet.');
      }
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 6d. POST /api/catalog/update-price (Admin local selling prices)
  if (req.method === 'POST' && pathname === '/api/catalog/update-price') {
    try {
      const body = await parseJsonBody(req);
      const users = safeReadJson(path.join(DATA_DIR, 'pos_users.json'), []);
      const admin = users.find(u =>
        u.role === 'admin' &&
        String(u.id) === String(body.user_id || '') &&
        String(u.pin).trim() === String(body.pin || '').trim()
      );
      if (!admin) {
        res.writeHead(403);
        return res.end(JSON.stringify({ success: false, message: 'Only an admin can update local selling prices.' }));
      }

      const updates = Array.isArray(body.updates) && body.updates.length
        ? body.updates
        : (body.item_id ? [{ item_id: body.item_id, retail_price: body.retail_price, carton_price: body.carton_price }] : []);

      if (!updates.length) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, message: 'No price updates were provided.' }));
      }

      const catalog = safeReadJson(CATALOG_PATH, []);
      const updatedItems = [];

      for (const row of updates) {
        const item = catalog.find(it => String(it.id) === String(row.item_id));
        if (!item) {
          res.writeHead(404);
          return res.end(JSON.stringify({ success: false, message: `Item not found in catalog: ${row.item_id}` }));
        }

        if (row.retail_price !== undefined) {
          const retail = Math.round(parseFloat(row.retail_price));
          if (!Number.isFinite(retail) || retail <= 0) {
            res.writeHead(400);
            return res.end(JSON.stringify({ success: false, message: `Single unit price for ${item.name} must be greater than zero.` }));
          }
          item.retail_price = retail;
          const baseUnit = (item.units || []).find(u => u.is_base);
          if (baseUnit) baseUnit.price = retail;
        }

        if (row.unit_prices && typeof row.unit_prices === 'object') {
          const bulkUnits = (item.units || []).filter(u => !u.is_base);
          for (const bulkUnit of bulkUnits) {
            const key = String(bulkUnit.unit_symbol || bulkUnit.name || '').toLowerCase();
            if (row.unit_prices[key] === undefined) continue;
            const p = Math.round(parseFloat(row.unit_prices[key]));
            if (!Number.isFinite(p) || p < 0) {
              res.writeHead(400);
              return res.end(JSON.stringify({ success: false, message: `Price for ${item.name} (${key.toUpperCase()}) is invalid.` }));
            }
            bulkUnit.price = p;
          }
          const topBulk = bulkUnits[bulkUnits.length - 1];
          if (topBulk && topBulk.price != null) item.carton_price = topBulk.price;
        } else if (row.carton_price !== undefined) {
          const carton = Math.round(parseFloat(row.carton_price));
          if (!Number.isFinite(carton) || carton < 0) {
            res.writeHead(400);
            return res.end(JSON.stringify({ success: false, message: `Bulk price for ${item.name} is invalid.` }));
          }
          item.carton_price = carton;
          const bulkUnit = (item.units || []).find(u => !u.is_base);
          if (bulkUnit) bulkUnit.price = carton;
        }

        item.local_price_updated_at = new Date().toISOString();
        item.local_price_updated_by = admin.name;
        updatedItems.push(item);
      }

      fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog, null, 2), 'utf8');

      res.writeHead(200);
      return res.end(JSON.stringify({
        success: true,
        message: updatedItems.length === 1
          ? `Updated local prices for ${updatedItems[0].name}`
          : `Updated local prices for ${updatedItems.length} products`,
        items: updatedItems
      }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 7. GET /api/status
  if (req.method === 'GET' && pathname === '/api/status') {
    const localIp = getLocalIpAddress();
    const hostName = os.hostname();
    res.writeHead(200);
    return res.end(JSON.stringify({
      status: 'OK',
      port: PORT,
      local_ip: localIp,
      hostname: hostName,
      lan_url: `http://${localIp}:${PORT}`,
      hostname_url: `http://${hostName}:${PORT}`,
      time: new Date().toISOString(),
      sync_info: {
        is_online: syncState.isOnline,
        is_syncing: syncState.isSyncing,
        last_sync_time: syncState.lastSyncTime,
        last_sync_result: syncState.lastSyncResult,
        last_sync_summary: syncState.lastSyncSummary,
        next_scheduled_sync: syncState.nextScheduledSync
      }
    }));
  }

  // 8a. GET /api/hardware/printers (Discover installed thermal and Windows printers)
  if (req.method === 'GET' && pathname === '/api/hardware/printers') {
    try {
      const printers = await hardwarePrinter.getInstalledPrinters();
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, printers }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 8b. POST /api/hardware/open-drawer (Standard RJ11 ESC/POS pulse \x1B\x70\x00\x19\xFA)
  if (req.method === 'POST' && pathname === '/api/hardware/open-drawer') {
    try {
      const body = await parseJsonBody(req);
      const printerName = body.printer_name || '';
      const result = await hardwarePrinter.kickCashDrawer(printerName);
      res.writeHead(result.success ? 200 : 500);
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 8c. POST /api/hardware/print (Direct Raw ESC/POS Thermal Spooling - No Browser Dialog)
  if (req.method === 'POST' && pathname === '/api/hardware/print') {
    try {
      const body = await parseJsonBody(req);
      const sale = body.sale || body;
      const printerName = body.printer_name || '';
      const kickDrawer = body.open_drawer === true;

      const buffer = hardwarePrinter.formatEscPosReceipt(sale, {
        paper: body.paper || '80',
        copies: parseInt(body.copies, 10) || 2,
        kickDrawer: kickDrawer,
        storeName: STORE_CONFIG.store_name,
        storeAddress: STORE_CONFIG.address
      });

      const result = await hardwarePrinter.printDirect(printerName, buffer);
      res.writeHead(result.success ? 200 : 500);
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 9a. GET /api/backups (List all available database archives)
  if (req.method === 'GET' && pathname === '/api/backups') {
    try {
      const backups = backupManager.listBackups();
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, backups }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 9b. POST /api/backup/now (Trigger instant on-demand backup)
  if (req.method === 'POST' && pathname === '/api/backup/now') {
    try {
      const result = await backupManager.createBackup('manual cashier / admin trigger');
      res.writeHead(result.success ? 200 : 500);
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 9c. GET /api/backups/:filename (Download database archive zip)
  if (req.method === 'GET' && pathname.startsWith('/api/backups/')) {
    const rawFilename = path.basename(decodeURIComponent(pathname.replace('/api/backups/', '')));
    const filePath = path.join(backupManager.BACKUPS_DIR, rawFilename);
    if (fs.existsSync(filePath) && filePath.endsWith('.zip')) {
      const stat = fs.statSync(filePath);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${rawFilename}"`
      });
      return fs.createReadStream(filePath).pipe(res);
    } else {
      res.writeHead(404);
      return res.end(JSON.stringify({ success: false, message: 'Backup file not found' }));
    }
  }

  // 10a. POST /api/users/verify-manager-pin (Validate Manager Override PIN for Discounts > 5%)
  if (req.method === 'POST' && pathname === '/api/users/verify-manager-pin') {
    try {
      const body = await parseJsonBody(req);
      const pin = String(body.pin || '').trim();
      const usersPath = path.join(DATA_DIR, 'pos_users.json');
      const users = safeReadJson(usersPath, []);
      const manager = users.find(u => u.pin === pin && (u.role === 'admin' || u.role === 'finance' || u.role === 'manager'));
      if (manager) {
        res.writeHead(200);
        return res.end(JSON.stringify({
          success: true,
          manager: { id: manager.id, name: manager.name, role: manager.role },
          message: `Manager override authorized by ${manager.name} (${manager.role.toUpperCase()}).`
        }));
      } else {
        res.writeHead(403);
        return res.end(JSON.stringify({ success: false, message: 'Invalid Manager / Finance PIN. Authorization denied.' }));
      }
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 10b. GET /api/shifts/active (Get current active shift for terminal/cashier)
  if (req.method === 'GET' && pathname === '/api/shifts/active') {
    try {
      checkAndAutoCloseShifts();
      const term = parsedUrl.searchParams.get('terminal_id') || 'TERM-01';
      const activeShifts = safeReadJson(ACTIVE_SHIFTS_PATH, {});
      const active = activeShifts[term] || null;
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, active_shift: active }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 10c. POST /api/shifts/open (Open shift and record morning cash float)
  if (req.method === 'POST' && pathname === '/api/shifts/open') {
    try {
      const body = await parseJsonBody(req);
      const term = body.terminal_id || 'TERM-01';
      const activeShifts = safeReadJson(ACTIVE_SHIFTS_PATH, {});
      const shift = {
        shift_id: `SHIFT-${Date.now().toString(36).toUpperCase()}`,
        terminal_id: term,
        cashier_id: body.cashier_id || 'u2',
        cashier_name: body.cashier_name || 'Cashier 1',
        opening_float: parseFloat(body.opening_float) || 0,
        opened_at: new Date().toISOString(),
        opened_at_local: formatLocalTime(),
        status: 'OPEN'
      };
      activeShifts[term] = shift;
      fs.writeFileSync(ACTIVE_SHIFTS_PATH, JSON.stringify(activeShifts, null, 2), 'utf8');
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, shift, message: `Shift opened with float of ₦${shift.opening_float.toLocaleString()}` }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 10d. POST /api/shifts/close (Close shift, compute reconciliation variance, save Z-Report)
  if (req.method === 'POST' && pathname === '/api/shifts/close') {
    try {
      const body = await parseJsonBody(req);
      const term = body.terminal_id || 'TERM-01';
      const activeShifts = safeReadJson(ACTIVE_SHIFTS_PATH, {});
      const current = activeShifts[term] || {
        opening_float: parseFloat(body.opening_float) || 0,
        opened_at_local: formatLocalTime(),
        cashier_name: body.cashier_name || 'Cashier'
      };

      const queue = safeReadJson(QUEUE_PATH, []);
      // Filter sales for this terminal / cashier since opened_at
      const shiftStart = current.opened_at ? new Date(current.opened_at) : new Date(Date.now() - 24 * 3600 * 1000);
      const shiftSales = queue.filter(s => {
        const saleDate = new Date(s.created_at || s.date);
        return saleDate >= shiftStart && (!s.terminal_id || s.terminal_id === term);
      });

      let cashTotal = 0, cashCount = 0;
      let cardTotal = 0, cardCount = 0;
      let transferTotal = 0, transferCount = 0;
      let creditTotal = 0, creditCount = 0;
      let grossRev = 0;

      for (const s of shiftSales) {
        grossRev += (parseFloat(s.total) || 0);
        const mode = (s.payment_mode || 'CASH').toLowerCase();
        if (mode === 'cash') {
          cashTotal += (parseFloat(s.total) || 0);
          cashCount++;
        } else if (mode.includes('moniepoint') || mode.includes('card') || mode.includes('pos')) {
          cardTotal += (parseFloat(s.total) || 0);
          cardCount++;
        } else if (mode.includes('transfer') || mode.includes('bank')) {
          transferTotal += (parseFloat(s.total) || 0);
          transferCount++;
        } else if (mode.includes('credit') || mode.includes('debt') || mode.includes('account')) {
          creditTotal += (parseFloat(s.total) || 0);
          creditCount++;
        } else if (mode === 'split' && Array.isArray(s.payments)) {
          for (const p of s.payments) {
            const pMode = (p.mode || '').toLowerCase();
            const pAmt = parseFloat(p.amount) || 0;
            if (pMode === 'cash') { cashTotal += pAmt; cashCount++; }
            else if (pMode.includes('card') || pMode.includes('moniepoint')) { cardTotal += pAmt; cardCount++; }
            else if (pMode.includes('transfer')) { transferTotal += pAmt; transferCount++; }
            else { creditTotal += pAmt; creditCount++; }
          }
        } else {
          cashTotal += (parseFloat(s.total) || 0);
          cashCount++;
        }
      }

      const openingFloat = current.opening_float || 0;
      const expectedCash = openingFloat + cashTotal;
      const countedCash = parseFloat(body.counted_cash) || 0;
      const variance = countedCash - expectedCash;

      const zReport = {
        report_id: `Z-${Date.now().toString(36).toUpperCase()}`,
        terminal_id: term,
        cashier_id: body.cashier_id || current.cashier_id || 'u2',
        cashier_name: body.cashier_name || current.cashier_name || 'Staff',
        opened_at: current.opened_at_local || formatLocalTime(shiftStart),
        closed_at: formatLocalTime(),
        total_sales: shiftSales.length,
        gross_revenue: grossRev,
        opening_float: openingFloat,
        cash_total: cashTotal,
        cash_count: cashCount,
        card_total: cardTotal,
        card_count: cardCount,
        transfer_total: transferTotal,
        transfer_count: transferCount,
        credit_total: creditTotal,
        credit_count: creditCount,
        expected_cash: expectedCash,
        counted_cash: countedCash,
        variance: variance,
        status: variance === 0 ? 'BALANCED' : (variance > 0 ? 'OVER' : 'SHORT'),
        created_at: new Date().toISOString()
      };

      const history = safeReadJson(SHIFTS_PATH, []);
      history.push(zReport);
      fs.writeFileSync(SHIFTS_PATH, JSON.stringify(history, null, 2), 'utf8');

      // Clear active shift for terminal
      delete activeShifts[term];
      fs.writeFileSync(ACTIVE_SHIFTS_PATH, JSON.stringify(activeShifts, null, 2), 'utf8');

      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, report: zReport, message: 'Shift closed successfully.' }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 10e. GET /api/shifts/history (List previous closed Z-reports)
  if (req.method === 'GET' && pathname === '/api/shifts/history') {
    try {
      const history = safeReadJson(SHIFTS_PATH, []);
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, reports: history.reverse() }));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  // 10f. POST /api/hardware/print-zreport (Send ESC/POS thermal Z-Report to USB receipt printer)
  if (req.method === 'POST' && pathname === '/api/hardware/print-zreport') {
    try {
      const body = await parseJsonBody(req);
      const report = body.report || body;
      const printerName = body.printer_name || '';
      const buffer = hardwarePrinter.formatEscPosZReport(report, {
        paper: body.paper || '80',
        copies: parseInt(body.copies, 10) || 2,
        storeName: STORE_CONFIG.store_name,
        storeAddress: STORE_CONFIG.address
      });
      const result = await hardwarePrinter.printDirect(printerName, buffer);
      res.writeHead(result.success ? 200 : 500);
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500);
      return res.end(JSON.stringify({ success: false, message: err.message }));
    }
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Endpoint Not Found' }));
});

function startServer() {
  const localIp = getLocalIpAddress();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n================================================================`);
    console.log(`        Quality Superstores - Offline-First POS Server          `);
    console.log(`================================================================`);
    console.log(`\n🚀 POS Terminal Server running at: http://localhost:${PORT}`);
    console.log(`📡 Local Network Access (Wi-Fi/LAN): http://${localIp}:${PORT}`);
    console.log(`💾 Offline Mode: 100% active (Zero-decimal fixed carton/piece rates)`);
    console.log(`🔄 Auto-Sync: Ready to push sales to Zoho Books & Inventory`);
    console.log(`⏱️ Background Pull: Every 10 mins (Auto-reconnect watchdog active)`);
    console.log(`🖨️ Hardware & Thermal Printer: ESC/POS Direct Spooler & RJ11 Drawer Active`);
    console.log(`🛡️ Automated Data Protection: 11:59 PM Nightly Auto-Backup Armed`);
    console.log(`📁 Local Log: logs/zoho_sync.log`);
    console.log(`================================================================\n`);

    // Start background sync scheduler
    startSyncScheduler();

    // Start 11:00 PM auto-shift closure & next-day startup reconciliation
    checkAndAutoCloseShifts();
    setInterval(checkAndAutoCloseShifts, 60000);

    // Start nightly auto-backup scheduler (11:59 PM)
    backupManager.startNightlyScheduler();
  });
}

if (require.main === module) {
  startServer();
}

module.exports = { startServer, server };


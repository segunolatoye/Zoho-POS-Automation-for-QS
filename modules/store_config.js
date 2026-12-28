const fs = require('fs');
const path = require('path');

const DEFAULT_STORE_CONFIG = {
  store_code: 'KETERE',
  store_name: 'Quality Superstores Limited',
  branch_label: 'Ketere',
  address: '16, Ogo Oluwa St, Ketere Market, Ogun',
  phones: '09050608146, +2348037649971',
  receipt_prefix: 'QS',
  zoho_org_id: '943392252',
  zoho_location_id: '1560234000000095116',
  zoho_location_name: 'KETERE',
  payment_accounts: {
    Cash: '1560234000000000358',
    'Moniepoint POS': '1560234000000114266',
    'First Bank Transfer': '1560234000000192002'
  }
};

function normalizePrefix(raw) {
  const cleaned = String(raw || '').trim().replace(/-+$/, '').toUpperCase();
  return /^[A-Z0-9]+$/.test(cleaned) ? cleaned : DEFAULT_STORE_CONFIG.receipt_prefix;
}

function normalizeStoreConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const accSrc = src.payment_accounts && typeof src.payment_accounts === 'object' ? src.payment_accounts : {};
  const payment_accounts = {
    Cash: String(accSrc.Cash || accSrc.cash || DEFAULT_STORE_CONFIG.payment_accounts.Cash).trim(),
    'Moniepoint POS': String(accSrc['Moniepoint POS'] || accSrc.moniepoint || accSrc.pos || DEFAULT_STORE_CONFIG.payment_accounts['Moniepoint POS']).trim(),
    'First Bank Transfer': String(accSrc['First Bank Transfer'] || accSrc.transfer || accSrc.bank_transfer || DEFAULT_STORE_CONFIG.payment_accounts['First Bank Transfer']).trim()
  };

  // Another branch with a detail missing prints nothing for it, never Ketere's address.
  const isOtherBranch = ['store_code', 'zoho_location_id'].some(k =>
    src[k] && String(src[k]).trim().toUpperCase() !== DEFAULT_STORE_CONFIG[k]);
  const branchFallback = isOtherBranch ? String(src.zoho_location_name || src.store_code || '') : DEFAULT_STORE_CONFIG.branch_label;
  const addressFallback = isOtherBranch ? '' : DEFAULT_STORE_CONFIG.address;

  return {
    store_code: String(src.store_code || DEFAULT_STORE_CONFIG.store_code).trim().toUpperCase(),
    store_name: String(src.store_name || DEFAULT_STORE_CONFIG.store_name).trim(),
    branch_label: String(src.branch_label || branchFallback).trim(),
    address: String(src.address || addressFallback).trim(),
    phones: String(src.phones || (isOtherBranch ? '' : DEFAULT_STORE_CONFIG.phones)).trim(),
    receipt_prefix: normalizePrefix(src.receipt_prefix || DEFAULT_STORE_CONFIG.receipt_prefix),
    zoho_org_id: String(src.zoho_org_id || DEFAULT_STORE_CONFIG.zoho_org_id).trim(),
    zoho_location_id: String(src.zoho_location_id || DEFAULT_STORE_CONFIG.zoho_location_id).trim(),
    zoho_location_name: String(src.zoho_location_name || DEFAULT_STORE_CONFIG.zoho_location_name).trim(),
    payment_accounts
  };
}

function loadStoreConfig(dataDir) {
  const cfgPath = path.join(dataDir, 'store_config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      return normalizeStoreConfig(parsed);
    }
  } catch (e) {
    console.warn(`[StoreConfig] Failed reading ${cfgPath}, falling back to default KETERE config:`, e.message);
  }
  return normalizeStoreConfig(DEFAULT_STORE_CONFIG);
}

function formatOrderNumber(prefix, num) {
  const cleanPrefix = normalizePrefix(prefix);
  const n = Math.max(1, parseInt(num, 10) || 1);
  return `${cleanPrefix}-${String(n).padStart(5, '0')}`;
}

function parseOrderNumber(prefix, orderId) {
  const cleanPrefix = normalizePrefix(prefix);
  const re = new RegExp(`^${cleanPrefix}-(\\d+)$`, 'i');
  const m = String(orderId || '').trim().match(re);
  return m ? parseInt(m[1], 10) : null;
}

function buildPaymentModeMap(config) {
  const cfg = normalizeStoreConfig(config);
  const cashId = cfg.payment_accounts.Cash;
  const posId = cfg.payment_accounts['Moniepoint POS'];
  const transferId = cfg.payment_accounts['First Bank Transfer'];
  return {
    'Cash': { mode: 'Cash', accountId: cashId },
    'Moniepoint POS': { mode: 'POS', accountId: posId },
    'Moniepoint': { mode: 'POS', accountId: posId },
    'Card': { mode: 'Card', accountId: posId },
    'POS': { mode: 'POS', accountId: posId },
    'First Bank Transfer': { mode: 'Bank Transfer', accountId: transferId },
    'First Bank': { mode: 'Bank Transfer', accountId: transferId },
    'Bank Transfer': { mode: 'Bank Transfer', accountId: transferId },
    'Transfer': { mode: 'Bank Transfer', accountId: transferId }
  };
}

function publicStoreConfig(config) {
  const cfg = normalizeStoreConfig(config);
  return {
    store_code: cfg.store_code,
    store_name: cfg.store_name,
    branch_label: cfg.branch_label,
    address: cfg.address,
    phones: cfg.phones,
    receipt_prefix: cfg.receipt_prefix,
    zoho_location_id: cfg.zoho_location_id,
    zoho_location_name: cfg.zoho_location_name
  };
}

module.exports = {
  DEFAULT_STORE_CONFIG,
  normalizePrefix,
  normalizeStoreConfig,
  loadStoreConfig,
  formatOrderNumber,
  parseOrderNumber,
  buildPaymentModeMap,
  publicStoreConfig
};

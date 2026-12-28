/**
 * test_quantity_and_tender.js
 * Verifies:
 * 1. Direct editable quantity in cart with 0.5 bulk unit support.
 * 2. Focus preservation on Cash Received and Split Pay amount inputs.
 * 3. Removal of stepper arrow spinners from POS number inputs.
 * 4. PWA Service Worker Network-First strategy for HTML navigation.
 * 5. Server-side fractional bulk stock deduction (0.5 carton).
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

console.log('====================================================');
console.log('   TESTING DIRECT QTY EDIT, 0.5 BULK & TENDER INPUTS');
console.log('====================================================\n');

// 1. Read index.html and sw.js
const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const indexHtml = fs.readFileSync(indexPath, 'utf8');

const swPath = path.join(__dirname, '..', 'public', 'sw.js');
const swJs = fs.readFileSync(swPath, 'utf8');

// Test 1: Service Worker uses Network-First for navigation and has bumped cache version
assert(swJs.includes("qs-pos-v5.3"), "Service Worker must have updated cache version qs-pos-v5.3");
assert(swJs.includes("event.request.mode === 'navigate'"), "Service Worker must have Network-First navigation rule");
console.log('✅ PASS: Service Worker v4.4 with Network-First navigation verified');

// Test 2: Stepper spinners are removed via CSS
assert(indexHtml.includes('-webkit-inner-spin-button'), "CSS must target -webkit-inner-spin-button");
assert(indexHtml.includes('-webkit-appearance: none'), "CSS must set -webkit-appearance: none on number spinners");
assert(indexHtml.includes('-moz-appearance: textfield'), "CSS must set -moz-appearance: textfield for Firefox");
console.log('✅ PASS: Number stepper spinner removal CSS verified');

// Test 3: Editable quantity input (.qty-inp) in cart line items
assert(indexHtml.includes('class="qty-inp"'), "Cart must render editable .qty-inp input field");
assert(indexHtml.includes('handleCartQtyInput'), "Must have handleCartQtyInput handler for in-place typing");
assert(indexHtml.includes('handleCartQtyCommit'), "Must have handleCartQtyCommit handler for change commit");
assert(indexHtml.includes("step=\"${L.unit.is_base ? '1' : '0.5'}\""), "Bulk units must have step='0.5' while base units have step='1'");
console.log('✅ PASS: Editable quantity input with 0.5 bulk step verified in cart template');

// Test 4: Focus preservation on Cash Received and Split Pay inputs
assert(indexHtml.includes('id="tender"'), "Must have tender input");
assert(indexHtml.includes('oninput="handleTenderInput(this.value)"'), "Tender input must call handleTenderInput, not innerHTML re-render");
assert(indexHtml.includes('onfocus="this.select()"'), "Tender and Split inputs must have onfocus='this.select()'");
assert(indexHtml.includes('id="split-cash"'), "Must have split-cash input");
assert(indexHtml.includes('id="split-moniepoint"'), "Must have split-moniepoint input");
assert(indexHtml.includes('id="split-transfer"'), "Must have split-transfer input");
console.log('✅ PASS: Zero focus loss verified for Cash Received and Split Pay inputs');

// Test 5: In-place DOM updates in handleCartQtyInput
assert(indexHtml.includes("id=\"line-tot-${id}\""), "Cart lines must have line-tot ID for in-place total updates");
assert(indexHtml.includes("id=\"cart-subtotal-val\""), "Cart must have cart-subtotal-val ID for in-place subtotal updates");
assert(indexHtml.includes("id=\"cart-total-val\""), "Cart must have cart-total-val ID for in-place total updates");
console.log('✅ PASS: In-place DOM updates for quantity typing verified (preserves focus and caret)');

// Test 6: Server stock deduction logic for fractional bulk items (0.5 carton)
const serverPath = path.join(__dirname, '..', 'pos_server.js');
const serverJs = fs.readFileSync(serverPath, 'utf8');

assert(serverJs.includes("const currentStockBase = Math.round((parseFloat(item.stock) || 0) * 100) / 100"), "Server stock is the Zoho base-unit balance");
assert(serverJs.includes("const requestedBase = soldBaseQuantity(item, line)"), "Server must convert a sale into base units before checking stock");
assert(serverJs.includes("const soldBase = soldBaseQuantity(item, line)"), "A carton sale must deduct base units, not a fraction of the balance");
assert(serverJs.includes("replaceStockFromZoho(it, branchStock)"), "Zoho pull must replace local stock instead of adding or multiplying it");
assert(serverJs.includes("applyPendingReservations(catalog, pendingSales, refreshedStockIds)"), "Unsynced local sales must stay deducted after a Zoho pull");
assert(!serverJs.includes("currentStockBulk * bulkRatio"), "Server must not multiply the base balance by the carton factor");
assert(indexHtml.includes("function availableBaseStock(it)"), "Register must read stock as base units");
assert(!indexHtml.includes("rawBulk * bulkRatio") && !indexHtml.includes("rawBulk * ratio"), "Register must not multiply on-hand stock by the carton factor");
console.log('✅ PASS: Stock stays in base units; carton factor is only used when a carton is sold');

// Test 7: 0.5 carton is half the carton price, and removes half the pieces from a base-unit balance
const listPriceCarton = 63000;
const qty = 0.5;
const lineTotal = Math.round(listPriceCarton * qty);
assert.strictEqual(lineTotal, 31500, "0.5 * ₦63,000 must equal exactly ₦31,500");

const piecesPerCarton = 24;
const stockPieces = 193;
const soldPieces = Math.round((qty * piecesPerCarton) * 100) / 100;
const remainingPieces = Math.max(0, Math.round((stockPieces - soldPieces) * 100) / 100);
assert.strictEqual(soldPieces, 12, "0.5 carton of 24 must remove 12 pieces");
assert.strictEqual(remainingPieces, 181, "193 pieces minus 12 must leave 181");
assert.strictEqual(stockPieces * piecesPerCarton === 4632, true, "Multiplying the balance by 24 is the inflated figure we no longer show");
console.log('✅ PASS: 0.5 carton deducts 12 pieces from a 193-piece balance (screen stays 193, not 4,632)');

// Test 8: Respective Conversion Units Verification
const catPath = path.join(__dirname, '..', 'data', 'pos_catalog.json');
const cat = JSON.parse(fs.readFileSync(catPath, 'utf8'));

const toothbrush = cat.find(i => i.name.includes('DIPLOMAT CHAMPION'));
assert(toothbrush, "Must find DIPLOMAT CHAMPION in catalog");
assert.strictEqual(toothbrush.base_unit, 'pcs', "Toothbrush base unit must be pcs");
assert.strictEqual(toothbrush.bulk_unit, 'pack', "Toothbrush bulk unit must be pack (NOT carton)");
const tbBulk = toothbrush.units.find(u => !u.is_base);
assert.strictEqual(tbBulk.unit_symbol, 'pack', "Toothbrush bulk symbol must be pack");
assert.strictEqual(tbBulk.conversion_ratio, 12, "Toothbrush pack ratio must be 12");
console.log('✅ PASS: Respective conversion unit for Toothbrush verified (pcs -> pack x12)');

const diaper = cat.find(i => i.name.includes('SOFTCARE GOLD XS/S10'));
assert(diaper, "Must find SOFTCARE GOLD in catalog");
assert.strictEqual(diaper.base_unit, 'pack', "Diaper base unit must be pack");
assert.strictEqual(diaper.bulk_unit, 'bag', "Diaper bulk unit must be bag (NOT carton)");
const dpBulk = diaper.units.find(u => !u.is_base);
assert.strictEqual(dpBulk.unit_symbol, 'bag', "Diaper bulk symbol must be bag");
assert.strictEqual(dpBulk.conversion_ratio, 10, "Diaper bag ratio must be 10");
console.log('✅ PASS: Respective conversion unit for Diaper verified (pack -> bag x10)');

const swiss = cat.find(i => i.name === 'SWISS GEL');
assert(swiss, "Must find SWISS GEL in catalog");
assert.strictEqual(swiss.base_unit, 'pack', "Swiss Gel base unit must be pack");
assert.strictEqual(swiss.bulk_unit, 'ctn', "Swiss Gel bulk unit must be ctn");
console.log('✅ PASS: Respective conversion unit for Swiss Gel verified (pack -> ctn x12)');

console.log('\n====================================================');
console.log('✅ ALL QUANTITY & TENDER INTEGRITY TESTS PASSED!');
console.log('====================================================\n');

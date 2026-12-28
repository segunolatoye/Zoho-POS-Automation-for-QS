/**
 * Check this till's synced sales against Zoho for drafts and missing payments.
 *   node scripts/repair_synced_sales.js            preview only, changes nothing
 *   node scripts/repair_synced_sales.js --apply    finish the sales listed in the preview
 *   node scripts/repair_synced_sales.js --file x.json   preview a sales file copied from another till
 * Stop the POS server first: both use the same signed-in browser profile.
 */
const fs = require('fs');
const { repairSalesInZoho } = require('../pos_server');

(async () => {
  const port = process.env.PORT || 3001;
  if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) throw new Error('The POS server is running. Stop it first.');
  const apply = process.argv.includes('--apply');
  const at = process.argv.indexOf('--file');
  let sales = null;
  if (at > -1) {
    if (apply) throw new Error('--file is preview only. Run --apply on the till that made the sales.');
    sales = JSON.parse(fs.readFileSync(process.argv[at + 1], 'utf8').replace(/^\uFEFF/, ''));
    if (!Array.isArray(sales)) throw new Error('That file is not a sales list.');
    const waiting = sales.filter(s => s.status !== 'SYNCED').length;
    console.log(`Preview of ${process.argv[at + 1]}: ${sales.length} sale(s), ${waiting} not synced yet`);
  }
  const r = await repairSalesInZoho({ dryRun: !apply, sales });
  console.log(`\nChecked ${r.checked} synced sale(s). Unpaid credit sales left alone: ${r.credit_unpaid}`);
  console.log(`\n${apply ? 'Repaired' : 'Would repair'}: ${r.repaired.length}`);
  r.repaired.forEach(e => console.log(`  ${e.receipt} | ${e.invoice} | was ${e.was} | owing ₦${e.owing.toLocaleString()}`));
  console.log(`\nNeeds a person to check: ${r.review.length}`);
  r.review.forEach(e => console.log(`  ${e.receipt} | ${e.invoice} | ${e.reason}`));
  process.exit(0);
})().catch(e => { console.error('Stopped:', e.message); process.exit(1); });

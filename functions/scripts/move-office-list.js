// Run by hand, once. Copies the office checklist out of the old app code (at a fixed past version)
// into the private database, where only the office roles can read it. Prints counts only (public logs).
const vm = require('vm'), admin = require('firebase-admin');
const OLD = 'https://raw.githubusercontent.com/TDX-Systems-and-Consulting/KYTHROS/8451252/daymetrix/public/app.js';
function build(src) {
  const a = src.indexOf('const DAILY = ['), b = src.indexOf('const ymd ='); if (a < 0 || b < a) throw new Error('not found');
  const L = vm.runInNewContext(`(() => { ${src.slice(a, b)}; return { DAILY, WEEKLY, SALES_DAILY, SALES_WEEKLY, monthlyItems, salesMonthly }; })()`, { Set });
  const daily = (l) => l.map(([id, text]) => ({ id, text })), weekly = (l) => l.map(([day, id, text]) => ({ day, id, text }));
  const monthly = (f) => { const m = new Map(); for (let d = 1; d <= 31; d++) for (const [id, text] of f({ getDate: () => d })) { const x = m.get(id); if (x) x.to = d; else m.set(id, { from: d, to: d, id, text }); } return [...m.values()]; };
  return { office: { daily: daily(L.DAILY), weekly: weekly(L.WEEKLY), monthly: monthly(L.monthlyItems) }, sales: { daily: daily(L.SALES_DAILY), weekly: weekly(L.SALES_WEEKLY), monthly: monthly(L.salesMonthly) } };
}
module.exports = { build };
if (require.main === module) (async () => {
  admin.initializeApp({ projectId: 'kytrac-72d91' });
  const r = await fetch(OLD); if (!r.ok) throw new Error('source');
  const lists = build(await r.text()), ref = admin.firestore().doc('companies/mtOiSAzppjVbxKdHRJBH/officeLists/checklist');
  if ((await ref.get()).exists) { console.log('STOPPED: a list is already there, changed nothing'); return; }
  await ref.set({ ...lists, movedAt: admin.firestore.FieldValue.serverTimestamp() });
  const s = (await ref.get()).data(); for (const k of ['office', 'sales']) console.log(`COUNT ${k}: daily ${s[k].daily.length}, weekly ${s[k].weekly.length}, monthly ${s[k].monthly.length}`);
})().catch(() => { console.log('FAILED'); process.exit(1); });

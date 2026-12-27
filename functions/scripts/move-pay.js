// Run by hand, once. Copies pay and overhead out of the old app code (at a fixed past version) into private data:
//   officeLists/pricing (office roles only) and settings/pricingRates (two per-crew-day totals, team only).
// Prints counts only (public logs).
const vm = require('vm'), admin = require('firebase-admin');
const OLD = 'https://raw.githubusercontent.com/TDX-Systems-and-Consulting/JobsMetrix/eac65d4/kytrac-app.js';
const cut = (s, a, b) => { const i = s.indexOf(a), j = s.indexOf(b, i); if (i < 0 || j < 0) throw new Error('not found'); return s.slice(i, j); };
function build(src) {
  const x = vm.runInNewContext(`(() => { ${cut(src, 'const JTXD_BUDGET_V2 = {', 'const GO_NO_GO_FLOOR')}; ${cut(src, 'const SHANE_TEAM_SHARE', 'function shaneShareForJob')}; ${cut(src, 'let LABOR_RATES = {', 'function laborRateFor')}; ${cut(src, 'function jtxdBudgetPerCrewDay() {', 'window.jtxdBudgetPerCrewDay')}; return { B: JTXD_BUDGET_V2, T: SHANE_TEAM_SHARE, L: LABOR_RATES, D: jtxdBudgetPerCrewDay() }; })()`, {});
  const label = vm.runInNewContext('(' + src.match(/\(tm\.shaneTeam \? 'Team ' \+ \((\{kyle:[^}]*\})\)/)[1] + ')', {});
  const rows = (l) => l.map(([label, amount]) => ({ label, amount }));
  return { pricing: { overheadMonthly: rows(x.B.overheadMonthly), marketingMonthly: rows(x.B.marketingMonthly), crews: x.B.crews, workdaysPerMonth: x.B.workdaysPerMonth,
    teamShare: Object.fromEntries(Object.keys(x.T).map((k) => [k, { pct: x.T[k], label: 'Team ' + label[k] }])), teamShareAverage: (x.T.kyle + x.T.troy + x.T.gonzalo) / 3, laborRates: JSON.parse(JSON.stringify(x.L)) },
  rates: { overhead: x.D.overhead, marketing: x.D.marketing, overheadMonthly: x.D.overheadMonthly, marketingMonthly: x.D.marketingMonthly, crewDays: x.D.crewDays } };
}
module.exports = { build, cut };
if (require.main === module) (async () => {
  admin.initializeApp({ projectId: 'kytrac-72d91' });
  const r = await fetch(OLD); if (!r.ok) throw new Error('source');
  const { pricing, rates } = build(await r.text()), co = admin.firestore().doc('companies/mtOiSAzppjVbxKdHRJBH'), a = co.collection('officeLists').doc('pricing'), b = co.collection('settings').doc('pricingRates');
  if ((await a.get()).exists || (await b.get()).exists) { console.log('STOPPED: already there, changed nothing'); return; }
  const batch = admin.firestore().batch(), movedAt = admin.firestore.FieldValue.serverTimestamp(); batch.set(a, { ...pricing, movedAt }); batch.set(b, { ...rates, movedAt }); await batch.commit();
  const p = (await a.get()).data(), q = (await b.get()).data(), same = Object.keys(rates).every((k) => q[k] === rates[k]) && p.teamShareAverage === pricing.teamShareAverage;
  console.log(`COUNT overhead lines ${p.overheadMonthly.length}, marketing lines ${p.marketingMonthly.length}, teams ${Object.keys(p.teamShare).length}, pay rates ${Object.keys(p.laborRates).length}`); console.log(same ? 'COUNT saved numbers match the originals exactly' : 'FAILED: saved numbers differ'); if (!same) process.exit(1);
})().catch(() => { console.log('FAILED'); process.exit(1); });

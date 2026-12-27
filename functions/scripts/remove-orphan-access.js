// Run by hand. Takes company access away from sign-in accounts that are on no company's team list.
// Stops without changing anything unless it finds exactly the number expected. Prints totals only (public logs).
const admin = require('firebase-admin');
admin.initializeApp({ projectId: 'kytrac-72d91' });
(async () => {
  const want = Number(process.env.EXPECTED), team = new Set();
  const cos = await admin.firestore().collection('companies').get();
  for (const c of cos.docs) {
    const d = c.data(), t = await c.ref.collection('settings').doc('team').get();
    const members = t.exists ? Object.values(t.data().members || {}) : [];
    [d.ownerEmail, ...(d.memberEmails || []), ...members.map((m) => m && m.email)].forEach((e) => e && team.add(String(e).toLowerCase()));
  }
  if (!team.size) throw Object.assign(new Error(), { code: 'no-team-lists' });
  const out = []; let page;
  do { const r = await admin.auth().listUsers(1000, page); for (const u of r.users) if (u.customClaims && u.customClaims.companyId && !team.has(String(u.email || '').toLowerCase())) out.push(u); page = r.pageToken; } while (page);
  console.log(`COUNT found: ${out.length}`);
  if (out.length !== want) { console.log(`STOPPED: expected ${want}, changed nothing`); process.exit(1); }
  let n = 0;
  for (const u of out) { const { companyId, role, fullAccessOverride, ...rest } = u.customClaims; await admin.auth().setCustomUserClaims(u.uid, Object.keys(rest).length ? rest : null); await admin.auth().revokeRefreshTokens(u.uid); n++; }
  console.log(`COUNT access removed: ${n}`);
})().catch((e) => { console.log('FAILED', String(e.code || 'unknown').replace(/[^a-z0-9/_-]/gi, '').slice(0, 60)); process.exit(1); });

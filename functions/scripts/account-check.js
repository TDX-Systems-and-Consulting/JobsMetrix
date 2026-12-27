// Read-only. Counts sign-in accounts that hold (or could try for) company access without a proven email.
// Prints totals only: never a name, email, id or error text, because these logs are public.
const admin = require('firebase-admin');
admin.initializeApp({ projectId: 'kytrac-72d91' });
(async () => {
  const cos = await admin.firestore().collection('companies').get();
  const team = new Set();
  for (const c of cos.docs) { const d = c.data(); [d.ownerEmail, ...(d.memberEmails || [])].forEach((e) => e && team.add(String(e).toLowerCase())); }
  const n = { accounts: 0, withCompanyAccess: 0, accessButEmailNotVerified: 0, accessWithPasswordLogin: 0, accessButNotOnAnyTeamList: 0, noAccessButUnverifiedTeamEmail: 0, passwordAccounts: 0 };
  let page;
  do {
    const r = await admin.auth().listUsers(1000, page);
    for (const u of r.users) {
      const pw = u.providerData.some((p) => p.providerId === 'password'), access = !!(u.customClaims && u.customClaims.companyId), onTeam = team.has(String(u.email || '').toLowerCase());
      n.accounts++; if (pw) n.passwordAccounts++;
      if (access) { n.withCompanyAccess++; if (!u.emailVerified) n.accessButEmailNotVerified++; if (pw) n.accessWithPasswordLogin++; if (!onTeam) n.accessButNotOnAnyTeamList++; }
      else if (onTeam && !u.emailVerified) n.noAccessButUnverifiedTeamEmail++;
    }
    page = r.pageToken;
  } while (page);
  for (const [k, v] of Object.entries(n)) console.log(`COUNT ${k}: ${v}`);
})().catch((e) => { console.log('CHECK FAILED', String(e.code || 'unknown').replace(/[^a-z0-9/_-]/gi, '').slice(0, 60)); process.exit(1); });

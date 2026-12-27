// TEAM_AUTH_V1: nobody gets into a company with an email they haven't proven they own.
// Real sign-ins on the Auth emulator, the real server functions, and the real rules. Made-up people only.
// Run: see .github/workflows/security-tests.yml
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, getDocs, setDoc, addDoc, updateDoc, collection, query, where } from 'firebase/firestore';
import { ref, uploadString, getBytes } from 'firebase/storage';

const PROJECT = 'demo-jm';
process.env.GCLOUD_PROJECT = PROJECT;
const require = createRequire(new URL('../../functions/index.js', import.meta.url));
const admin = require('firebase-admin');
const fn = require('./index.js');
const env = await initializeTestEnvironment({ projectId: PROJECT,
  firestore: { host: '127.0.0.1', port: 8080, rules: readFileSync('firestore.rules', 'utf8') },
  storage: { host: '127.0.0.1', port: 9199, rules: readFileSync('storage.rules', 'utf8') } });

let pass = 0, fail = 0;
async function t(name, f) { try { await f(); pass++; console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '::', String(e.message).slice(0, 220)); } }
const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`got ${JSON.stringify(a)}, wanted ${JSON.stringify(b)}`); };

// ---- people sign in for real (Auth emulator) ----
const post = async (path, body) => { const r = await (await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:${path}?key=k`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(); if (r.error) throw new Error(r.error.message); return r; };
const google = (email) => post('signInWithIdp', { postBody: 'providerId=google.com&id_token=' + encodeURIComponent(JSON.stringify({ sub: 'g-' + email, email, email_verified: true })), requestUri: 'http://localhost', returnSecureToken: true });
const signUp = (email) => post('signUp', { email, password: 'pretend-password-1', returnSecureToken: true });
const passwordIn = (email) => post('signInWithPassword', { email, password: 'pretend-password-1', returnSecureToken: true });
async function refresh(s) { const r = await (await fetch('http://127.0.0.1:9099/securetoken.googleapis.com/v1/token?key=k', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: s.refreshToken }) })).json(); if (r.error) throw new Error(JSON.stringify(r.error)); return { ...s, idToken: r.id_token }; }
const tokenOf = async (s) => admin.auth().verifyIdToken(s.idToken);
const ctx = async (s) => { const token = await tokenOf(s); return { auth: { uid: token.uid, token } }; };
const dbAs = async (s) => { const { uid, ...tok } = await tokenOf(s); return env.authenticatedContext(uid, tok).firestore(); };
const storeAs = async (s) => { const { uid, ...tok } = await tokenOf(s); return env.authenticatedContext(uid, tok).storage(); };
const sync = async (s) => fn.syncMyClaims.run({}, await ctx(s));
const claims = async (s) => (await admin.auth().getUser(s.localId)).customClaims || {};
const refused = async (p) => { try { await p; } catch (e) { if (['permission-denied', 'unauthenticated'].includes(e.code)) return; throw e; } throw new Error('it was let in'); };

await env.clearFirestore();
await env.withSecurityRulesDisabled(async (c) => {
  const d = c.firestore();
  await setDoc(doc(d, 'companies/acme'), { name: 'Acme', ownerEmail: 'owner@acme.test', memberEmails: ['invited@acme.test', 'crew@acme.test', 'late@acme.test'] });
  await setDoc(doc(d, 'companies/acme/settings/team'), { members: Object.fromEntries([['invited', 'Project Manager'], ['crew', 'Field Technician'], ['late', 'Project Manager']].map(([n, role]) => [`${n}@acme_test`, { email: `${n}@acme.test`, role }])) });
  await setDoc(doc(d, 'companies/other'), { name: 'Other', ownerEmail: 'boss@other.test', memberEmails: [] });
  await setDoc(doc(d, 'companies/acme/todos/t1'), { text: 'x', done: false });
  await setDoc(doc(d, 'companies/acme/jobs/j1'), { name: 'job' });
  await setDoc(doc(d, 'companies/acme/jobs/j1/invoices/i1'), { total: 5 });
  await setDoc(doc(d, 'portalTokens/secret'), { jobId: 'j1', companyId: 'acme' });
});

// ---- the attack ----
const thief = await signUp('invited@acme.test');
await t('attack: an unproven sign-up is refused a company', async () => { await refused(sync(thief)); eq(await claims(thief), {}); });
await t('attack: an unproven sign-up as the OWNER is refused', async () => { const s = await signUp('owner@acme.test'); await refused(sync(s)); eq(await claims(s), {}); await admin.auth().deleteUser(s.localId); });
await t('attack: it cannot read the company, to-dos or team list', async () => { const d = await dbAs(thief);
  await assertFails(getDoc(doc(d, 'companies/acme'))); await assertFails(getDocs(query(collection(d, 'companies'), where('memberEmails', 'array-contains', 'invited@acme.test'))));
  await assertFails(getDocs(collection(d, 'companies/acme/todos'))); await assertFails(getDoc(doc(d, 'companies/acme/settings/team'))); });
await t('attack: it cannot list customer portal links', async () => { await assertFails(getDocs(collection(await dbAs(thief), 'portalTokens'))); });
await t('attack: an unproven office-domain email cannot create a company', async () => { const s = await signUp('nobody@7pillarsgroup.org');
  await assertFails(setDoc(doc(await dbAs(s), 'companies/fake'), { ownerEmail: 'nobody@7pillarsgroup.org' })); });
await t('attack: access handed out before this fix is dead and gets erased', async () => {
  await admin.auth().setCustomUserClaims(thief.localId, { companyId: 'acme', role: 'Owner', fullAccessOverride: true });
  const old = await refresh(thief); eq((await tokenOf(old)).companyId, 'acme');
  const d = await dbAs(old); await assertFails(getDocs(collection(d, 'companies/acme/todos'))); await assertFails(getDoc(doc(d, 'companies/acme/jobs/j1/invoices/i1')));
  await assertFails(updateDoc(doc(d, 'companies/acme'), { memberEmails: ['x@x.test'] }));
  await assertFails(getBytes(ref(await storeAs(old), 'companies/acme/jobs/j1/photos/a.txt')));
  await refused(fn.crewManage.run({ companyId: 'acme', email: 'pal@x.test', name: 'Pal' }, await ctx(old)));
  await refused(sync(old)); eq(await claims(thief), {}); });
await t('attack: sign up early, wait for the real person, then come back', async () => {
  const early = await signUp('late@acme.test'); const real = await google('late@acme.test');
  eq((await sync(real)).companyId, 'acme'); eq((await tokenOf(await refresh(real))).companyId, 'acme');
  let again = null; try { again = await refresh(early); } catch (e) { return; } // session already dead: fine
  const tok = await tokenOf(again); if (tok.firebase.sign_in_provider !== 'password') throw new Error('unexpected provider');
  await assertFails(getDocs(collection(await dbAs(again), 'companies/acme/todos'))); await refused(sync(again));
  await refused(fn.crewManage.run({ companyId: 'acme', email: 'pal@x.test', name: 'Pal' }, await ctx(again)));
  if (real.localId === early.localId) eq((await claims(real)).companyId, 'acme'); }); // and it can't knock the real person out

// ---- real people still get in ----
const owner = await google('owner@acme.test'); let ownerIn;
await t('owner signs in with Google: full access', async () => { eq((await sync(owner)).role, 'Owner'); ownerIn = await refresh(owner); const d = await dbAs(ownerIn);
  await assertSucceeds(getDoc(doc(d, 'companies/acme'))); await assertSucceeds(getDoc(doc(d, 'companies/acme/jobs/j1/invoices/i1'))); await assertSucceeds(addDoc(collection(d, 'companies/acme/todos'), { text: 'hi', done: false }));
  await assertSucceeds(getDocs(query(collection(d, 'portalTokens'), where('jobId', '==', 'j1'))));
  await assertSucceeds(uploadString(ref(await storeAs(ownerIn), 'companies/acme/jobs/j1/photos/a.txt'), 'x')); });
await t('owner can still manage crew', async () => { eq((await fn.crewManage.run({ companyId: 'acme', email: 'new@acme.test', name: 'New Person' }, await ctx(ownerIn))).ok, true); });
await t('crew member signs in with Google: sees the work', async () => { const s = await google('crew@acme.test'); eq((await sync(s)).role, 'Field Technician'); const d = await dbAs(await refresh(s));
  await assertSucceeds(getDocs(collection(d, 'companies/acme/todos'))); });
await t('crew can ask "is the deposit in?" and only get yes or no', async () => { const c = await ctx(await refresh(await google('crew@acme.test'))); const ask = () => fn.jobDepositPaid.run({ jobId: 'j1' }, c);
  eq(await ask(), { paid: false }); await env.withSecurityRulesDisabled((x) => setDoc(doc(x.firestore(), 'companies/acme/jobs/j1/invoices/dep'), { status: 'Paid', total: 900, amtPaid: 900 })); eq(await ask(), { paid: true });
  await refused(fn.jobDepositPaid.run({ jobId: 'j1' }, await ctx(await passwordIn('shopper@home.test').catch(() => signUp('noone@home.test'))))); });
await t('a change order sent in by crew gets the next number', async () => { const col = admin.firestore().collection('companies/acme/jobs/j9/changeorders'); await col.doc('a').set({ coNumber: 'CO-004' }); await col.doc('b').set({ title: 'new' });
  await fn.coNumberAssign.run(await col.doc('b').get(), {}); eq((await col.doc('b').get()).data().coNumber, 'CO-005'); await fn.coNumberAssign.run(await col.doc('a').get(), {}); eq((await col.doc('a').get()).data().coNumber, 'CO-004'); });
await t('the invited person whose email was squatted still gets in with Google', async () => { const s = await google('invited@acme.test'); eq((await sync(s)).companyId, 'acme');
  await assertSucceeds(getDocs(collection(await dbAs(await refresh(s)), 'companies/acme/todos'))); });
await t('first Google visit can find its company before access is set', async () => { const s = await google('boss@other.test'); await assertSucceeds(getDocs(query(collection(await dbAs(s), 'companies'), where('ownerEmail', '==', 'boss@other.test')))); });
await t('one company still cannot see another', async () => { const s = await google('boss@other.test'); await sync(s); const d = await dbAs(await refresh(s));
  await assertSucceeds(getDoc(doc(d, 'companies/other'))); await assertFails(getDoc(doc(d, 'companies/acme'))); await assertFails(getDocs(collection(d, 'companies/acme/todos'))); });
await t('approved office domain can still create a company with Google', async () => { const s = await google('new@7pillarsgroup.org'); await assertSucceeds(setDoc(doc(await dbAs(s), 'companies/newco'), { ownerEmail: 'new@7pillarsgroup.org' })); });

// ---- customers ----
await t('customer portal still works with no sign-in', async () => { const d = env.unauthenticatedContext().firestore();
  await assertSucceeds(getDoc(doc(d, 'portalTokens/secret'))); await assertSucceeds(getDoc(doc(d, 'companies/acme/jobs/j1'))); await assertFails(getDocs(collection(d, 'portalTokens'))); });
function http(handler, s, body) { return new Promise((ok) => { const h = { authorization: 'Bearer ' + s.idToken, origin: 'https://jobsmetrix.com' }; let code = 200;
  const res = { set() {}, status(c) { code = c; return res; }, json(b) { ok({ code, ...b }); }, send(b) { ok({ code, b }); }, on() {}, end() { ok({ code }); } };
  handler({ method: 'POST', get: (k) => h[k.toLowerCase()], headers: h, query: {}, body: body || {}, ip: '127.0.0.1' }, res); }); }
const shopper = await signUp('shopper@home.test');
await t('Hipshot customers can still make a password account and sign back in', async () => { const r = await http(fn.hipshotAccount, await passwordIn('shopper@home.test'), { name: 'Sam Porter' }); eq([r.code, r.ok, r.name], [200, true, 'Sam Porter']); });
await t('attack: an unproven team email cannot pull the Hipshot customer list', async () => {
  await env.withSecurityRulesDisabled((c) => setDoc(doc(c.firestore(), 'companies/mtOiSAzppjVbxKdHRJBH'), { ownerEmail: 'jt@jt.test', memberEmails: ['sales@jt.test'] }));
  eq((await http(fn.hipshotCustomerList, await signUp('sales@jt.test'))).code, 401); eq((await http(fn.hipshotCustomerList, await google('jt@jt.test'))).code, 200); });

console.log(`\n${pass} passed, ${fail} failed`);
await env.cleanup(); process.exit(fail ? 1 : 0);

// Checks the database and photo rules before they go live: who may read and write what. Made-up people only.
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, getDocs, setDoc, addDoc, updateDoc, collection, query, where } from 'firebase/firestore';
import { ref, uploadString, getBytes } from 'firebase/storage';
const env = await initializeTestEnvironment({ projectId: 'demo-jm',
  firestore: { host: '127.0.0.1', port: 8080, rules: readFileSync('firestore.rules', 'utf8') },
  storage: { host: '127.0.0.1', port: 9199, rules: readFileSync('storage.rules', 'utf8') } });
let pass = 0, fail = 0;
const t = async (name, f) => { try { await f(); pass++; console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '::', String(e.message).slice(0, 220)); } };
await env.clearFirestore();
await env.withSecurityRulesDisabled(async (c) => { const d = c.firestore();
  await setDoc(doc(d, 'companies/acme'), { ownerEmail: 'owner@acme.test', memberEmails: ['crew@acme.test', 'pm@acme.test'] });
  await setDoc(doc(d, 'companies/other'), { ownerEmail: 'boss@other.test', memberEmails: [] });
  await setDoc(doc(d, 'companies/acme/settings/team'), { members: {} }); await setDoc(doc(d, 'companies/acme/todos/t1'), { text: 'x', done: false });
  await setDoc(doc(d, 'companies/acme/jobs/j1'), { name: 'job' }); await setDoc(doc(d, 'companies/acme/jobs/j1/invoices/i1'), { total: 5 }); await setDoc(doc(d, 'companies/acme/jobs/j1/subcontractorPayments/p1'), { amount: 5 });
  await setDoc(doc(d, 'companies/acme/jobs/j1/expenses/e1'), { amount: 5 }); await setDoc(doc(d, 'companies/acme/jobs/j1/changeorders/c1'), { amount: 5, status: 'Priced' });
  await setDoc(doc(d, 'companies/acme/jobs/j1/receipts/r1'), { amount: 5, status: 'New', uploadedBy: 'other@acme.test', companyId: 'acme' }); await setDoc(doc(d, 'companies/acme/jobs/_company/receipts/x1'), { amount: 9, uploadedBy: 'n@acme.test' });
  for (const a of ['a1', 'a2']) await setDoc(doc(d, 'companies/acme/jobs/j1/subAgreements', a), { amount: 900, status: 'pending', documentText: 'terms' });
  await setDoc(doc(d, 'portalTokens/link1'), { jobId: 'j1', companyId: 'acme' }); });
const who = (email, provider, verified, extra = {}) => env.authenticatedContext(provider + email, { email, email_verified: verified, firebase: { sign_in_provider: provider }, ...extra });
const owner = { companyId: 'acme', role: 'Owner' }, crew = { companyId: 'acme', role: 'Field Technician' };
const photo = 'companies/acme/jobs/j1/photos/a.txt', todos = (d) => getDocs(collection(d, 'companies/acme/todos'));

const O = who('owner@acme.test', 'google.com', true, owner), Od = O.firestore();
await t('owner: company, to-dos, invoices, team list', async () => { await assertSucceeds(getDoc(doc(Od, 'companies/acme'))); await assertSucceeds(todos(Od)); await assertSucceeds(addDoc(collection(Od, 'companies/acme/todos'), { text: 'n' })); await assertSucceeds(getDoc(doc(Od, 'companies/acme/jobs/j1/invoices/i1'))); await assertSucceeds(setDoc(doc(Od, 'companies/acme/settings/team'), { members: {} })); await assertSucceeds(updateDoc(doc(Od, 'companies/acme'), { name: 'Acme' })); });
await t('owner: job photos', async () => { await assertSucceeds(uploadString(ref(O.storage(), photo), 'x')); await assertSucceeds(getBytes(ref(O.storage(), photo))); });
await t('owner: finds and makes a customer link', async () => { await assertSucceeds(getDocs(query(collection(Od, 'portalTokens'), where('jobId', '==', 'j1')))); await assertSucceeds(setDoc(doc(Od, 'portalTokens/link2'), { jobId: 'j1', companyId: 'acme' })); });
const C = who('crew@acme.test', 'google.com', true, crew), Cd = C.firestore();
await t('crew: to-dos, jobs and photos', async () => { await assertSucceeds(todos(Cd)); await assertSucceeds(getDoc(doc(Cd, 'companies/acme/jobs/j1'))); await assertSucceeds(getBytes(ref(C.storage(), photo))); });
await t('crew: own read marks', async () => assertSucceeds(setDoc(doc(Cd, 'companies/acme/userReadState/crew_at_acme_test/notes/n1'), { at: 1 })));
// MONEY_LOCK_V1: who opens and changes invoices and sub payments
const J1 = 'companies/acme/jobs/j1/', inv = J1 + 'invoices', pay = J1 + 'subcontractorPayments', rc = J1 + 'receipts', co = J1 + 'changeorders', ag = J1 + 'subAgreements', ex = J1 + 'expenses';
const LOCKED = [[inv, 'i1'], [pay, 'p1'], [ex, 'e1'], [rc, 'r1'], [co, 'c1'], [ag, 'a1']];
for (const [role, over] of [['Owner'], ['Project Manager'], ['Accounting'], ['Office Manager'], ['Sales', true]])
  await t(`money: ${role}${over ? ' with full access' : ''} can open and change all six money records`, async () => { const d = who('m@acme.test', 'google.com', true, { companyId: 'acme', role, fullAccessOverride: !!over }).firestore();
    for (const [c] of LOCKED) { await assertSucceeds(getDocs(collection(d, c))); await assertSucceeds(addDoc(collection(d, c), { amount: 1 })); }
    await assertSucceeds(updateDoc(doc(d, inv, 'i1'), { total: 6 })); await assertSucceeds(updateDoc(doc(d, pay, 'p1'), { status: 'Paid' })); });
for (const role of ['Field Technician', 'Team Lead', 'Superintendent', 'Sales', 'Marketing/Office Staff'])
  await t(`money: ${role} cannot, but still sees the job`, async () => { const d = who('n@acme.test', 'google.com', true, { companyId: 'acme', role, fullAccessOverride: false }).firestore();
    for (const [c, id] of LOCKED) { await assertFails(getDocs(collection(d, c))); if (c !== ag) await assertFails(getDoc(doc(d, c, id))); await assertFails(updateDoc(doc(d, c, id), { total: 0 })); await assertFails(addDoc(collection(d, c), { amount: 1 })); }
    await assertSucceeds(getDoc(doc(d, 'companies/acme/jobs/j1'))); for (const c of ['phases', 'logs', 'subs', 'phases', 'messages']) await assertSucceeds(addDoc(collection(d, 'companies/acme/jobs/j1', c), { text: 'x', companyId: 'acme' })); });
const me = (role, email = 'n@acme.test') => who(email, 'google.com', true, { companyId: 'acme', role, fullAccessOverride: false }).firestore();
const mine = { amount: 12, status: 'New', uploadedBy: 'n@acme.test', companyId: 'acme' };
await t('receipts: crew hand one in, see their own, tie its to-do; nothing more', async () => { const d = me('Field Technician'); const ref1 = await assertSucceeds(addDoc(collection(d, rc), mine));
  await assertSucceeds(getDocs(query(collection(d, rc), where('uploadedBy', '==', 'n@acme.test')))); await assertSucceeds(updateDoc(ref1, { todoId: 't' }));
  await assertFails(updateDoc(ref1, { amount: 999 })); await assertFails(updateDoc(ref1, { status: 'Reimbursed' })); await assertFails(getDocs(collection(d, rc))); await assertFails(getDocs(query(collection(d, rc), where('uploadedBy', '==', 'other@acme.test'))));
  for (const x of [{ uploadedBy: 'other@acme.test' }, { status: 'Reimbursed' }, { expenseId: 'e' }, { companyId: 'other' }]) await assertFails(addDoc(collection(d, rc), { ...mine, ...x })); });
await t('receipts: company receipts stay with the two owners, even your own', async () => { const d = me('Field Technician'); await assertFails(getDoc(doc(d, 'companies/acme/jobs/_company/receipts/x1'))); await assertFails(addDoc(collection(d, 'companies/acme/jobs/_company/receipts'), mine)); await assertFails(getDocs(collection(who('m@acme.test', 'google.com', true, { companyId: 'acme', role: 'Accounting' }).firestore(), 'companies/acme/jobs/_company/receipts'))); });
await t('change orders: leads, supers and sales send one in unapproved; field techs cannot', async () => { const c = { title: 'x', amount: 0, status: 'Submitted', createdBy: 'n@acme.test', companyId: 'acme' };
  for (const role of ['Team Lead', 'Superintendent', 'Sales']) { const d = me(role); const x = await assertSucceeds(addDoc(collection(d, co), c)); await assertFails(updateDoc(x, { amount: 5 })); await assertFails(getDoc(x)); await assertFails(addDoc(collection(d, co), { ...c, status: 'Customer Approved' })); await assertFails(addDoc(collection(d, co), { ...c, createdBy: 'o@acme.test' })); await assertFails(addDoc(collection(d, co), { ...c, invoiceId: 'i1' })); }
  await assertFails(addDoc(collection(me('Field Technician'), co), c)); });
await t('sub agreement link: open one and sign it once; the terms cannot change', async () => { const d = me('Team Lead'); await assertSucceeds(getDoc(doc(d, ag, 'a2'))); await assertFails(updateDoc(doc(d, ag, 'a2'), { status: 'signed', amount: 5000 })); await assertFails(updateDoc(doc(d, ag, 'a2'), { documentText: 'other' }));
  await assertSucceeds(updateDoc(doc(d, ag, 'a2'), { status: 'signed', signedByName: 'N', signatureDataUrl: 'x', signerIp: '1', signedAtMs: 1, lastPortalToken: 'l' })); await assertFails(updateDoc(doc(d, ag, 'a2'), { status: 'declined' })); await assertFails(getDocs(collection(d, ag))); await assertFails(addDoc(collection(d, ag), { status: 'signed' })); });
await t('customers still see and answer a change order from their link', async () => { const d = env.unauthenticatedContext().firestore(); await assertSucceeds(getDocs(collection(d, co))); await assertSucceeds(updateDoc(doc(d, co, 'c1'), { status: 'Approved', signedByName: 'Cust' })); for (const c of [ex, rc]) await assertFails(getDocs(collection(d, c))); });
await t('a sub who is NOT signed in can open the signing link, sign once, but not change terms or list', async () => { const d = env.unauthenticatedContext().firestore(); await assertSucceeds(getDoc(doc(d, ag, 'a1'))); await assertFails(getDocs(collection(d, ag)));
  await assertFails(updateDoc(doc(d, ag, 'a1'), { amount: 5000 })); await assertFails(updateDoc(doc(d, ag, 'a1'), { documentText: 'other' })); await assertSucceeds(updateDoc(doc(d, ag, 'a1'), { lastPortalToken: 'l' }));
  await assertSucceeds(updateDoc(doc(d, ag, 'a1'), { status: 'signed', signedByName: 'N', signatureDataUrl: 'x', signerIp: '1', signedAtMs: 1, lastPortalToken: 'l' })); await assertFails(updateDoc(doc(d, ag, 'a1'), { status: 'declined' })); });
await t('office checklist: office roles read it, owners change it, nobody else sees it', async () => { const p = 'companies/acme/officeLists/checklist'; await env.withSecurityRulesDisabled((c) => setDoc(doc(c.firestore(), p), { office: {} }));
  await assertSucceeds(getDoc(doc(me('Office Manager'), p))); await assertSucceeds(getDoc(doc(who('s@acme.test', 'google.com', true, { companyId: 'acme', role: 'Sales', fullAccessOverride: true }).firestore(), p))); await assertSucceeds(setDoc(doc(me('Owner'), p), { office: {} }));
  await assertFails(setDoc(doc(me('Office Manager'), p), { office: {} })); for (const role of ['Field Technician', 'Team Lead', 'Superintendent', 'Sales']) await assertFails(getDoc(doc(me(role), p))); await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), p))); });
await t('money: an Office Manager at another company cannot', async () => { const d = who('o@other.test', 'google.com', true, { companyId: 'other', role: 'Office Manager' }).firestore(); for (const [c, id] of LOCKED) { await assertFails(getDocs(collection(d, c))); await assertFails(getDoc(doc(d, c, id))); } });
const F = who('pm@acme.test', 'google.com', true).firestore();
await t('first visit: finds own company, nothing else yet', async () => { await assertSucceeds(getDocs(query(collection(F, 'companies'), where('memberEmails', 'array-contains', 'pm@acme.test')))); await assertFails(todos(F)); });
await t('new company: office domain only', async () => { await assertSucceeds(setDoc(doc(who('n@7pillarsgroup.org', 'google.com', true).firestore(), 'companies/n1'), { ownerEmail: 'n@7pillarsgroup.org' })); await assertFails(setDoc(doc(who('n@x.test', 'google.com', true).firestore(), 'companies/n2'), { ownerEmail: 'n@x.test' })); await assertFails(setDoc(doc(who('n@7pillarsgroup.org', 'password', false).firestore(), 'companies/n3'), { ownerEmail: 'n@7pillarsgroup.org' })); });
await t('another company: nothing', async () => { const B = who('boss@other.test', 'google.com', true, { companyId: 'other', role: 'Owner' }); await assertFails(getDoc(doc(B.firestore(), 'companies/acme'))); await assertFails(todos(B.firestore())); await assertFails(getBytes(ref(B.storage(), photo))); });
for (const [label, prov, ver] of [['password, unverified', 'password', false], ['password, verified', 'password', true], ['unverified', 'google.com', false]])
  await t(`not a team sign-in (${label}): nothing`, async () => { const X = who('owner@acme.test', prov, ver, owner), d = X.firestore(); await assertFails(getDoc(doc(d, 'companies/acme'))); await assertFails(todos(d)); await assertFails(getDoc(doc(d, 'companies/acme/jobs/j1/invoices/i1'))); await assertFails(getDocs(collection(d, 'portalTokens'))); await assertFails(getBytes(ref(X.storage(), photo))); });
await t('customer link with no sign-in: opens one job, lists nothing', async () => { const d = env.unauthenticatedContext().firestore(); await assertSucceeds(getDoc(doc(d, 'portalTokens/link1'))); await assertSucceeds(getDoc(doc(d, 'companies/acme/jobs/j1'))); await assertSucceeds(getDoc(doc(d, 'companies/acme/jobs/j1/invoices/i1'))); await assertFails(getDocs(collection(d, 'portalTokens'))); await assertFails(getDocs(collection(d, 'companies/acme/jobs'))); await assertFails(getDocs(collection(d, pay))); await assertFails(addDoc(collection(d, inv), { total: 1 })); });
console.log(`${pass} passed, ${fail} failed`); await env.cleanup(); process.exit(fail ? 1 : 0);

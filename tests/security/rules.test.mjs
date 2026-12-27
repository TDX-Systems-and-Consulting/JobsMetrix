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
  await setDoc(doc(d, 'companies/acme/jobs/j1'), { name: 'job' }); await setDoc(doc(d, 'companies/acme/jobs/j1/invoices/i1'), { total: 5 });
  await setDoc(doc(d, 'portalTokens/link1'), { jobId: 'j1', companyId: 'acme' }); });
const who = (email, provider, verified, extra = {}) => env.authenticatedContext(provider + email, { email, email_verified: verified, firebase: { sign_in_provider: provider }, ...extra });
const owner = { companyId: 'acme', role: 'Owner' }, crew = { companyId: 'acme', role: 'Field Technician' };
const photo = 'companies/acme/jobs/j1/photos/a.txt', todos = (d) => getDocs(collection(d, 'companies/acme/todos'));

const O = who('owner@acme.test', 'google.com', true, owner), Od = O.firestore();
await t('owner: company, to-dos, invoices, team list', async () => { await assertSucceeds(getDoc(doc(Od, 'companies/acme'))); await assertSucceeds(todos(Od)); await assertSucceeds(addDoc(collection(Od, 'companies/acme/todos'), { text: 'n' })); await assertSucceeds(getDoc(doc(Od, 'companies/acme/jobs/j1/invoices/i1'))); await assertSucceeds(setDoc(doc(Od, 'companies/acme/settings/team'), { members: {} })); await assertSucceeds(updateDoc(doc(Od, 'companies/acme'), { name: 'Acme' })); });
await t('owner: job photos', async () => { await assertSucceeds(uploadString(ref(O.storage(), photo), 'x')); await assertSucceeds(getBytes(ref(O.storage(), photo))); });
await t('owner: finds and makes a customer link', async () => { await assertSucceeds(getDocs(query(collection(Od, 'portalTokens'), where('jobId', '==', 'j1')))); await assertSucceeds(setDoc(doc(Od, 'portalTokens/link2'), { jobId: 'j1', companyId: 'acme' })); });
const C = who('crew@acme.test', 'google.com', true, crew), Cd = C.firestore();
await t('crew: to-dos and photos yes, invoices no', async () => { await assertSucceeds(todos(Cd)); await assertSucceeds(getDoc(doc(Cd, 'companies/acme/jobs/j1'))); await assertSucceeds(getBytes(ref(C.storage(), photo))); await assertFails(getDoc(doc(Cd, 'companies/acme/jobs/j1/invoices/i1'))); });
await t('crew: own read marks', async () => assertSucceeds(setDoc(doc(Cd, 'companies/acme/userReadState/crew_at_acme_test/notes/n1'), { at: 1 })));
const F = who('pm@acme.test', 'google.com', true).firestore();
await t('first visit: finds own company, nothing else yet', async () => { await assertSucceeds(getDocs(query(collection(F, 'companies'), where('memberEmails', 'array-contains', 'pm@acme.test')))); await assertFails(todos(F)); });
await t('new company: office domain only', async () => { await assertSucceeds(setDoc(doc(who('n@7pillarsgroup.org', 'google.com', true).firestore(), 'companies/n1'), { ownerEmail: 'n@7pillarsgroup.org' })); await assertFails(setDoc(doc(who('n@x.test', 'google.com', true).firestore(), 'companies/n2'), { ownerEmail: 'n@x.test' })); await assertFails(setDoc(doc(who('n@7pillarsgroup.org', 'password', false).firestore(), 'companies/n3'), { ownerEmail: 'n@7pillarsgroup.org' })); });
await t('another company: nothing', async () => { const B = who('boss@other.test', 'google.com', true, { companyId: 'other', role: 'Owner' }); await assertFails(getDoc(doc(B.firestore(), 'companies/acme'))); await assertFails(todos(B.firestore())); await assertFails(getBytes(ref(B.storage(), photo))); });
for (const [label, prov, ver] of [['password, unverified', 'password', false], ['password, verified', 'password', true], ['unverified', 'google.com', false]])
  await t(`not a team sign-in (${label}): nothing`, async () => { const X = who('owner@acme.test', prov, ver, owner), d = X.firestore(); await assertFails(getDoc(doc(d, 'companies/acme'))); await assertFails(todos(d)); await assertFails(getDoc(doc(d, 'companies/acme/jobs/j1/invoices/i1'))); await assertFails(getDocs(collection(d, 'portalTokens'))); await assertFails(getBytes(ref(X.storage(), photo))); });
await t('customer link with no sign-in: opens one job, lists nothing', async () => { const d = env.unauthenticatedContext().firestore(); await assertSucceeds(getDoc(doc(d, 'portalTokens/link1'))); await assertSucceeds(getDoc(doc(d, 'companies/acme/jobs/j1'))); await assertSucceeds(getDoc(doc(d, 'companies/acme/jobs/j1/invoices/i1'))); await assertFails(getDocs(collection(d, 'portalTokens'))); await assertFails(getDocs(collection(d, 'companies/acme/jobs'))); });
console.log(`${pass} passed, ${fail} failed`); await env.cleanup(); process.exit(fail ? 1 : 0);

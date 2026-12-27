// MAINT_V1 (Travis 12/15/26): Maintenance section.
// Two kinds of paper so nobody goes to a property without a signature:
//   1. Service Call Authorization: a one-page time-and-materials sign-off for a single call
//      (emergencies, small one-off work). Customer signs on their phone before anyone goes.
//      Signing moves the service-call job from Sales (Submitted) to Operations (To Be Scheduled).
//   2. Master Service Agreement (MSA): repeat clients sign once a year. Every call after that
//      is a work order under the MSA: no new signature, the job goes straight to Operations.
// Terms (Travis 12/15/26): $100/hr per tech, 2-hour minimum; materials at cost + 20%;
// stop and call before the bill passes $500; in an emergency, stop the damage first, then call.
// Signing happens on /sign.html through svcDocGet / svcDocSign (Admin SDK, key checked here),
// so no Firestore rules change and the customer never touches the database directly.
const functions = require('./team-auth').withTeamAuth(require('firebase-functions')); // TEAM_AUTH_V1
const admin = require('firebase-admin');
const crypto = require('crypto');

const MAINT = { rate: 100, minHours: 2, materialsMarkup: 20, limit: 500 };
const SIGN_BASE = 'https://jobsmetrix.com/sign.html?k=';
const OFFICE_EMAIL = 'travis@jtxdgroup.com';

const db = () => admin.firestore();
const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 300);
const HttpsError = functions.https.HttpsError;
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const longDate = (d) => (d ? new Date(d) : new Date()).toLocaleDateString('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: 'long', day: 'numeric' });
const money = (n) => '$' + Number(n).toLocaleString('en-US');
const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function caller(context) {
  if (!context.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const cid = context.auth.token.companyId;
  if (!cid) throw new HttpsError('permission-denied', 'No company on this account.');
  return { cid, email: context.auth.token.email || '', name: context.auth.token.name || context.auth.token.email || 'Team' };
}
async function companyName(cid) {
  try { const s = await db().collection('companies').doc(cid).collection('settings').doc('company').get();
    if (s.exists) return s.data().companyName || s.data().legalName || 'JTXD Contracting'; } catch (e) {}
  return 'JTXD Contracting';
}
async function uniqueJobNumber(cid) {
  const jobs = db().collection('companies').doc(cid).collection('jobs');
  const year = new Date().getFullYear();
  for (let i = 0; i < 40; i++) {
    const n = `JOB-${year}-${Math.floor(Math.random() * 900) + 100}`;
    const hit = await jobs.where('jobNumber', '==', n).limit(1).get();
    if (hit.empty) return n;
  }
  return `JOB-${year}-${Math.floor(Math.random() * 9000) + 1000}`;
}
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const newKey = () => crypto.randomBytes(18).toString('base64url');

function termsBlock() {
  return [
    `1. LABOR. Labor is billed at ${money(MAINT.rate)} per hour for each technician on site, with a ${MAINT.minHours}-hour minimum per visit. After the minimum, time is billed in 15-minute increments.`,
    `2. MATERIALS. Parts, materials, equipment rental, disposal and any subcontractor costs are billed at our cost plus ${MAINT.materialsMarkup}%.`,
    `3. SPENDING LIMIT. We will not let the bill for a visit go over ${money(MAINT.limit)} without your approval. Before the work would pass ${money(MAINT.limit)}, we will stop and contact you with what we found and the price to continue. You can approve by phone, text or email.`,
    `4. EMERGENCIES. If we find an active emergency, such as a water leak or flooding, a sewage backup, a gas smell, no heat in freezing weather, or an electrical hazard, you authorize us to do only the work needed to stop the damage or make the property safe (for example shutting off water, gas or power, temporary repairs, and protecting the area), even if that passes ${money(MAINT.limit)}. We will contact you as soon as the property is safe. Any permanent repair after that needs your approval.`,
    `5. BIGGER REPAIRS. If the problem needs more than a service visit, we will give you a written proposal. No project work starts without your separate signature.`,
    `6. PAYMENT. Each visit is invoiced when the work is done and is due on receipt.`,
    `7. AUTHORITY. You confirm you own the property, or are authorized by the owner to approve work there.`,
  ];
}
function serviceCallText({ company, customer, address, problem, emergency, jobNumber }) {
  return [
    `SERVICE CALL AUTHORIZATION (TIME AND MATERIALS)`,
    ``,
    `Company: ${company}`,
    `Customer: ${customer}`,
    `Property: ${address || 'Address on file'}`,
    `Job: ${jobNumber}`,
    `Date: ${longDate()}`,
    `Problem reported: ${problem || 'See notes'}${emergency ? ' (reported as an emergency)' : ''}`,
    ``,
    `You are asking ${company} to come out and look at and repair the problem above on a time-and-materials basis.`,
    ``,
    ...termsBlock(),
    ``,
    `By signing below, you authorize this service call on these terms.`,
  ].join('\n');
}
function msaText({ company, client, properties, start, end }) {
  return [
    `MASTER SERVICE AGREEMENT`,
    ``,
    `Company: ${company}`,
    `Client: ${client}`,
    `Term: ${longDate(start)} through ${longDate(end)} (one year). It renews only with a new signature.`,
    `Covered properties: ${properties.length ? properties.join('; ') : 'Any property the client owns or manages and asks us to service'}`,
    ``,
    `This agreement covers repair and maintenance calls you request during the term. Each call is a work order under this agreement: you do not need to sign anything new for each call. We will confirm each work order by text or email with its job number.`,
    ``,
    ...termsBlock().map((l) => l.replace('for a visit', 'for a work order')),
    `8. ENDING THIS AGREEMENT. Either side may end this agreement with written notice (email is fine). Work already done is still owed.`,
    ``,
    `By signing below, you agree to these terms for the full term.`,
  ].join('\n');
}

async function sendEmail({ to, toName, subject, html, text, company }) {
  const sgKey = process.env.SENDGRID_KEY || (functions.config().sendgrid && functions.config().sendgrid.key);
  if (!sgKey || !to) return false;
  const body = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;background:#f4f6fb;padding:20px"><div style="max-width:560px;margin:auto;background:#fff;border-radius:10px;padding:24px">${html}<p style="color:#888;font-size:12px;margin-top:24px">${esc(company)}</p></div></body></html>`;
  const r = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST', headers: { Authorization: `Bearer ${sgKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ personalizations: [{ to: [{ email: to, name: toName || '' }], bcc: to.toLowerCase() === OFFICE_EMAIL ? undefined : [{ email: OFFICE_EMAIL }] }],
      from: { email: OFFICE_EMAIL, name: company }, reply_to: { email: OFFICE_EMAIL, name: company }, subject,
      content: [{ type: 'text/plain', value: text }, { type: 'text/html', value: body }] }),
  }).catch((e) => ({ ok: false, statusText: e.message }));
  if (!r.ok) console.warn('maint email failed', r.status, r.statusText);
  return !!r.ok;
}
function signEmail({ company, name, title, link, intro }) {
  return {
    subject: `${title}: please review and sign`,
    html: `<p>Hi ${esc((name || '').split(' ')[0] || 'there')},</p><p>${esc(intro)}</p><p><a href="${link}" style="display:inline-block;background:#d97706;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:700">Review and sign</a></p><p style="font-size:13px;color:#555">It takes about two minutes on your phone.</p>`,
    text: `Hi ${(name || '').split(' ')[0] || 'there'},\n\n${intro}\n\nReview and sign: ${link}\n\n${company}`,
  };
}

async function activeMsaFor(cid, { email, name, address }) {
  const snap = await db().collection('companies').doc(cid).collection('jobs').doc('_maint').collection('msas').where('status', '==', 'signed').get();
  const t = today();
  const e = S(email).toLowerCase(), n = S(name).toLowerCase(), a = S(address).toLowerCase();
  const hits = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((m) => (m.endDate || '') >= t)
    .filter((m) => (e && S(m.email).toLowerCase() === e) || (n && S(m.client).toLowerCase() === n));
  if (!hits.length) return null;
  // Prefer an MSA that lists this property; an MSA with no property list covers any of the client's properties.
  return hits.find((m) => a && (m.properties || []).some((p) => S(p).toLowerCase() === a || a.includes(S(p).toLowerCase()) || S(p).toLowerCase().includes(a)))
    || hits.find((m) => !(m.properties || []).length) || (a ? null : hits[0]);
}

// ── New service call ───────────────────────────────────────────────────────
exports.maintNewServiceCall = functions.runWith({ timeoutSeconds: 60 }).https.onCall(async (data, context) => {
  const me = caller(context);
  const c = (data && data.customer) || {};
  const customer = { name: S(c.name, 120), phone: S(c.phone, 40), email: S(c.email, 160).toLowerCase(), address: S(c.address, 200) };
  if (!customer.name) throw new HttpsError('invalid-argument', 'Add the customer name.');
  const problem = S(data && data.problem, 1500);
  if (!problem) throw new HttpsError('invalid-argument', 'Describe the problem.');
  const emergency = !!(data && data.emergency);
  const cid = me.cid;
  const company = await companyName(cid);
  const msa = data && data.skipMsa ? null : await activeMsaFor(cid, customer);
  const jobs = db().collection('companies').doc(cid).collection('jobs');
  const jobNumber = await uniqueJobNumber(cid);
  const now = admin.firestore.FieldValue.serverTimestamp();
  const shortProblem = problem.split(/[.\n]/)[0].slice(0, 60);
  const serviceCall = { kind: msa ? 'work_order' : 'authorization', status: msa ? 'covered' : 'awaiting_signature', emergency, problem,
    rate: MAINT.rate, minHours: MAINT.minHours, limit: MAINT.limit, materialsMarkup: MAINT.materialsMarkup, msaId: msa ? msa.id : '', msaClient: msa ? msa.client : '' };
  const jobRef = jobs.doc();
  await jobRef.set({
    name: `${emergency ? '🚨 ' : ''}Service: ${customer.name} - ${shortProblem}`.slice(0, 120), jobNumber,
    client: customer.name, phone: customer.phone, email: customer.email, address: customer.address,
    type: 'Repair/Service', status: msa ? 'To Be Scheduled' : 'Submitted', statusDate: today(),
    contractValue: 0, estCost: 0, actualCost: 0, crew: [], startDate: '', endDate: '',
    notes: `Service call (time and materials). ${problem}`, serviceCall, maintenance: true, companyId: cid,
    createdAt: now, createdBy: me.email, updatedAt: now, updatedBy: me.email,
  });
  await jobRef.collection('jobNotes').add({ text: `🔧 Service call created by ${me.name}${emergency ? ' (EMERGENCY)' : ''}\n\nProblem: ${problem}\n\n` +
      (msa ? `Covered by Master Service Agreement for ${msa.client} (signed, through ${msa.endDate}). No new signature needed: this is a work order.` : 'Service Call Authorization sent to the customer for signature. Nobody goes out until it is signed.'),
    category: 'General', mentions: [], authorEmail: me.email, authorName: me.name, createdAt: now, createdMs: Date.now() });
  let link = '', emailed = false;
  if (msa) {
    await db().collection('companies').doc(cid).collection('todos').add({ text: `🔧 ${emergency ? 'EMERGENCY ' : ''}Schedule service call (work order under ${msa.client}'s MSA): ${shortProblem}`,
      priority: emergency ? 'high' : 'normal', dueDate: today(), jobId: jobRef.id, jobName: customer.name, done: false, source: 'maintenance',
      assignee: '', assigneeName: '', createdAt: now, createdBy: me.email, createdByName: me.name });
    if (customer.email) {
      emailed = await sendEmail({ to: customer.email, toName: customer.name, company, subject: `Work order ${jobNumber} received`,
        html: `<p>Hi ${esc(customer.name.split(' ')[0])},</p><p>We got your request and opened work order <b>${jobNumber}</b> under your service agreement:</p><blockquote style="border-left:4px solid #d97706;padding:6px 12px;background:#fff7eb">${esc(problem)}</blockquote><p>We'll be in touch to schedule.</p>`,
        text: `We opened work order ${jobNumber} under your service agreement: ${problem}. We'll be in touch to schedule.` });
    }
  } else {
    const key = newKey();
    const text = serviceCallText({ company, customer: customer.name, address: customer.address, problem, emergency, jobNumber });
    const docRef = jobRef.collection('serviceAgreements').doc();
    await docRef.set({ kind: 'service_call', title: 'Service Call Authorization', documentText: text, documentHash: hash(text), signKey: key,
      status: 'sent', customer: customer.name, email: customer.email, createdAt: now, createdBy: me.email, companyId: cid });
    await db().collection('svcSignKeys').doc(key).set({ cid, path: docRef.path, kind: 'service_call', jobId: jobRef.id, createdAt: now });
    link = SIGN_BASE + key;
    await jobRef.update({ 'serviceCall.signLink': link, 'serviceCall.agreementId': docRef.id });
    if (customer.email) {
      const m = signEmail({ company, name: customer.name, title: 'Service Call Authorization', link,
        intro: `Before we come out for "${shortProblem}", please review and sign this one-page service call authorization. It covers our hourly rate and that we'll call you before the bill passes ${money(MAINT.limit)}.` });
      emailed = await sendEmail({ to: customer.email, toName: customer.name, company, ...m });
    }
  }
  return { jobId: jobRef.id, jobNumber, kind: serviceCall.kind, msaClient: msa ? msa.client : '', link, emailed };
});

// ── New Master Service Agreement ───────────────────────────────────────────
exports.maintNewMsa = functions.runWith({ timeoutSeconds: 60 }).https.onCall(async (data, context) => {
  const me = caller(context);
  const client = S(data && data.client, 120);
  if (!client) throw new HttpsError('invalid-argument', 'Add the client name.');
  const email = S(data && data.email, 160).toLowerCase();
  const phone = S(data && data.phone, 40);
  const properties = (Array.isArray(data && data.properties) ? data.properties : []).map((p) => S(p, 200)).filter(Boolean).slice(0, 60);
  const cid = me.cid;
  const company = await companyName(cid);
  const start = new Date(); const end = new Date(start); end.setFullYear(end.getFullYear() + 1); end.setDate(end.getDate() - 1);
  const text = msaText({ company, client, properties, start, end });
  const key = newKey();
  const ref = db().collection('companies').doc(cid).collection('jobs').doc('_maint').collection('msas').doc();
  const now = admin.firestore.FieldValue.serverTimestamp();
  await ref.set({ kind: 'msa', title: 'Master Service Agreement', client, email, phone, properties, documentText: text, documentHash: hash(text), signKey: key,
    status: 'sent', startDate: '', endDate: '', createdAt: now, createdBy: me.email, createdByName: me.name, companyId: cid });
  await db().collection('svcSignKeys').doc(key).set({ cid, path: ref.path, kind: 'msa', createdAt: now });
  const link = SIGN_BASE + key;
  await ref.update({ signLink: link });
  let emailed = false;
  if (email) {
    const m = signEmail({ company, name: client, title: 'Master Service Agreement', link,
      intro: `Here is the one-year service agreement we talked about. Once it's signed, you can call us for repairs and maintenance without signing anything new each time.` });
    emailed = await sendEmail({ to: email, toName: client, company, ...m });
  }
  return { msaId: ref.id, link, emailed };
});

// ── Public: read + sign (customer's phone, no login) ───────────────────────
async function lookup(key) {
  const k = S(key, 64);
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(k)) throw new HttpsError('not-found', 'This link is not valid.');
  const ks = await db().collection('svcSignKeys').doc(k).get();
  if (!ks.exists) throw new HttpsError('not-found', 'This link is not valid.');
  const meta = ks.data();
  const ref = db().doc(meta.path);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'This document was removed.');
  return { meta, ref, doc: snap.data() };
}
exports.svcDocGet = functions.runWith({ timeoutSeconds: 30 }).https.onCall(async (data) => {
  const { meta, doc } = await lookup(data && data.k);
  return { title: doc.title, kind: meta.kind, text: doc.documentText, status: doc.status, signedByName: doc.signedByName || '',
    signedAt: doc.signedAtMs || 0, company: await companyName(meta.cid), customer: doc.customer || doc.client || '' };
});
exports.svcDocSign = functions.runWith({ timeoutSeconds: 60 }).https.onCall(async (data, context) => {
  const { meta, ref, doc } = await lookup(data && data.k);
  if (doc.status === 'signed') return { ok: true, already: true };
  if (doc.status !== 'sent') throw new HttpsError('failed-precondition', 'This document is no longer open for signing.');
  const name = S(data && data.name, 120);
  const sig = String((data && data.signature) || '');
  if (name.length < 3) throw new HttpsError('invalid-argument', 'Type your full name.');
  if (!/^data:image\/png;base64,/.test(sig) || sig.length > 300000) throw new HttpsError('invalid-argument', 'Please sign in the box.');
  if (!(data && data.agree)) throw new HttpsError('invalid-argument', 'Please check the box to agree.');
  const ip = (context.rawRequest && (context.rawRequest.headers['x-forwarded-for'] || context.rawRequest.ip)) || '';
  const now = admin.firestore.FieldValue.serverTimestamp();
  const upd = { status: 'signed', signedByName: name, signatureDataUrl: sig, signerIp: String(ip).split(',')[0].trim().slice(0, 60),
    signedAt: now, signedAtMs: Date.now(), signedHash: hash(doc.documentText || ''), userAgent: S(context.rawRequest && context.rawRequest.headers['user-agent'], 300) };
  const company = await companyName(meta.cid);
  const todos = db().collection('companies').doc(meta.cid).collection('todos');
  if (meta.kind === 'msa') {
    const start = new Date(); const end = new Date(start); end.setFullYear(end.getFullYear() + 1); end.setDate(end.getDate() - 1);
    const fmt = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    await ref.update({ ...upd, startDate: fmt(start), endDate: fmt(end) });
    await todos.add({ text: `✅ Master Service Agreement signed by ${doc.client} (through ${fmt(end)}). Their service calls now go straight to scheduling.`,
      priority: 'normal', dueDate: today(), jobId: '', jobName: '', done: false, source: 'maintenance', assignee: '', assigneeName: '', createdAt: now, createdBy: 'system', createdByName: 'Maintenance' });
    await sendEmail({ to: OFFICE_EMAIL, toName: company, company, subject: `MSA signed: ${doc.client}`,
      html: `<p><b>${esc(doc.client)}</b> signed the Master Service Agreement (${esc(name)}). It runs through ${fmt(end)}.</p>`, text: `${doc.client} signed the MSA through ${fmt(end)}.` });
    return { ok: true };
  }
  await ref.update(upd);
  const jobRef = db().collection('companies').doc(meta.cid).collection('jobs').doc(meta.jobId);
  const js = await jobRef.get();
  const job = js.exists ? js.data() : {};
  const emergency = !!(job.serviceCall && job.serviceCall.emergency);
  await jobRef.update({ status: 'To Be Scheduled', statusDate: today(), 'serviceCall.status': 'signed', 'serviceCall.signedByName': name,
    updatedAt: now, updatedBy: 'customer signature', lastActivity: now, lastActivityNote: 'Service Call Authorization signed' });
  await jobRef.collection('jobNotes').add({ text: `✍️ Service Call Authorization signed by ${name}. Moved to Operations (To Be Scheduled).`,
    category: 'General', mentions: [], authorEmail: '', authorName: 'Customer signature', createdAt: now, createdMs: Date.now() });
  await todos.add({ text: `🔧 ${emergency ? 'EMERGENCY ' : ''}Schedule service call: ${job.client || ''} - ${(job.serviceCall && job.serviceCall.problem || '').slice(0, 80)} (signed)`,
    priority: emergency ? 'high' : 'normal', dueDate: today(), jobId: meta.jobId, jobName: job.client || job.name || '', done: false, source: 'maintenance',
    assignee: '', assigneeName: '', createdAt: now, createdBy: 'system', createdByName: 'Maintenance' });
  await sendEmail({ to: OFFICE_EMAIL, toName: company, company, subject: `${emergency ? '🚨 ' : ''}Service call signed: ${job.client || ''}`,
    html: `<p><b>${esc(job.client || '')}</b> signed the Service Call Authorization for ${esc(job.jobNumber || '')}. It's in Operations, ready to schedule.</p><p>${esc(job.serviceCall && job.serviceCall.problem)}</p>`,
    text: `${job.client || ''} signed the service call for ${job.jobNumber || ''}. Ready to schedule.` });
  return { ok: true };
});

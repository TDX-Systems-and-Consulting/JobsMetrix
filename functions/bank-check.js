// BANK_CHECK_V1 (Travis 12/31/26): each morning Travis drops a screenshot of the
// Bluevine ledger. The AI reads the charges off the picture; JobsMetrix then
// looks for each one among the receipts, expenses, sub payments and vendor
// bills already in JobsMetrix. Every charge it can't find becomes a to-do for
// the office (Julia): upload the receipt. No Plaid, no bank login.
'use strict';
const BC_MODEL = 'claude-sonnet-5-5';
const ctDay = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const msOf = v => !v ? 0 : typeof v.toMillis === 'function' ? v.toMillis() : typeof v === 'number' ? v : (Date.parse(v) || 0);
const money = n => '$' + (Math.round(Math.abs(n) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function bcRead(apiKey, images, today) {
  const content = [{ type: 'text', text: `These are screenshots of a business bank ledger (Bluevine) for JTXD Contracting. Today is ${today}.
List EVERY transaction you can see, once each, even if it appears in two screenshots.
For each: the date (YYYY-MM-DD; when the year isn't shown, use the most recent date on or before today), the description exactly as shown, the amount as a positive number, and whether money went "out" (a charge, payment or debit) or came "in" (a deposit or credit). Mark pending ones.
Return ONLY JSON: [{"date":"2026-12-31","desc":"HOME DEPOT #3019","amount":123.45,"dir":"out","pending":false}]` }];
  images.forEach(b => content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b } }));
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: BC_MODEL, max_tokens: 8000, messages: [{ role: 'user', content }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error((j && j.error && j.error.message) || ('HTTP ' + r.status));
  const txt = (j.content || []).map(b => b.text || '').join('');
  const a = txt.indexOf('['), b = txt.lastIndexOf(']');
  if (a < 0 || b < a) throw new Error('Could not read any transactions from the screenshot.');
  const arr = JSON.parse(txt.slice(a, b + 1));
  return (Array.isArray(arr) ? arr : []).map(t => ({
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(t.date || '')) ? t.date : today,
    desc: String(t.desc || '').slice(0, 120), amount: Math.round((Number(t.amount) || 0) * 100) / 100,
    dir: t.dir === 'in' ? 'in' : 'out', pending: !!t.pending,
  })).filter(t => t.amount > 0);
}

// Moving money between our own Bluevine accounts (the buckets) is not spending.
const bcIsTransfer = t => /transfer|xfer|to (overhead|taxes|retained|payroll|marketing|subcontractor)|from (overhead|taxes|retained|payroll|marketing|checking)/i.test(t.desc);
const bcKey = t => (t.date + '|' + t.amount.toFixed(2) + '|' + t.desc.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 24));

async function bcRun(admin, companyId, paths, who, apiKey) {
  const db = admin.firestore(), co = db.collection('companies').doc(companyId);
  const bucket = admin.storage().bucket();
  const today = ctDay(Date.now());
  const imgs = await Promise.all(paths.slice(0, 8).map(p => bucket.file(p).download().then(([b]) => b.toString('base64'))));
  const txns = await bcRead(apiKey, imgs, today);

  // Everything already in JobsMetrix that a charge could be.
  const jobs = (await co.collection('jobs').get()).docs.filter(d => !String(d.id).startsWith('_'));
  const pool = [];
  await Promise.all(jobs.map(async d => {
    const j = d.data(), jr = d.ref;
    const label = (j.jobNumber || '') + (j.name ? ' ' + j.name : '');
    const [r, e, sp] = await Promise.all([jr.collection('receipts').get().catch(() => null), jr.collection('expenses').get().catch(() => null), jr.collection('subcontractorPayments').get().catch(() => null)]);
    if (r) r.forEach(x => { const v = x.data(); pool.push({ amt: Number(v.amount) || 0, day: v.date || ctDay(msOf(v.createdAt) || Date.now()), what: 'receipt', vendor: v.vendor || '', job: label }); });
    if (e) e.forEach(x => { const v = x.data(); pool.push({ amt: Number(v.amount) || 0, day: v.date || ctDay(msOf(v.createdAt) || Date.now()), what: 'expense', vendor: v.vendor || v.description || '', job: label }); });
    if (sp) sp.forEach(x => { const v = x.data(); pool.push({ amt: Number(v.amount) || 0, day: v.date || v.paidDate || ctDay(msOf(v.createdAt) || Date.now()), what: 'sub payment', vendor: v.contractorName || v.subName || '', job: label }); });
  }));
  try {
    const vs = await co.collection('vendors').get();
    await Promise.all(vs.docs.map(v => v.ref.collection('bills').get().then(s => s.forEach(x => {
      const b = x.data(); if (Number(b.amtPaid) > 0) pool.push({ amt: Number(b.amtPaid), day: b.paidDate || b.billDate || ctDay(msOf(b.createdAt) || Date.now()), what: 'vendor bill', vendor: v.data().name || '', job: b.jobName || '' });
    })).catch(() => {})));
  } catch (x) {}
  const dayDiff = (a, b) => Math.abs(Date.parse(a + 'T12:00:00Z') - Date.parse(b + 'T12:00:00Z')) / 864e5;

  const seenCol = co.collection('bankCheckSeen');
  const used = new Set();
  const rows = [];
  let todos = 0;
  for (const t of txns) {
    const key = bcKey(t).replace(/\//g, '_');
    if (t.dir === 'in') { rows.push({ ...t, result: 'deposit' }); continue; }
    if (bcIsTransfer(t)) { rows.push({ ...t, result: 'transfer' }); continue; }
    const i = pool.findIndex((p, k) => !used.has(k) && Math.abs(p.amt - t.amount) <= 0.5 && p.day && dayDiff(p.day, t.date) <= 10);
    if (i >= 0) { used.add(i); rows.push({ ...t, result: 'found', match: pool[i].what + (pool[i].job ? ' on ' + pool[i].job : '') }); await seenCol.doc(key).set({ ...t, result: 'found', at: Date.now() }, { merge: true }); continue; }
    const seen = await seenCol.doc(key).get();
    if (seen.exists && seen.data().todoId) { rows.push({ ...t, result: 'already sent' }); continue; }
    const ref = await co.collection('todos').add({
      text: `🧾 Upload the receipt: ${t.desc} ${money(t.amount)} on ${t.date.slice(5).replace('-', '/')} (Bluevine). It isn't in JobsMetrix.`,
      details: ['Put it on the job it was for (Receipts tab). If it was not for a job (electric, software, office), mark this done and note "overhead".'],
      priority: 'high', dueDate: today, hat: 'office', assignee: '', assigneeName: '', done: false, companyId,
      source: 'bank_check', bankDesc: t.desc, bankAmount: t.amount, bankDate: t.date,
      createdBy: who || 'bank-check', createdByName: 'Bank check', createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    todos++;
    await seenCol.doc(key).set({ ...t, result: 'todo', todoId: ref.id, at: Date.now() }, { merge: true });
    rows.push({ ...t, result: 'to-do sent' });
  }
  const run = { at: Date.now(), by: who || '', count: txns.length, todos, rows };
  await co.collection('bankChecks').add(run);
  return run;
}
module.exports = { bcRun };

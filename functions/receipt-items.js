// RECEIPT_ITEMS_V1 (Travis 1/2/27): read the line items off receipt photos so
// JobsMetrix can tell what has been bought for a job. Saves lineItems on each
// receipt doc. The AI only reads what is printed; it never sets a price.
'use strict';
const RI_MODEL = 'claude-sonnet-5-5';
function riType(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'image/jpeg';
  if (buf.slice(0, 4).toString() === 'RIFF') return 'image/webp';
  if (buf.slice(0, 4).toString() === '%PDF') return 'application/pdf';
  if (buf.slice(0, 3).toString() === 'GIF') return 'image/gif';
  return 'image/jpeg';
}
async function riRead(apiKey, buf) {
  const mt = riType(buf);
  const src = { type: 'base64', media_type: mt, data: buf.toString('base64') };
  const content = [mt === 'application/pdf' ? { type: 'document', source: src } : { type: 'image', source: src },
    { type: 'text', text: `This is a store receipt (often Home Depot or Lowe's) for a renovation contractor.
List EVERY purchased line exactly as printed, in order. For each: the printed description, the SKU/item number if shown, quantity, unit price and line total (numbers; null if not readable). Mark returned/refunded lines with "return": true.
Also give the store, the receipt date (YYYY-MM-DD) and the receipt total.
If part of a line is unreadable, write what you can and set "unclear": true. Do not guess items that are not printed.
Return ONLY JSON: {"store":"","date":"","total":0,"items":[{"desc":"","sku":"","qty":1,"unit":0,"amount":0,"return":false,"unclear":false}]}` }];
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: RI_MODEL, max_tokens: 6000, messages: [{ role: 'user', content }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error((j && j.error && j.error.message) || ('HTTP ' + r.status));
  const txt = (j.content || []).map(b => b.text || '').join('');
  const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('No items read');
  return JSON.parse(txt.slice(a, b + 1));
}
// Reads receipts on one job that have no lineItems yet (or all of them with force).
// Stops before the time limit and reports how many are left, so the app can call again.
async function riRunJob(admin, companyId, jobId, apiKey, force) {
  const started = Date.now();
  const db = admin.firestore(); const bucket = admin.storage().bucket();
  const snap = await db.collection('companies').doc(companyId).collection('jobs').doc(jobId).collection('receipts').get();
  const todo = snap.docs.filter(d => { const x = d.data(); return x.photoPath && (force || !x.lineItemsAt); });
  let done = 0, failed = 0, left = todo.length;
  const queue = todo.slice();
  async function worker() {
    while (queue.length && Date.now() - started < 420000) {
      const d = queue.shift();
      try {
        const [buf] = await bucket.file(d.data().photoPath).download();
        const res = await riRead(apiKey, buf);
        await d.ref.update({ lineItems: Array.isArray(res.items) ? res.items.slice(0, 200) : [], lineItemsStore: String(res.store || '').slice(0, 60),
          lineItemsDate: String(res.date || '').slice(0, 10), lineItemsTotal: Number(res.total) || 0,
          lineItemsAt: admin.firestore.FieldValue.serverTimestamp(), lineItemsError: admin.firestore.FieldValue.delete() });
        done++;
      } catch (e) { failed++; await d.ref.update({ lineItemsError: String(e.message).slice(0, 200), lineItemsAt: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {}); }
      left--;
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { total: snap.size, read: done, failed, left };
}
module.exports = { riRunJob };

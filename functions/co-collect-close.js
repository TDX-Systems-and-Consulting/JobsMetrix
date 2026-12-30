// CO_COLLECT_CLOSE_V1 (Travis 12/30/26): approving a change order gives the office a "Collect payment"
// to-do, but nothing closed it when the money came in. Every 30 minutes this closes the ones that are paid.
// It only marks those to-dos done. It never changes an invoice, a change order or an amount.
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const isPaid = (d) => String((d && d.status) || '').trim().toLowerCase() === 'paid';
// The change order's own invoice decides. With no invoice, the change order's status does.
const collected = (co, inv) => !!co && (co.invoiceId ? isPaid(inv) : isPaid(co));

exports.coCollectClose = functions.pubsub
  .schedule('every 30 minutes').timeZone('America/Chicago')
  .onRun(async () => {
    const companies = await admin.firestore().collection('companies').get();
    for (const c of companies.docs) {
      try {
        const open = await c.ref.collection('todos').where('source', '==', 'co_approved').where('done', '==', false).get();
        for (const t of open.docs) {
          const d = t.data();
          if (!d.jobId || !d.coId || d.slaKey !== `${d.coId}_co_collect`) continue; // leaves the "add it to the scope" to-do alone
          const job = c.ref.collection('jobs').doc(d.jobId);
          const coDoc = await job.collection('changeorders').doc(d.coId).get();
          const co = coDoc.exists ? coDoc.data() : null;
          const invDoc = co && co.invoiceId ? await job.collection('invoices').doc(co.invoiceId).get() : null;
          if (!collected(co, invDoc && invDoc.exists ? invDoc.data() : null)) continue;
          await t.ref.update({ done: true, autoClosed: true, completedAt: admin.firestore.FieldValue.serverTimestamp(), completedBy: 'JOBSMETRIX (auto)' });
        }
      } catch (e) { console.warn('coCollectClose', c.id, e.message); }
    }
    return null;
  });
Object.defineProperty(exports, '_test', { value: { collected }, enumerable: false });

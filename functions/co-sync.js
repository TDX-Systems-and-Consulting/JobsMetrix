// CO_SYNC_V1 (Travis 12/30/26): keeps a job in step with its change orders.
//  - job.coApprovedTotal = the total of approved change orders, shown on the dashboards and job lists.
//  - job.endDate moves by the change order's days when the customer approves it, skipping weekends, and
//    moves back if that approval is undone. co.daysApplied records what was moved, so it happens once.
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const APPROVED = ['Customer Approved', 'Approved', 'Invoiced', 'Paid'];
const isApproved = (co) => !!co && APPROVED.includes(co.status);
const daysOf = (co) => Math.max(0, Math.min(365, parseInt(co && co.days, 10) || 0));

// Working days (Mon-Fri) forward or back from an ISO date.
function shiftWorkDays(iso, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '')); if (!m || !n) return iso;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])), step = n > 0 ? 1 : -1;
  for (let left = Math.abs(n); left > 0;) { d.setUTCDate(d.getUTCDate() + step); const w = d.getUTCDay(); if (w !== 0 && w !== 6) left--; }
  return d.toISOString().slice(0, 10);
}
// How many days to move the job, and what to record. null = nothing to do. A change order approved before
// this existed has no daysApplied and isn't newly approved, so its job's dates are left alone.
function dayChange(before, after) {
  if (!after) { const n = Number(before && before.daysApplied) || 0; return n ? { move: -n, applied: null } : null; }
  const tracked = after.daysApplied !== undefined;
  if (!tracked && !(isApproved(after) && !isApproved(before))) return null;
  const want = isApproved(after) ? daysOf(after) : 0, had = Number(after.daysApplied) || 0;
  return want === had ? null : { move: want - had, applied: want };
}
const approvedTotal = (list) => Math.round(list.filter(isApproved).reduce((s, c) => s + (Number(c.amount) || 0), 0) * 100) / 100;

exports.changeOrderSync = functions.firestore
  .document('companies/{companyId}/jobs/{jobId}/changeorders/{coId}')
  .onWrite(async (change, ctx) => {
    const db = admin.firestore(), coRef = change.after.ref, jobRef = coRef.parent.parent;
    const before = change.before.exists ? change.before.data() : null, after = change.after.exists ? change.after.data() : null;
    if (dayChange(before, after)) {
      const moved = await db.runTransaction(async (tx) => {
        const [jobDoc, coDoc] = [await tx.get(jobRef), await tx.get(coRef)];
        if (!jobDoc.exists) return null;
        const todo = dayChange(before, coDoc.exists ? coDoc.data() : null), end = jobDoc.data().endDate;
        if (!todo || !end) return null; // no end date set yet: nothing to move
        const to = shiftWorkDays(end, todo.move);
        tx.update(jobRef, { endDate: to });
        if (coDoc.exists) tx.update(coRef, { daysApplied: todo.applied });
        return { move: todo.move, to };
      });
      if (moved) {
        const n = Math.abs(moved.move);
        await jobRef.collection('logs').add({
          date: new Date().toISOString().slice(0, 10), type: 'schedule_change', userName: 'Change order (auto)', companyId: ctx.params.companyId,
          notes: `Change order "${(after || before).title || ''}": ${n} day${n === 1 ? '' : 's'} ${moved.move > 0 ? 'added to' : 'taken off'} the job. New end date ${moved.to}.`,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }).catch(() => {});
      }
    }
    // The transaction re-reads the whole list, so two change orders saved at once can't leave an old total.
    await db.runTransaction(async (tx) => {
      const [jobDoc, all] = [await tx.get(jobRef), await tx.get(coRef.parent)];
      if (!jobDoc.exists) return;
      const total = approvedTotal(all.docs.map((d) => d.data()));
      if ((Number(jobDoc.data().coApprovedTotal) || 0) !== total) tx.update(jobRef, { coApprovedTotal: total });
    });
    return null;
  });
Object.defineProperty(exports, '_test', { value: { shiftWorkDays, dayChange, approvedTotal }, enumerable: false });

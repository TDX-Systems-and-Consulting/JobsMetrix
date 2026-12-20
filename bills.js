// ============================================================
// BILLS_TO_PAY_V1 (Travis 12/20/26): one list of everything JTXD owes.
// Unpaid subcontractor payments (jobs/{id}/subcontractorPayments) and
// unpaid vendor bills (vendors/{id}/bills) across every job, sorted by
// when they're due, with Record payment, invoice attachments, a payment
// history on each bill, and a Monday "bills this week" to-do for the
// Office Manager.
// Rules: subs are paid from Subcontractors Checking (money moved there
// from Regular Checking first); vendor bills from Regular Checking.
// Data added: bill.payments[], bill.invoiceFiles[], sub payment
// paidFrom/paidMethod/paidRef. Nothing existing is renamed or removed.
// ============================================================
(function () {
  const ACCOUNTS = ['Regular Checking', 'Subcontractors Checking', 'Overhead', 'Marketing'];
  const METHODS = ['ACH / Bluevine payment', 'Bluevine Bill Pay', 'Check', 'Debit card', 'Cash', 'Other'];
  const SUB_TODO_SOURCES = ['invoice_paid_sub_owed', 'final_payment_sub_owed'];
  let _rows = [], _subsBlocked = false, _todos = [], _loading = false;

  const e = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s));
  const money = v => (Number(v) < 0 ? '-$' : '$') + Math.abs(Number(v) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
  const todayStr = () => new Date().toISOString().split('T')[0];
  const plusDays = n => new Date(Date.now() + n * 864e5).toISOString().split('T')[0];
  const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const jobOf = id => (typeof conJobs !== 'undefined' ? conJobs : []).find(j => j.id === id);
  const jobLabel = id => { const j = jobOf(id); return j ? (typeof jobTitle === 'function' ? jobTitle(j) : (j.address || j.name || 'Job')) : '—'; };
  const allowed = () => typeof isJTXDCompany === 'function' && isJTXDCompany() && typeof canViewFinancialsTab === 'function' && canViewFinancialsTab();

  // ── Load everything owed ──
  async function loadOwed() {
    const rows = [];
    _subsBlocked = false;
    try {
      const t = await coll('todos').where('done', '==', false).get();
      _todos = t.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => SUB_TODO_SOURCES.includes(x.source));
    } catch (err) { _todos = []; }

    const jobs = (typeof conJobs !== 'undefined' ? conJobs : []).filter(j => j && j.status !== 'Closed Lost' && !j.archived);
    await Promise.all(jobs.map(async j => {
      try {
        const s = await coll('jobs').doc(j.id).collection('subcontractorPayments').get();
        s.forEach(d => {
          const p = d.data();
          if ((p.status || 'Agreed') === 'Paid' || !(Number(p.amount) > 0)) return;
          const todo = _todos.find(t => t.jobId === j.id && norm(t.text).includes(norm(p.subName)));
          rows.push({
            kind: 'sub', id: d.id, jobId: j.id, payee: p.subName || 'Subcontractor', subKey: p.subKey || '',
            desc: p.desc || '', amount: r2(p.amount), paid: 0, owed: r2(p.amount),
            due: '', ready: !!todo, todoIds: _todos.filter(t => t.jobId === j.id && norm(t.text).includes(norm(p.subName))).map(t => t.id),
            from: 'Subcontractors Checking',
          });
        });
      } catch (err) { if (String(err.code || err.message).includes('permission')) _subsBlocked = true; }
    }));

    const vendors = typeof allVendors !== 'undefined' ? allVendors : [];
    await Promise.all(vendors.map(async v => {
      try {
        const s = await coll('vendors').doc(v.id).collection('bills').get();
        s.forEach(d => {
          const b = d.data();
          const owed = r2((Number(b.amount) || 0) - (Number(b.amtPaid) || 0));
          if (b.status === 'Paid' || owed < 0.01) return;
          rows.push({
            kind: 'bill', id: d.id, vendorId: v.id, jobId: b.jobId || '', payee: v.name || 'Vendor',
            desc: b.desc || '', amount: r2(b.amount), paid: r2(b.amtPaid), owed, due: b.dueDate || '',
            notes: b.notes || '', files: Array.isArray(b.invoiceFiles) ? b.invoiceFiles : [],
            payments: Array.isArray(b.payments) ? b.payments : [], from: 'Regular Checking',
          });
        });
      } catch (err) {}
    }));
    return rows;
  }

  // Where a row goes: pay now, coming up, or needs info.
  function bucketOf(r) {
    const t = todayStr(), wk = plusDays(7);
    if (r.kind === 'sub') return r.ready ? 'now' : 'later';
    if (!r.due) return 'nodate';
    if (r.due <= wk) return 'now';
    return 'later';
  }
  function whenText(r) {
    const t = todayStr();
    if (r.kind === 'sub') return r.ready ? '<b style="color:#f59e0b">Pay now</b> · customer paid' : 'When the customer pays';
    if (!r.due) return '<span style="color:#f87171">No due date</span>';
    if (r.due < t) return `<b style="color:#f87171">Overdue</b> · ${e(r.due)}`;
    return e(r.due);
  }

  function summarize(rows) {
    const s = { now: 0, nowN: 0, overdue: 0, total: 0 };
    rows.forEach(r => {
      s.total += r.owed;
      if (bucketOf(r) === 'now') { s.now += r.owed; s.nowN++; }
      if (r.kind === 'bill' && r.due && r.due < todayStr()) s.overdue += r.owed;
    });
    return s;
  }

  // ── Page ──
  async function renderBillsToPay() {
    const page = document.getElementById('ktPageBills'); if (!page) return;
    if (!allowed()) { page.innerHTML = '<div class="muted" style="padding:20px">Bills to Pay is for the office and owners.</div>'; return; }
    if (_loading) return;
    _loading = true;
    page.innerHTML = '<div class="small muted" style="padding:20px">Loading everything we owe…</div>';
    try { _rows = await loadOwed(); } finally { _loading = false; }
    updateBillsBadge();
    const s = summarize(_rows);
    const groups = [
      ['now', '🔴 Pay now', 'Overdue, due in the next 7 days, or the customer has paid and the sub is owed.'],
      ['later', '🗓️ Coming up', 'Vendor bills due later, and subs waiting on the customer\'s next payment.'],
      ['nodate', '⚠️ Needs a due date', 'Open the bill and add the due date from the vendor\'s invoice.'],
    ];
    const sortRows = rs => rs.slice().sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999') || a.payee.localeCompare(b.payee));
    const table = rs => `
      <div style="overflow-x:auto"><table class="kt-table"><thead><tr>
        <th>Pay to</th><th>Job</th><th>For</th><th>When</th>
        <th style="text-align:right">Total</th><th style="text-align:right">Paid</th><th style="text-align:right">Owed</th>
        <th>Pay from</th><th></th></tr></thead><tbody>
        ${sortRows(rs).map(r => {
          const i = _rows.indexOf(r);
          const files = r.kind === 'bill' && r.files.length ? r.files.map(f => `<a href="${e(f.url)}" target="_blank" rel="noopener" style="font-size:.72rem">📎 ${e(f.name)}</a>`).join(' ') : '';
          const hist = r.kind === 'bill' && r.payments.length ? `<div style="font-size:.7rem;color:var(--muted)">${r.payments.map(p => `${e(p.date)} ${money(p.amount)}`).join(' · ')}</div>` : '';
          return `<tr>
            <td><b>${e(r.payee)}</b><div style="font-size:.7rem;color:var(--muted)">${r.kind === 'sub' ? 'Subcontractor' : 'Vendor bill'}</div></td>
            <td style="color:var(--amber)">${e(jobLabel(r.jobId))}</td>
            <td>${e(r.desc)}${hist}${files ? `<div>${files}</div>` : ''}</td>
            <td style="white-space:nowrap">${whenText(r)}</td>
            <td style="text-align:right">${money(r.amount)}</td>
            <td style="text-align:right;color:#a3f2d2">${money(r.paid)}</td>
            <td style="text-align:right;font-weight:800">${money(r.owed)}</td>
            <td style="font-size:.78rem">${e(r.from)}</td>
            <td style="white-space:nowrap"><button class="btn btn-amber" style="padding:4px 10px;font-size:.76rem" onclick="btpOpenPay(${i})">💵 Record payment</button>
              ${r.kind === 'bill' ? `<button class="btn" style="padding:4px 8px;font-size:.76rem" onclick="btpAttach(${i})">📎</button>` : ''}</td>
          </tr>`;
        }).join('')}
      </tbody></table></div>`;
    page.innerHTML = `
      <div style="max-width:1200px;margin:0 auto">
        <div style="font-size:1.25rem;font-weight:800">💵 Bills to Pay</div>
        <div class="small muted" style="margin-bottom:14px">Everything JTXD owes, on every job. Subs are paid from <b>Subcontractors Checking</b> (move the money from Regular Checking first). Vendor bills are paid from <b>Regular Checking</b>.</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:16px">
          <div class="kt-stat"><div class="kt-stat-val" style="color:#f59e0b">${money(s.now)}</div><div class="kt-stat-label">Pay now (${s.nowN})</div></div>
          <div class="kt-stat"><div class="kt-stat-val" style="color:#f87171">${money(s.overdue)}</div><div class="kt-stat-label">Overdue</div></div>
          <div class="kt-stat"><div class="kt-stat-val">${money(s.total)}</div><div class="kt-stat-label">Total owed (${_rows.length})</div></div>
        </div>
        ${_subsBlocked ? '<div class="kt-card" style="padding:12px;margin-bottom:12px;border-color:#f87171">Your login can\'t see subcontractor payments, so subs are missing from this list. Ask Travis to give your login full access.</div>' : ''}
        ${groups.map(([k, title, note]) => {
          const rs = _rows.filter(r => bucketOf(r) === k);
          if (!rs.length) return '';
          const tot = rs.reduce((a, r) => a + r.owed, 0);
          return `<div class="kt-card" style="margin-bottom:14px"><div class="kt-card-head"><h3>${title} · ${money(tot)}</h3></div>
            <div class="small muted" style="padding:0 16px 8px">${note}</div>${table(rs)}</div>`;
        }).join('') || '<div class="kt-card" style="padding:20px">Nothing owed right now. 🎉</div>'}
        <div class="small muted">A sub only shows here once his agreed amount is entered on the job (Financials, + Subcontractor Payment). A vendor invoice only shows once it's entered (Financials, + Vendor Bill).</div>
      </div>`;
  }

  // ── Record payment ──
  const field = 'width:100%;padding:9px 12px;border-radius:8px;border:1px solid var(--line);background:rgba(8,18,36,.6);color:var(--text);font-size:.9rem;box-sizing:border-box;margin-bottom:12px';
  const lab = t => `<label style="font-size:.72rem;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;font-weight:700;display:block;margin-bottom:6px">${t}</label>`;

  function btpOpenPay(i) {
    const r = _rows[i]; if (!r) return;
    document.getElementById('btpModal')?.remove();
    const m = document.createElement('div');
    m.id = 'btpModal';
    m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.7);z-index:99999;display:flex;align-items:center;justify-content:center;padding:20px';
    const steps = r.kind === 'sub'
      ? `<div style="font-size:.8rem;background:rgba(245,158,11,.08);border:1px solid rgba(245,158,11,.3);border-radius:8px;padding:10px;margin-bottom:14px">
          1. In Bluevine, move <b>${money(r.owed)}</b> from <b>Regular Checking</b> to <b>Subcontractors Checking</b>.<br>
          2. Send the payment to ${e(r.payee)} from <b>Subcontractors Checking</b>.<br>3. Record it here.</div>`
      : `<div style="font-size:.8rem;color:var(--muted);margin-bottom:14px">Send the payment from Bluevine first, then record it here. Paying part of it is fine; the rest stays on the list.</div>`;
    m.innerHTML = `<div style="background:var(--modal-bg);border:1px solid var(--line);border-radius:16px;padding:24px;max-width:460px;width:100%;max-height:90vh;overflow:auto">
      <div style="font-size:1.1rem;font-weight:800;margin-bottom:2px">💵 Pay ${e(r.payee)}</div>
      <div style="font-size:.8rem;color:var(--muted);margin-bottom:14px">${e(jobLabel(r.jobId))} · ${e(r.desc)} · owed ${money(r.owed)}</div>
      ${steps}
      ${lab('Amount paid')}<input id="btpAmt" type="number" step="0.01" value="${r.owed}" ${r.kind === 'sub' ? 'readonly' : ''} style="${field}">
      ${lab('Date paid')}<input id="btpDate" type="date" value="${todayStr()}" style="${field}">
      ${lab('Paid from')}<select id="btpFrom" style="${field}">${ACCOUNTS.map(a => `<option${a === r.from ? ' selected' : ''}>${a}</option>`).join('')}</select>
      ${lab('How')}<select id="btpMethod" style="${field}">${METHODS.map(x => `<option>${x}</option>`).join('')}</select>
      ${lab('Confirmation or check #')}<input id="btpRef" placeholder="Bluevine confirmation, check #…" style="${field}">
      ${r.kind === 'bill' ? `${lab('Attach the vendor invoice (optional)')}<input id="btpFile" type="file" accept="application/pdf,image/*" style="${field}">` : ''}
      <div id="btpMsg" style="font-size:.8rem;color:#f87171;min-height:1em;margin-bottom:8px"></div>
      <div style="display:flex;gap:8px"><button id="btpSave" class="btn-amber" style="flex:1;padding:10px;font-weight:700" onclick="btpSavePay(${i})">✓ Record payment</button>
      <button class="btn" style="padding:10px" onclick="document.getElementById('btpModal').remove()">Cancel</button></div></div>`;
    document.body.appendChild(m);
  }

  async function uploadInvoice(r, file) {
    if (!file) return null;
    if (!r.jobId) throw new Error('Link this bill to a job first (open it on the vendor page), then attach the invoice.');
    if (typeof conStorage === 'undefined' || !conStorage) throw new Error('File storage is still loading. Try again in a few seconds.');
    if (file.size > 25 * 1024 * 1024) throw new Error('That file is over 25 MB.');
    const safe = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const path = `companies/${currentCompanyId}/jobs/${r.jobId}/photos/bill-${r.id}-${Date.now()}-${safe}`;
    const url = await uploadToStorage(path, file);
    return { name: file.name, url, path, at: new Date().toISOString() };
  }

  async function btpSavePay(i) {
    const r = _rows[i]; if (!r) return;
    const msg = document.getElementById('btpMsg'), btn = document.getElementById('btpSave');
    const amt = r2(document.getElementById('btpAmt').value);
    const date = document.getElementById('btpDate').value || todayStr();
    const from = document.getElementById('btpFrom').value;
    const method = document.getElementById('btpMethod').value;
    const ref = document.getElementById('btpRef').value.trim();
    if (!(amt > 0)) { msg.textContent = 'Enter the amount paid.'; return; }
    if (r.kind === 'bill' && amt > r.owed + 0.009) { msg.textContent = `That's more than the ${money(r.owed)} still owed. Check the bill total.`; return; }
    btn.disabled = true; btn.textContent = 'Saving…';
    const who = (typeof myName === 'function' && myName()) || conCurrentUser?.email || '';
    try {
      if (r.kind === 'sub') {
        const g = await subAgreementGate(r.jobId, r.payee, r.subKey);
        if (!g.ok) { if (g.msg) msg.textContent = g.msg.split('\n')[0]; btn.disabled = false; btn.textContent = '✓ Record payment'; return; }
        await coll('jobs').doc(r.jobId).collection('subcontractorPayments').doc(r.id).update({
          status: 'Paid', paidDate: date, paidFrom: from, paidMethod: method, paidRef: ref, paidBy: who,
          agreementOverrideBy: g.override || '', updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        });
        await Promise.all(r.todoIds.map(id => coll('todos').doc(id).update({ done: true, doneAt: firebase.firestore.FieldValue.serverTimestamp(), doneBy: who }).catch(() => {})));
        logInvoiceActivity(r.jobId, 'subcontractor_paid', `Subcontractor paid — ${r.payee}: ${money(amt)} from ${from} (${method}${ref ? ' #' + ref : ''})`);
      } else {
        let fileRec = null;
        const f = document.getElementById('btpFile')?.files?.[0];
        if (f) fileRec = await uploadInvoice(r, f);
        const newPaid = r2(r.paid + amt);
        const status = newPaid >= r.amount - 0.009 ? 'Paid' : 'Partial';
        const upd = {
          amtPaid: newPaid, status,
          payments: firebase.firestore.FieldValue.arrayUnion({ amount: amt, date, from, method, ref, by: who, at: new Date().toISOString() }),
          updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        };
        if (fileRec) upd.invoiceFiles = firebase.firestore.FieldValue.arrayUnion(fileRec);
        await coll('vendors').doc(r.vendorId).collection('bills').doc(r.id).update(upd);
        if (r.jobId) logInvoiceActivity(r.jobId, 'vendor_bill_paid', `Vendor bill paid — ${r.payee}: ${money(amt)} from ${from} (${method}${ref ? ' #' + ref : ''}). ${status === 'Paid' ? 'Paid in full.' : money(r.amount - newPaid) + ' still owed.'}`);
      }
      document.getElementById('btpModal')?.remove();
      renderBillsToPay();
    } catch (err) {
      msg.textContent = 'Could not save: ' + err.message;
      btn.disabled = false; btn.textContent = '✓ Record payment';
    }
  }

  function btpAttach(i) {
    const r = _rows[i]; if (!r) return;
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'application/pdf,image/*';
    inp.onchange = async () => {
      const f = inp.files && inp.files[0]; if (!f) return;
      try {
        const rec = await uploadInvoice(r, f);
        await coll('vendors').doc(r.vendorId).collection('bills').doc(r.id).update({ invoiceFiles: firebase.firestore.FieldValue.arrayUnion(rec) });
        if (r.jobId) logInvoiceActivity(r.jobId, 'vendor_bill_file', `Invoice attached to ${r.payee} bill: ${f.name}`);
        renderBillsToPay();
      } catch (err) { alert(err.message); }
    };
    inp.click();
  }

  // ── Menu badge: how many to pay now ──
  function updateBillsBadge() {
    const btn = document.querySelector('.kt-nav-item[onclick*="\'bills\'"]'); if (!btn) return;
    const n = _rows.filter(r => bucketOf(r) === 'now').length;
    let b = btn.querySelector('.btp-badge');
    if (!b) { b = document.createElement('span'); b.className = 'btp-badge'; b.style.cssText = 'margin-left:auto;min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:#f59e0b;color:#111;font-size:.72rem;font-weight:800;display:none;align-items:center;justify-content:center'; btn.appendChild(b); }
    b.textContent = n > 9 ? '9+' : String(n); b.style.display = n ? 'inline-flex' : 'none';
  }

  // ── Monday to-do for the Office Manager (once per week) ──
  function weekKey() {
    const d = new Date(); const day = (d.getDay() + 6) % 7; d.setDate(d.getDate() - day);
    return d.toISOString().split('T')[0]; // the Monday of this week
  }
  let _weeklyDone = false, _weeklyTries = 0;
  async function weeklyCheck() {
    if (_weeklyDone || _weeklyTries > 40) return;
    _weeklyTries++;
    if (typeof currentCompanyId === 'undefined' || !currentCompanyId || typeof conDb === 'undefined' || !conDb) return;
    if (!allowed() || typeof conJobs === 'undefined' || !conJobs.length || typeof allVendors === 'undefined' || !window._vendorsLive) return;
    _weeklyDone = true;
    const wk = weekKey();
    const flag = coll('settings').doc('billsToPayWeekly');
    try {
      const dow = new Date().getDay(); // BTP_WEEKDAY_ONLY: no to-do on Sat/Sun
      if (dow === 0 || dow === 6) { _rows = await loadOwed(); updateBillsBadge(); return; }
      const cur = await flag.get();
      if (cur.exists && cur.data().week === wk) { _rows = await loadOwed(); updateBillsBadge(); return; }
      const claimed = await conDb.runTransaction(async tx => {
        const s = await tx.get(flag);
        if (s.exists && s.data().week === wk) return false;
        tx.set(flag, { week: wk, at: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
        return true;
      });
      _rows = await loadOwed(); updateBillsBadge();
      if (!claimed) return;
      const s = summarize(_rows);
      const nodate = _rows.filter(r => bucketOf(r) === 'nodate').length;
      if (typeof loadNotifyRouting === 'function') await loadNotifyRouting().catch(() => {});
      const who = typeof hatPersonClient === 'function' ? hatPersonClient('office') : {};
      const details = [`Pay now: ${money(s.now)} (${s.nowN} item${s.nowN === 1 ? '' : 's'})`, `Overdue: ${money(s.overdue)}`, `Total owed: ${money(s.total)}`];
      if (nodate) details.push(`${nodate} vendor bill${nodate === 1 ? '' : 's'} need a due date`);
      details.push('Open 💵 Bills to Pay. Compare "Pay now" with Regular Checking and tell Travis today if it doesn\'t cover it.');
      await coll('todos').add({
        text: `💵 Bills to pay this week: ${money(s.now)} — open Bills to Pay`,
        details, priority: 'high', dueDate: todayStr(),
        assignee: who.email || (typeof hatEmail === 'function' ? hatEmail('office') : ''), assigneeName: who.name || 'Office',
        hat: 'office', done: false, source: 'bills_to_pay_weekly',
        createdAt: firebase.firestore.FieldValue.serverTimestamp(), createdBy: 'JOBSMETRIX (auto)', createdByName: 'JOBSMETRIX (auto)',
      });
    } catch (err) { console.warn('bills weekly:', err.message); }
  }
  setInterval(weeklyCheck, 15000);

  window.renderBillsToPay = renderBillsToPay;
  window.btpOpenPay = btpOpenPay;
  window.btpSavePay = btpSavePay;
  window.btpAttach = btpAttach;
})();
